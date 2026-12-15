import { DurableObject } from "cloudflare:workers";
import {
  ANALYZE_PROMPT,
  analysisFromModel,
  askFromModel,
  askPrompt,
  completeVision,
  DEFAULT_BASE,
  DEFAULT_MODEL,
  parseJsonObject,
  type Analysis,
} from "./llm";

export type ConnRole = "publisher" | "viewer";

export interface Env {
  // `DurableObjectNamespace` is generic since workers-types 5.x; leaving the
  // parameter off made every `env.STREAM_ROOM` argument an implicitly
  // `undefined` stub, which is exactly the narrow-screen drift this type is
  // here to prevent.
  STREAM_ROOM: DurableObjectNamespace<StreamRoom>;
  STREAM_TOKEN?: string;
  EDGE_PUBLIC?: string;
  ALLOW_TEST_ROOMS?: string;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_BASE_URL?: string;
  DEEPSEEK_MODEL?: string;
}

// Attachment persists across hibernation: store the session hash and
// expiry, never the raw bearer token.
type Attachment = { role: ConnRole; sessionHash?: string; exp?: number };

const CLOSE_REPLACED = 4000;
const TYPE_INIT = 1;
const TYPE_FRAG = 2;
const TYPE_SNAP = 4;
const FAIL_LIMIT = 5;
const LOCKOUT_MS = 30_000;
const SESSION_TTL_MS = 4 * 3600_000;
const MAX_SESSIONS = 64;
const MAX_VIEWERS = 16;
const GOP_CACHE_MAX_BYTES = 16 * 1024 * 1024;
// Ack-based flow control (Cloudflare server sockets expose no
// bufferedAmount): a viewer more than this far behind is dropped to the
// next keyframe instead of queueing unbounded stale video in the DO.
const LAG_MAX_FRAGS = 40; // about 4 s at 100 ms fragments
const LAG_MAX_BYTES = 8 * 1024 * 1024;
const LAG_RESUME_FRAGS = 10;
const MAX_VIEWER_MSG = 256 * 1024;
const MAX_PUBLISHER_MSG = 2 * 1024 * 1024;

export async function sha256hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function be32(b: Uint8Array, at: number): number {
  return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
}

function walkBoxes(
  b: Uint8Array,
  start: number,
  end: number,
  f: (typ: string, s: number, e: number) => void,
): void {
  let pos = start;
  while (pos + 8 <= end && pos + 8 <= b.length) {
    const size = be32(b, pos);
    if (size < 8 || pos + size > end) return;
    const typ = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
    f(typ, pos, pos + size);
    pos += size;
  }
}

/** Track IDs whose hdlr handler is `vide`, from an init segment. */
export function videoTrackIds(init: Uint8Array): number[] {
  const ids: number[] = [];
  walkBoxes(init, 0, init.length, (typ, s, e) => {
    if (typ !== "moov") return;
    walkBoxes(init, s + 8, e, (typ, s, e) => {
      if (typ !== "trak") return;
      let trackId: number | null = null;
      let isVideo = false;
      walkBoxes(init, s + 8, e, (typ, s, e) => {
        if (typ === "tkhd" && e - s >= 24) {
          const at = init[s + 8] === 1 ? s + 8 + 4 + 16 : s + 8 + 4 + 8;
          trackId = be32(init, at);
        }
        if (typ === "mdia") {
          walkBoxes(init, s + 8, e, (typ, s, e) => {
            if (
              typ === "hdlr" &&
              e - s >= 20 &&
              String.fromCharCode(init[s + 16], init[s + 17], init[s + 18], init[s + 19]) ===
                "vide"
            ) {
              isVideo = true;
            }
          });
        }
      });
      if (isVideo && trackId !== null) ids.push(trackId);
    });
  });
  return ids;
}

/**
 * True when the fragment's first video sample is a sync sample (IDR),
 * from tfhd default_sample_flags / trun first_sample_flags. Audio trafs
 * are ignored via `videoTracks` (their samples are always sync).
 * `frag` includes the 1-byte type envelope.
 */
export function isKeyframeFragment(frag: Uint8Array, videoTracks: number[]): boolean {
  let key = false;
  walkBoxes(frag, 1, frag.length, (typ, s, e) => {
    if (typ !== "moof") return;
    walkBoxes(frag, s + 8, e, (typ, s, e) => {
      if (typ !== "traf") return;
      let trackId: number | null = null;
      let defaultFlags: number | null = null;
      let firstFlags: number | null = null;
      walkBoxes(frag, s + 8, e, (typ, s, e) => {
        if (typ === "tfhd" && e - s >= 16) {
          const flags = be32(frag, s + 8) & 0xffffff;
          trackId = be32(frag, s + 12);
          let at = s + 16;
          if (flags & 0x000001) at += 8;
          if (flags & 0x000002) at += 4;
          if (flags & 0x000008) at += 4;
          if (flags & 0x000010) at += 4;
          if (flags & 0x000020) defaultFlags = be32(frag, at);
        }
        if (typ === "trun" && e - s >= 16) {
          const flags = be32(frag, s + 8) & 0xffffff;
          let at = s + 16;
          if (flags & 0x000001) at += 4;
          if (flags & 0x000004) firstFlags = be32(frag, at);
        }
      });
      const isVideo =
        videoTracks.length === 0 || (trackId !== null && videoTracks.includes(trackId));
      if (!isVideo) return;
      const sf = firstFlags ?? defaultFlags;
      if (sf !== null && ((sf >> 24) & 0x3) === 2 && ((sf >> 16) & 0x1) === 0) key = true;
    });
  });
  return key;
}

