import { PLAYER_HTML } from "./player";
import { StreamRoom, type Env } from "./room";

export { StreamRoom };

export function isPublicEdge(env: Env): boolean {
  return (env.EDGE_PUBLIC ?? "off") === "on";
}

/**
 * Publisher auth is header-only. The stream key must never travel in a
 * URL query string, where it lands in logs and history. Deploy order:
 * origin first (it sends the header; older Workers already accept it),
 * then this Worker.
 */
export async function tokenOk(request: Request, env: Env): Promise<boolean> {
  const expected = env.STREAM_TOKEN ?? "";
  if (!expected) return false;
  const auth = request.headers.get("Authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!given) return false;
  const enc = new TextEncoder();
  const [ga, ea] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(ga, ea);
}

function securityHeaders(): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
  };
}

let playerEtag = "";

async function playerResponse(request: Request): Promise<Response> {
  if (!playerEtag) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(PLAYER_HTML),
    );
    playerEtag =
      '"' +
      [...new Uint8Array(digest).slice(0, 8)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("") +
      '"';
  }
  const headers = {
    "content-type": "text/html; charset=utf-8",
    // Revalidate every load: a 304 is cheap, a stale player against a
    // new protocol is a broken stream.
    "cache-control": "no-cache, must-revalidate",
    etag: playerEtag,
    ...securityHeaders(),
  };
  if (request.headers.get("If-None-Match") === playerEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(PLAYER_HTML, { headers });
}

/**
 * One room in production. An unauthenticated `?room=` parameter would let
 * anyone mint unbounded Durable Objects (cost and quota DoS) and reset
 * per-room rate limits by rotating names. Tests opt in explicitly.
 */
function roomName(url: URL, env: Env): string {
  if ((env.ALLOW_TEST_ROOMS ?? "off") !== "on") return "default";
  const name = url.searchParams.get("room");
  return name && /^[a-zA-Z0-9_-]{1,64}$/.test(name) ? name : "default";
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!isPublicEdge(env) && url.pathname !== "/health") {
      return new Response("streamaid edge is off", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8", ...securityHeaders() },
      });
    }
    if (url.pathname === "/" || url.pathname === "/view") {
      return playerResponse(request);
    }
    if (url.pathname === "/health") {
      return Response.json(
        { ok: true },
        { headers: { "cache-control": "no-store", ...securityHeaders() } },
      );
    }

    const stub = env.STREAM_ROOM.getByName(roomName(url, env));

    if (url.pathname === "/publish") {
      if (!(await tokenOk(request, env))) {
        console.log(JSON.stringify({ message: "unauthorized", path: url.pathname }));
        return Response.json(
          { error: "unauthorized" },
          { status: 401, headers: securityHeaders() },
        );
      }
      return stub.fetch(request);
    }

    if (url.pathname === "/watch" || url.pathname === "/stream.ws" || url.pathname.startsWith("/api/")) {
      return stub.fetch(request);
    }
    return new Response("not found", { status: 404, headers: securityHeaders() });
  },
} satisfies ExportedHandler<Env>;