async function hmacHex(key: string, msg: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanMacs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const m of raw) {
    if (typeof m !== "string") continue;
    const s = m.trim().toLowerCase();
    if (s.length < 11 || s.length > 17) continue;
    if (!/^[0-9a-f:.-]+$/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= 8) break;
  }
  return out;
}

function hexRandom(n: number): string {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function cookieVal(request: Request, name: string): string {
  const c = request.headers.get("Cookie") ?? "";
  for (const part of c.split(";")) {
    const p = part.trim();
    if (p.startsWith(name + "=")) return decodeURIComponent(p.slice(name.length + 1));
  }
  return "";
}

function requestSession(request: Request, url: URL): string {
  const q = url.searchParams.get("session") ?? "";
  if (q) return q;
  const ck = cookieVal(request, "streamaid_session");
  if (ck) return ck;
  const auth = request.headers.get("Authorization") ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  return "";
}

function asBuf(u: Uint8Array): ArrayBuffer {
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}

function b64ToU8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function safeDownloadName(name: string): string | null {
  const n = name.trim();
  if (!n || n.length > 128 || n.startsWith(".") || n.includes("..")) return null;
  if (/[\\/\0]/.test(n) || [...n].some((c) => c.charCodeAt(0) < 32)) return null;
  return n;
}

function cleanRoot(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (s === "home" || s === "desktop" || s === "documents" || s === "downloads") return s;
  return "inbox";
}

function cleanRel(raw: string): string {
  const parts = raw.split(/[/\\]/).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const p of parts) {
    if (!safeDownloadName(p)) continue;
    out.push(p);
    if (out.length >= 8) break;
  }
  return out.join("/");
}

function corsHeaders(): Record<string, string> {
  // Same-origin only: the player is served by this Worker, so no CORS
  // grant is needed and none is given to arbitrary websites.
  return {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

async function drain(request: Request): Promise<void> {
  try {
    await request.arrayBuffer();
  } catch {
    /* already consumed or closed */
  }
}

async function readJsonObject(
  request: Request,
  maxBytes = 16 * 1024,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: string }> {
  let raw: unknown;
  try {
    const text = await request.text();
    if (text.length > maxBytes) return { ok: false, error: "body too large" };
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "invalid JSON body" };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "expected JSON object" };
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

const CHAT_MAX = 2000;
const CHAT_HISTORY = 40;

function clampChat(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const t = raw.trim();
  if (!t) return "";
  let out = "";
  let n = 0;
  for (const ch of t) {
    if (n >= CHAT_MAX) break;
    out += ch;
    n += 1;
  }
  return out;
}

function requiredString(obj: Record<string, unknown>, field: string): string | { error: string } {
  if (!(field in obj)) return { error: `missing ${field}` };
  if (typeof obj[field] !== "string") return { error: `${field} must be a string` };
  const s = (obj[field] as string).trim();
  if (!s) return { error: `missing ${field}` };
  return s;
}

type ViewerState = {
  sentFrags: number;
  sentBytes: number;
  baseFrags: number | null;
  baseBytes: number | null;
  ackFrags: number;
  ackBytes: number;
  needKeyframe: boolean;
  rate: Map<string, { n: number; reset: number }>;
};

export class StreamRoom extends DurableObject<Env> {
  private lastInit: ArrayBuffer | null = null;
  private gop: ArrayBuffer[] = [];
  private gopBytes = 0;
  private videoTracks: number[] = [];
  private awaitingFirstFrag = false;
  private viewers = new Map<WebSocket, ViewerState>();
  private pinHmac = "";
  private unattendedHmac = "";
  private ipFails = new Map<string, { n: number; lockUntil: number }>();
  private askAt = new Map<string, number[]>();
  private asking = false;
  private lastQualityAt = 0;
  private lastSnap: Uint8Array | null = null;
  private lastAnalysis: Analysis | null = null;
  private history: Analysis[] = [];
  private analyzing = false;
  private snapSeq = 0;
  private analyzedSeq = 0;
  private otpHash = "";
  private otpExp = 0;
  private unattendedHash = "";
  private sessions = new Map<string, number>();
  private fails = 0;
  private lockUntil = 0;
  private flags = {
    control: false,
    ai: false,
    audio: false,
    preset: "quality",
    voice: false,
    macs: [] as string[],
  };
  private flagsHydrated = false;
  private controller: string | null = null;
  private display = "";
  private displays: unknown[] = [];
  private fileDl: {
    name: string;
    writer: WritableStreamDefaultWriter<Uint8Array>;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private chatLog: { type: "chat"; text: string; from: string; ts: number }[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ctx.setHibernatableWebSocketEventTimeout(60_000);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return this.handleApi(request, url);
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const role: ConnRole = url.pathname.endsWith("/publish") ? "publisher" : "viewer";
    let sessionHash = "";
    let sessionExp = 0;
    if (role === "viewer") {
      if (this.ctx.getWebSockets("viewer").length >= MAX_VIEWERS) {
        return Response.json({ error: "too many viewers" }, { status: 503, headers: corsHeaders() });
      }
      const sess = requestSession(request, url);
      const ok = await this.sessionOk(sess);
      if (!ok) {
        return Response.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders() });
      }
      sessionHash = await sha256hex(sess);
      sessionExp = this.sessions.get(sessionHash) ?? 0;
    } else {
      await this.hydrateAuth();
    }
    // No await between accept and the init+GOP seed below: a fragment
    // fanned out in between would reach the viewer before its init.
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment(
      role === "viewer"
        ? ({ role, sessionHash, exp: sessionExp } satisfies Attachment)
        : ({ role } satisfies Attachment),
    );

    if (role === "publisher") {
      for (const ws of this.ctx.getWebSockets("publisher")) {
        if (ws === server) continue;
        try {
          ws.close(CLOSE_REPLACED, "replaced");
        } catch {
          /* ignore */
        }
      }
      this.broadcastViewers(this.flagsJson());
    } else {
      this.viewers.set(server, {
        sentFrags: 0,
        sentBytes: 0,
        baseFrags: null,
        baseBytes: null,
        ackFrags: 0,
        ackBytes: 0,
        needKeyframe: false,
        rate: new Map(),
      });
      if (this.lastInit) {
        try {
          server.send(this.lastInit);
          for (const frag of this.gop) server.send(frag);
          const st = this.viewers.get(server);
          if (st) {
            st.sentFrags = this.gop.length;
            st.sentBytes = this.gopBytes;
            if (this.gop.length === 0) st.needKeyframe = true;
          }
        } catch {
          /* ignore */
        }
      }
      try {
        server.send(this.flagsJson());
      } catch {
        /* ignore */
      }
      if (this.chatLog.length) {
        try {
          server.send(JSON.stringify({ type: "chat-history", messages: this.chatLog }));
        } catch {
          /* ignore */
        }
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private viewerState(ws: WebSocket): ViewerState {
    let st = this.viewers.get(ws);
    if (!st) {
      st = {
        sentFrags: 0,
        sentBytes: 0,
        baseFrags: null,
        baseBytes: null,
        ackFrags: 0,
        ackBytes: 0,
        needKeyframe: false,
        rate: new Map(),
      };
      this.viewers.set(ws, st);
    }
    return st;
  }

  private lagFrags(st: ViewerState): number {
    if (st.baseFrags === null) return 0;
    return st.sentFrags - (st.ackFrags - st.baseFrags);
  }

  private lagBytes(st: ViewerState): number {
    if (st.baseBytes === null) return 0;
    return st.sentBytes - (st.ackBytes - st.baseBytes);
  }

  /** Fixed-window per-connection rate limit. True when allowed. */
  private rateOk(ws: WebSocket, kind: string, limit: number, windowMs = 1000): boolean {
    const st = this.viewerState(ws);
    const now = Date.now();
    const rec = st.rate.get(kind);
    if (!rec || now >= rec.reset) {
      st.rate.set(kind, { n: 1, reset: now + windowMs });
      return true;
    }
    rec.n += 1;
    return rec.n <= limit;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (typeof message === "string") {
      const cap = att?.role === "publisher" ? MAX_PUBLISHER_MSG : MAX_VIEWER_MSG;
      if (message.length > cap) return;
      await this.handleJson(ws, att, message);
      return;
    }
    if (att?.role !== "publisher") return;
    const bytes = new Uint8Array(message);
    if (bytes.length < 1) return;
    const kind = bytes[0];
    if (kind === TYPE_SNAP) {
      if (bytes.length > 2 * 1024 * 1024) return;
      this.lastSnap = bytes.slice(1);
      this.snapSeq += 1;
      // Do not persist the JPEG on the live-video path: storage I/O takes
      // the Durable Object input gate and stalls /publish for seconds.
      // Only analyze when someone is watching.
      if (this.apiKey() && !this.analyzing && this.ctx.getWebSockets("viewer").length > 0) {
        void this.ctx.storage.setAlarm(Date.now() + 1500);
      }
      return;
    }
    let keyframe = false;
    if (kind === TYPE_INIT) {
      this.lastInit = message;
      this.gop = [];
      this.gopBytes = 0;
      this.awaitingFirstFrag = true;
      this.videoTracks = videoTrackIds(bytes.subarray(1));
    }
    if (kind === TYPE_FRAG) {
      keyframe = this.awaitingFirstFrag || isKeyframeFragment(bytes, this.videoTracks);
      this.awaitingFirstFrag = false;
      if (keyframe) {
        this.gop = [];
        this.gopBytes = 0;
      }
      if (keyframe || this.gop.length > 0) {
        this.gop.push(message);
        this.gopBytes += message.byteLength;
        if (this.gopBytes > GOP_CACHE_MAX_BYTES) {
          this.gop = [];
          this.gopBytes = 0;
        }
      }
    }
    for (const peer of this.ctx.getWebSockets("viewer")) {
      if (peer.readyState !== WebSocket.OPEN) continue;
      const st = this.viewerState(peer);
      if (kind === TYPE_FRAG) {
        if (st.needKeyframe) {
          if (!keyframe || this.lagFrags(st) > LAG_RESUME_FRAGS) continue;
          st.needKeyframe = false;
        } else if (
          this.lagFrags(st) > LAG_MAX_FRAGS ||
          this.lagBytes(st) > LAG_MAX_BYTES
        ) {
          // Behind live: drop to the next keyframe rather than queue
          // minutes of stale video. Hopeless viewers get closed so the
          // player reconnects at the live edge.
          if (this.lagFrags(st) > LAG_MAX_FRAGS * 6) {
            try {
              peer.close(1013, "too far behind live");
            } catch {
              /* ignore */
            }
            continue;
          }
          st.needKeyframe = true;
          if (!keyframe) continue;
          st.needKeyframe = false;
        }
      }
      try {
        peer.send(message);
        if (kind === TYPE_FRAG) {
          st.sentFrags += 1;
          st.sentBytes += message.byteLength;
        }
      } catch {
        /* socket closing */
      }
    }
  }

  private async handleJson(ws: WebSocket, att: Attachment | null, raw: string): Promise<void> {
    let v: { type?: string; hash?: string; exp?: number; control?: boolean; ai?: boolean; audio?: boolean; voice?: boolean; action?: string; x?: number; y?: number; text?: string; key?: string; dy?: number; task?: string; frags?: number; bytes?: number };
    try {
      v = JSON.parse(raw) as typeof v;
    } catch {
      return;
    }
    if (att?.role === "publisher") {
      if (v.type === "otp") {
        const rec = v as { unattended?: string; pin_hmac?: string; unattended_hmac?: string };
        this.otpHash = typeof v.hash === "string" ? v.hash : "";
        this.pinHmac = typeof rec.pin_hmac === "string" ? rec.pin_hmac : "";
        this.otpExp = Number(v.exp) || 0;
        this.unattendedHash =
          typeof rec.unattended === "string" && rec.unattended.length === 64 ? rec.unattended : "";
        this.unattendedHmac =
          typeof rec.unattended_hmac === "string" ? rec.unattended_hmac : "";
        // Write-behind: awaiting storage here stalls the input gate and
        // delays video fan-out behind a disk write.
        void this.ctx.storage.put("otp", {
          hash: this.otpHash,
          exp: this.otpExp,
          unattended: this.unattendedHash,
          pin_hmac: this.pinHmac,
          unattended_hmac: this.unattendedHmac,
        });
      }
      if (v.type === "flags") {
        this.flags.control = !!v.control;
        this.flags.ai = !!v.ai;
        this.flags.audio = !!v.audio;
        this.flags.voice = !!v.voice;
        const rec = v as { display?: string; displays?: unknown[]; preset?: string; macs?: unknown };
        if (typeof rec.preset === "string" && rec.preset) this.flags.preset = rec.preset;
        this.flagsHydrated = true;
        if (typeof rec.display === "string") this.display = rec.display;
        if (Array.isArray(rec.displays)) this.displays = rec.displays;
        const macs = cleanMacs(rec.macs);
        if (macs.length) this.flags.macs = macs;
        void this.ctx.storage.put("flags", this.flags);
        this.broadcastViewers(this.flagsJson());
      }
      if (v.type === "clipboard") {
        this.broadcastViewers(raw);
      }
      if (v.type === "thumbs") {
        // Previews are expendable: never queue them behind live video
        // for a viewer that is already behind.
        if (raw.length <= 512 * 1024) this.broadcastViewers(raw, true);
      }
      if (v.type === "file") {
        const rec = v as { action?: string; data?: string; error?: string; name?: string };
        const blob =
          rec.action === "blob" ||
          rec.action === "blob-begin" ||
          rec.action === "blob-chunk" ||
          rec.action === "blob-end" ||
          rec.action === "error";
        if (this.fileDl && blob) {
          void this.feedFileDownload(rec);
          return;
        }
        this.broadcastViewers(raw);
      }
      if (v.type === "chat") {
        this.fanChat(raw, "host");
      }
      return;
    }
    if (att?.role !== "viewer") return;
    // Auth was validated at connect; the attachment carries hash+expiry.
    // Checking synchronously here keeps input messages in order (an
    // awaited SHA-256 per mouse move reordered click before move).
    const session = att.sessionHash || "";
    if (!session || !att.exp || att.exp <= Date.now() || !this.sessions.has(session)) {
      try {
        ws.close(4401, "session expired");
      } catch {
        /* ignore */
      }
      return;
    }
    if (v.type === "ack") {
      const st = this.viewerState(ws);
      const frags = Number(v.frags) || 0;
      const bytes = Number(v.bytes) || 0;
      if (st.baseFrags === null) {
        // First ack after connect or hibernation: baseline the offset.
        st.baseFrags = frags - st.sentFrags;
        st.baseBytes = bytes - st.sentBytes;
      }
      st.ackFrags = Math.max(st.ackFrags, frags);
      st.ackBytes = Math.max(st.ackBytes, bytes);
      return;
    }
    if (v.type === "control") {
      if (!this.flags.control) return;
      if (!this.rateOk(ws, "control", 300)) return;
      if (this.controller && this.controller !== session) return;
      this.controller = session;
      this.sendPublisher(JSON.stringify({ ...v, session, type: "control" }));
      return;
    }
    if (v.type === "file") {
      if (!this.flags.control) return;
      if (!this.rateOk(ws, "file", 600)) return;
      this.sendPublisher(JSON.stringify({ ...v, session, type: "file" }));
      return;
    }
    if (v.type === "display") {
      if (!this.flags.control) return;
      if (!this.rateOk(ws, "display", 10)) return;
      this.sendPublisher(JSON.stringify({ ...v, session, type: "display" }));
      return;
    }
    if (v.type === "quality") {
      // Encoder retune restarts capture for everyone: controller only,
      // debounced.
      if (!this.flags.control || this.controller !== session) return;
      const now = Date.now();
      if (now - this.lastQualityAt < 2000) return;
      this.lastQualityAt = now;
      this.sendPublisher(JSON.stringify({ ...v, session, type: "quality" }));
      return;
    }
    if (v.type === "voice") {
      if (!this.flags.voice) return;
      if (!this.rateOk(ws, "voice", 60)) return;
      this.sendPublisher(JSON.stringify({ ...v, session, type: "voice" }));
      return;
    }
    if (v.type === "computer-use") {
      if (!this.flags.ai) return;
      if (!this.rateOk(ws, "computer-use", 2, 10_000)) return;
      const task = typeof v.task === "string" ? v.task.slice(0, 8000) : "";
      this.sendPublisher(JSON.stringify({ type: "computer-use", task, session }));
      return;
    }
    if (v.type === "chat") {
      if (!this.rateOk(ws, "chat", 10)) return;
      this.fanChat(raw, "viewer");
    }
  }

  private fanChat(raw: string, from: "host" | "viewer"): void {
    let text = "";
    try {
      const rec = JSON.parse(raw) as { text?: unknown };
      text = clampChat(rec.text);
    } catch {
      return;
    }
    if (!text) return;
    const msg = JSON.stringify({ type: "chat", text, from, ts: Date.now() });
    this.chatLog.push(JSON.parse(msg) as (typeof this.chatLog)[number]);
    if (this.chatLog.length > CHAT_HISTORY) this.chatLog.splice(0, this.chatLog.length - CHAT_HISTORY);
    this.broadcastViewers(msg);
    if (from === "viewer") this.sendPublisher(msg);
  }

  private armFileDlTimer(): void {
    const dl = this.fileDl;
    if (!dl) return;
    clearTimeout(dl.timer);
    const writer = dl.writer;
    dl.timer = setTimeout(() => {
      if (this.fileDl && this.fileDl.writer === writer) {
        void writer.abort("timeout");
        this.fileDl = null;
      }
    }, 20_000);
  }

  private async feedFileDownload(v: {
    action?: string;
    data?: string;
    error?: string;
  }): Promise<void> {
    const dl = this.fileDl;
    if (!dl) return;
    try {
      if (v.action === "error") {
        clearTimeout(dl.timer);
        this.fileDl = null;
        await dl.writer.abort(v.error || "file");
        return;
      }
      if (v.action === "blob-begin") {
        this.armFileDlTimer();
        return;
      }
      if (v.action === "blob" && typeof v.data === "string") {
        await dl.writer.write(b64ToU8(v.data));
        clearTimeout(dl.timer);
        this.fileDl = null;
        await dl.writer.close();
        return;
      }
      if (v.action === "blob-chunk" && typeof v.data === "string") {
        this.armFileDlTimer();
        await dl.writer.write(b64ToU8(v.data));
        return;
      }
      if (v.action === "blob-end") {
        clearTimeout(dl.timer);
        this.fileDl = null;
        await dl.writer.close();
      }
    } catch {
      clearTimeout(dl.timer);
      this.fileDl = null;
    }
  }

  private sendPublisher(msg: string): void {
    for (const peer of this.ctx.getWebSockets("publisher")) {
      if (peer.readyState !== WebSocket.OPEN) continue;
      try {
        peer.send(msg);
      } catch {
        /* ignore */
      }
    }
  }

  private broadcastViewers(msg: string, skipLagging = false): void {
    for (const peer of this.ctx.getWebSockets("viewer")) {
      if (peer.readyState !== WebSocket.OPEN) continue;
      if (skipLagging && this.viewerState(peer).needKeyframe) continue;
      try {
        peer.send(msg);
      } catch {
        /* socket closing */
      }
    }
  }

  private async sessionOk(token: string): Promise<boolean> {
    if (!token) return false;
    await this.hydrateAuth();
    const hash = await sha256hex(token);
    const exp = this.sessions.get(hash);
    if (!exp) return false;
    if (exp <= Date.now()) {
      this.sessions.delete(hash);
      return false;
    }
    return true;
  }

  private authHydrated = false;

  private async hydrateAuth(): Promise<void> {
    if (this.authHydrated) return;
    this.authHydrated = true;
    const otp = await this.ctx.storage.get<{
      hash: string;
      exp: number;
      unattended?: string;
      pin_hmac?: string;
      unattended_hmac?: string;
    }>("otp");
    if (otp && !this.otpHash && !this.pinHmac) {
      this.otpHash = otp.hash || "";
      this.otpExp = otp.exp || 0;
      this.unattendedHash = otp.unattended || "";
      this.pinHmac = otp.pin_hmac || "";
      this.unattendedHmac = otp.unattended_hmac || "";
    }
    if (this.sessions.size === 0) {
      const sess = await this.ctx.storage.get<Record<string, number>>("sessions");
      if (sess) {
        const now = Date.now();
        for (const [k, exp] of Object.entries(sess)) {
          if (exp > now) this.sessions.set(k, exp);
        }
      }
    }
    if (!this.flagsHydrated) {
      const flags = await this.ctx.storage.get<{
        control: boolean;
        ai: boolean;
        audio?: boolean;
        preset?: string;
        voice?: boolean;
        macs?: string[];
      }>("flags");
      if (flags) {
        this.flags = {
          control: !!flags.control,
          ai: !!flags.ai,
          audio: !!flags.audio,
          preset: flags.preset || "quality",
          voice: !!flags.voice,
          macs: cleanMacs(flags.macs),
        };
      }
      this.flagsHydrated = true;
    }
  }

  private isPublisher(ws: WebSocket): boolean {
    try {
      const att = ws.deserializeAttachment() as Attachment | null;
      return att?.role === "publisher";
    } catch {
      return false;
    }
  }

  private publisherLive(except?: WebSocket): boolean {
    for (const peer of this.ctx.getWebSockets("publisher")) {
      if (except && peer === except) continue;
      if (peer.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  private flagsJson(except?: WebSocket): string {
    return JSON.stringify({
      type: "flags",
      control: this.flags.control,
      ai: this.flags.ai,
      audio: this.flags.audio,
      voice: this.flags.voice,
      preset: this.flags.preset,
      display: this.display,
      displays: this.displays,
      macs: this.flags.macs,
      publisher: this.publisherLive(except),
    });
  }

  private async persistSessions(): Promise<void> {
    const obj: Record<string, number> = {};
    for (const [k, v] of this.sessions) obj[k] = v;
    await this.ctx.storage.put("sessions", obj);
  }

  private dropViewerController(ws: WebSocket): void {
    let att: Attachment | null = null;
    try {
      att = ws.deserializeAttachment() as Attachment | null;
    } catch {
      return;
    }
    if (att?.role === "viewer" && att.sessionHash && this.controller === att.sessionHash) {
      this.controller = null;
      this.sendPublisher(JSON.stringify({ type: "revoke", session: att.sessionHash }));
    }
  }

  private onPublisherGone(ws: WebSocket): void {
    // A replaced publisher's close must not clear the new publisher's
    // cache or announce offline after it announced live.
    if (this.publisherLive(ws)) return;
    this.lastInit = null;
    this.gop = [];
    this.gopBytes = 0;
    this.awaitingFirstFrag = false;
    this.broadcastViewers(this.flagsJson(ws));
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.dropViewerController(ws);
    this.viewers.delete(ws);
    const wasPublisher = this.isPublisher(ws);
    const safe = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
    try {
      ws.close(safe, reason);
    } catch {
      /* ignore */
    }
    if (wasPublisher) this.onPublisherGone(ws);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error(JSON.stringify({ message: "websocket error", error: String(error) }));
    this.dropViewerController(ws);
    this.viewers.delete(ws);
    const wasPublisher = this.isPublisher(ws);
    try {
      ws.close(1011, "error");
    } catch {
      /* ignore */
    }
    if (wasPublisher) this.onPublisherGone(ws);
  }

  async alarm(): Promise<void> {
    await this.hydrate();
    await this.runAnalysis();
  }

  private async hydrate(): Promise<void> {
    if (!this.lastSnap) {
      const snap = await this.ctx.storage.get<ArrayBuffer>("snap");
      if (snap) this.lastSnap = new Uint8Array(snap);
    }
    if (!this.lastAnalysis) {
      const last = await this.ctx.storage.get<string>("last");
      if (last) {
        try {
          this.lastAnalysis = JSON.parse(last) as Analysis;
        } catch {
          this.lastAnalysis = null;
        }
      }
    }
    if (this.history.length === 0) {
      const hist = await this.ctx.storage.get<Analysis[]>("history");
      if (Array.isArray(hist)) this.history = hist;
    }
  }

  private async persistSnap(): Promise<void> {
    // Tiny payloads are test stubs; skip storage so vitest isolated SQLite stays clean.
    if (!this.lastSnap || this.lastSnap.length < 128) return;
    try {
      await this.ctx.storage.put("snap", asBuf(this.lastSnap));
    } catch (e) {
      console.error(JSON.stringify({ message: "persist snap failed", error: String(e) }));
    }
  }

  private async persistAnalysis(a: Analysis): Promise<void> {
    try {
      await this.ctx.storage.put("last", JSON.stringify(a));
      if (!a.error && a.summary) {
        await this.ctx.storage.put("history", this.history.slice(0, 30));
      }
    } catch (e) {
      console.error(JSON.stringify({ message: "persist analysis failed", error: String(e) }));
    }
  }

  private apiKey(): string {
    return (this.env.DEEPSEEK_API_KEY ?? "").trim();
  }

  private llmReady(): { ok: true } | { ok: false; error: string } {
    if (!this.apiKey()) {
      return {
        ok: false,
        error: "DEEPSEEK_API_KEY not set. Run: npx wrangler secret put DEEPSEEK_API_KEY",
      };
    }
    if (!this.lastSnap || this.lastSnap.length < 4) {
      return { ok: false, error: "no screenshot yet — origin sends a snapshot every ~8s while publishing" };
    }
    return { ok: true };
  }

  /** Per-session LLM budget: at most `limit` calls per minute. */
  private llmRateOk(sess: string, limit: number): boolean {
    const now = Date.now();
    const key = sess.slice(0, 16);
    const hits = (this.askAt.get(key) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= limit) {
      this.askAt.set(key, hits);
      return false;
    }
    hits.push(now);
    this.askAt.set(key, hits);
    return true;
  }

  private async handleApi(request: Request, url: URL): Promise<Response> {
    const headers = corsHeaders();
    if (url.pathname === "/api/otp/redeem" && request.method === "POST") {
      return this.redeem(request, headers);
    }
    const sess = requestSession(request, url);
    if (!(await this.sessionOk(sess))) {
      await drain(request);
      return Response.json({ error: "unauthorized" }, { status: 401, headers });
    }
    if (url.pathname === "/api/analysis" && request.method === "GET") {
      return Response.json(
        {
          last: this.lastAnalysis,
          history: this.history,
          llm: this.llmStatus(),
          control: {
            enabled: this.flags.control,
            ai_enabled: this.flags.ai,
            audio: this.flags.audio,
            voice: this.flags.voice,
            display: this.display,
            displays: this.displays,
            macs: this.flags.macs,
            publisher: this.publisherLive(),
          },
        },
        { headers },
      );
    }
    if (url.pathname === "/api/llm-status" && request.method === "GET") {
      return Response.json(this.llmStatus(), { headers });
    }
    if (url.pathname === "/api/files/download" && request.method === "GET") {
      if (!this.flags.control) {
        return Response.json({ error: "remote control disabled" }, { status: 403, headers });
      }
      const names: string[] = [];
      for (const raw of url.searchParams.getAll("name")) {
        const n = safeDownloadName(raw);
        if (n && !names.includes(n)) names.push(n);
        if (names.length >= 100) break;
      }
      if (!names.length) {
        return Response.json({ error: "missing name" }, { status: 400, headers });
      }
      if (this.fileDl) {
        return Response.json({ error: "download busy" }, { status: 409, headers });
      }
      const { readable, writable } = new TransformStream<Uint8Array>();
      const writer = writable.getWriter();
      const timer = setTimeout(() => {
        if (this.fileDl && this.fileDl.writer === writer) {
          void writer.abort("timeout");
          this.fileDl = null;
        }
      }, 20_000);
      const name = names.length > 1 ? "files.zip" : names[0];
      this.fileDl = { name, writer, timer };
      const root = cleanRoot(url.searchParams.get("root") ?? "");
      const path = cleanRel(url.searchParams.get("path") ?? "");
      this.sendPublisher(JSON.stringify({
        type: "file",
        action: "get",
        name: names[0],
        names,
        root,
        path,
        session: sess,
      }));
      const disp = `attachment; filename="${name.replace(/"/g, "")}"`;
      return new Response(readable, {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": disp,
          "cache-control": "no-store",
        },
      });
    }
    if (url.pathname === "/api/computer-use" && request.method === "POST") {
      if (!this.flags.ai) {
        await drain(request);
        return Response.json({ error: "ai control disabled" }, { status: 403, headers });
      }
      const parsed = await readJsonObject(request, 16 * 1024);
      if (!parsed.ok) {
        return Response.json({ error: parsed.error }, { status: 400, headers });
      }
      const task = requiredString(parsed.value, "task");
      if (typeof task !== "string") {
        return Response.json({ error: task.error }, { status: 400, headers });
      }
      this.sendPublisher(JSON.stringify({ type: "computer-use", task, session: sess }));
      return Response.json({ ok: true, accepted: true }, { headers });
    }
    if (url.pathname === "/api/analyze-now" && request.method === "POST") {
      if (!this.llmRateOk(sess, 2)) {
        return Response.json({ error: "rate limited" }, { status: 429, headers });
      }
      try {
        await request.text();
      } catch {
        /* ignore */
      }
      if (this.apiKey()) await this.hydrate();
      const ready = this.llmReady();
      if (!ready.ok) {
        return Response.json({ error: ready.error }, { status: 503, headers });
      }
      const result = await this.runAnalysis();
      return Response.json(result, { headers });
    }
    if (url.pathname === "/api/ask" && request.method === "POST") {
      if (!this.llmRateOk(sess, 6) || this.asking) {
        return Response.json({ error: "rate limited" }, { status: 429, headers });
      }
      const parsed = await readJsonObject(request, 4096);
      if (!parsed.ok) {
        return Response.json({ error: parsed.error }, { status: 400, headers });
      }
      const questionRaw = requiredString(parsed.value, "question");
      if (typeof questionRaw !== "string") {
        return Response.json({ error: questionRaw.error }, { status: 400, headers });
      }
      const question = questionRaw.slice(0, 500);
      if (this.apiKey()) await this.hydrate();
      const ready = this.llmReady();
      if (!ready.ok) {
        return Response.json({ error: ready.error }, { status: 503, headers });
      }
      this.asking = true;
      try {
        const text = await completeVision(
          this.lastSnap!,
          askPrompt(question),
          this.apiKey(),
          this.env.DEEPSEEK_BASE_URL || DEFAULT_BASE,
          this.env.DEEPSEEK_MODEL || DEFAULT_MODEL,
        );
        const parsed = askFromModel(parseJsonObject(text));
        return Response.json(parsed, { headers });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(JSON.stringify({ message: "llm ask failed", error: msg }));
        return Response.json({ error: "vision model unavailable" }, { status: 502, headers });
      } finally {
        this.asking = false;
      }
    }
    return Response.json({ error: "not found" }, { status: 404, headers });
  }

  private async redeem(request: Request, headers: Record<string, string>): Promise<Response> {
    await this.hydrateAuth();
    const parsed = await readJsonObject(request, 1024);
    if (!parsed.ok) {
      return Response.json({ error: parsed.error }, { status: 400, headers });
    }
    const pinOrErr = requiredString(parsed.value, "pin");
    if (typeof pinOrErr !== "string") {
      return Response.json({ error: pinOrErr.error }, { status: 400, headers });
    }
    const pin = pinOrErr;
    const now = Date.now();
    // Per-IP lockout: a global lockout lets any attacker keep the real
    // viewer locked out forever with 5 bad PINs every 30 seconds.
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const ipRec = this.ipFails.get(ip);
    if (ipRec && now < ipRec.lockUntil) {
      return Response.json({ error: "rate limited" }, { status: 429, headers });
    }
    if (this.lockUntil && now < this.lockUntil) {
      return Response.json({ error: "rate limited" }, { status: 429, headers });
    }
    const hash = await sha256hex(pin);
    const enc = new TextEncoder();
    const ga = await crypto.subtle.digest("SHA-256", enc.encode(hash));
    const eqHash = async (stored: string): Promise<boolean> =>
      crypto.subtle.timingSafeEqual(
        ga,
        await crypto.subtle.digest("SHA-256", enc.encode(stored || "none")),
      );
    // Preferred: HMAC verifier keyed by STREAM_TOKEN, so a leaked
    // verifier cannot be brute-forced over the PIN space offline.
    const streamKey = (this.env.STREAM_TOKEN ?? "").trim();
    let pinOk = false;
    let unattendedOk = false;
    const candidateHmac =
      (this.pinHmac || this.unattendedHmac) && streamKey
        ? await hmacHex(streamKey, hash)
        : "";
    const eqHmac = async (stored: string): Promise<boolean> =>
      !!candidateHmac &&
      crypto.subtle.timingSafeEqual(
        await crypto.subtle.digest("SHA-256", enc.encode(candidateHmac)),
        await crypto.subtle.digest("SHA-256", enc.encode(stored || "none")),
      );
    if (this.pinHmac && streamKey) {
      pinOk = this.otpExp > now && pin.length === 6 && (await eqHmac(this.pinHmac));
    } else {
      pinOk = !!this.otpHash && this.otpExp > now && pin.length === 6 && (await eqHash(this.otpHash));
    }
    if (this.unattendedHmac && streamKey) {
      unattendedOk = await eqHmac(this.unattendedHmac);
    } else {
      unattendedOk = !!this.unattendedHash && (await eqHash(this.unattendedHash));
    }
    if (!pinOk && !unattendedOk) {
      const rec = ipRec ?? { n: 0, lockUntil: 0 };
      rec.n += 1;
      if (rec.n >= FAIL_LIMIT) {
        rec.lockUntil = now + LOCKOUT_MS * Math.min(10, rec.n / FAIL_LIMIT);
        rec.n = 0;
      }
      this.ipFails.set(ip, rec);
      if (this.ipFails.size > 1024) this.ipFails.clear();
      this.fails += 1;
      if (this.fails >= FAIL_LIMIT * 10) {
        this.lockUntil = now + LOCKOUT_MS;
        this.fails = 0;
      }
      return Response.json({ error: "unauthorized" }, { status: 401, headers });
    }
    this.fails = 0;
    this.ipFails.delete(ip);
    const token = hexRandom(32);
    const sh = await sha256hex(token);
    for (const [k, exp] of this.sessions) {
      if (exp <= now) this.sessions.delete(k);
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1] - b[1])[0];
      if (!oldest) break;
      this.sessions.delete(oldest[0]);
    }
    this.sessions.set(sh, now + SESSION_TTL_MS);
    await this.persistSessions();
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    headers = {
      ...headers,
      // Cookie-only session: the token is never returned in the body or
      // placed in a URL, where it would land in logs and history.
      "set-cookie": `streamaid_session=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`,
    };
    return Response.json({ ok: true, expires_in_s: maxAge }, { headers });
  }

  private llmStatus() {
    return {
      configured: !!this.apiKey(),
      model: this.env.DEEPSEEK_MODEL || DEFAULT_MODEL,
      has_snapshot: !!(this.lastSnap && this.lastSnap.length >= 4),
      analyzing: this.analyzing,
      last_error: this.lastAnalysis?.error || "",
    };
  }

  private broadcastAnalysis(a: Analysis): void {
    const payload = JSON.stringify({ type: "analysis", data: a });
    for (const peer of this.ctx.getWebSockets("viewer")) {
      if (peer.readyState !== WebSocket.OPEN) continue;
      try {
        peer.send(payload);
      } catch {
        /* ignore */
      }
    }
  }

  private async runAnalysis(): Promise<Analysis> {
    const ready = this.llmReady();
    if (!ready.ok) {
      const a: Analysis = { ts: new Date().toISOString(), summary: "", questions: [], error: ready.error };
      this.lastAnalysis = a;
      return a;
    }
    if (this.analyzing) {
      return this.lastAnalysis ?? { ts: new Date().toISOString(), summary: "", questions: [] };
    }
    this.analyzing = true;
    const seq = this.snapSeq;
    try {
      const text = await completeVision(
        this.lastSnap!,
        ANALYZE_PROMPT,
        this.apiKey(),
        this.env.DEEPSEEK_BASE_URL || DEFAULT_BASE,
        this.env.DEEPSEEK_MODEL || DEFAULT_MODEL,
      );
      const a = analysisFromModel(parseJsonObject(text));
      this.lastAnalysis = a;
      this.history.unshift(a);
      this.history = this.history.slice(0, 30);
      await this.persistAnalysis(a);
      this.broadcastAnalysis(a);
      return a;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(JSON.stringify({ message: "llm analyze failed", error: msg }));
      const a: Analysis = { ts: new Date().toISOString(), summary: "", questions: [], error: msg };
      this.lastAnalysis = a;
      await this.persistAnalysis(a);
      return a;
    } finally {
      this.analyzing = false;
      this.analyzedSeq = seq;
      if (this.snapSeq > seq && this.apiKey()) {
        await this.ctx.storage.setAlarm(Date.now() + 500);
      }
    }
  }
}
