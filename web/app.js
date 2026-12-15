"use strict";

const LIVE_EDGE_S = 0.7;
const CATCHUP_LEAD_S = 1.0;
const CATCHUP_RATE = 1.08;
// Queue budget in bytes and count: 24 GOP fragments was about 12 s of
// stale video. Overflow resyncs at the live edge instead of dropping a
// dependent fragment and corrupting decode.
const PENDING_MAX = 40;
const PENDING_MAX_BYTES = 8 * 1024 * 1024;
const TYPE_INIT = 1;
const TYPE_FRAG = 2;
const TYPE_JPEG = 3;
const TYPE_SNAP = 4;

function getCookie(name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = (typeof document !== "undefined" && document.cookie || "").match(
    new RegExp("(?:^|; )" + esc + "=([^;]*)")
  );
  return m ? decodeURIComponent(m[1]) : "";
}
function setCookie(name, value) {
  document.cookie = name + "=" + encodeURIComponent(value) + "; path=/; Max-Age=14400; SameSite=Strict";
}
function currentToken() {
  try {
    const q = new URLSearchParams(typeof location !== "undefined" ? location.search : "").get("token");
    if (q && q.trim()) return q.trim();
  } catch (e) { /* ignore */ }
  return getCookie("streamaid_token");
}
function hasViewerSession() {
  return getCookie("streamaid_viewer") === "1" || !!getCookie("streamaid_session");
}
function url(path) {
  let out = path;
  const token = currentToken();
  if (token && out.indexOf("token=") < 0) {
    out += (out.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(token);
  }
  const session = getCookie("streamaid_session");
  if (session && out.indexOf("session=") < 0) {
    out += (out.includes("?") ? "&" : "?") + "session=" + encodeURIComponent(session);
  }
  return out;
}

let cfg = null;
let mode = "ffmpeg";
let eventSource = null;
let ms = null, sb = null, ws = null, pending = [], pendingBytes = 0;
let mseReconnectTimer = null, jpegReconnectTimer = null;
let liveSeeked = false;
let wsFails = 0;
let playerGen = 0, haveInit = false, lastInitKey = "", quotaRetried = false;
let ackFrags = 0, ackBytes = 0, lastFragAt = 0, watchdogTimer = null;
let playerMode = "";
let lastCT = -1, lastCTAt = 0, seekDeadline = 0;

function $(id) {
  return document.getElementById(id);
}

function isDrawerOpen() {
  const d = $("config-drawer");
  return !!(d && !d.classList.contains("hidden"));
}
function setHidden(el, hidden) {
  if (!el) return;
  el.classList.toggle("hidden", !!hidden);
  if ("hidden" in el) el.hidden = !!hidden;
}

function featureFlags() {
  const llmEl = $("cfg-llm-enabled");
  const aiEl = $("cfg-ai-enabled");
  const ctlEl = $("cfg-control-enabled");
  const audioEl = $("cfg-audio");
  const modeEl = $("cfg-mode");
  const mode = (modeEl && modeEl.value) || (cfg && cfg.encoder && cfg.encoder.mode) || "ffmpeg";
  return {
    llm: llmEl ? !!llmEl.checked : !!(cfg && cfg.llm && cfg.llm.enabled),
    ai: aiEl ? !!aiEl.checked : !!(cfg && cfg.control && cfg.control.ai_enabled),
    ctl: ctlEl ? !!ctlEl.checked : !!(cfg && cfg.control && cfg.control.enabled),
    block: ($("cfg-block-local") ? !!$("cfg-block-local").checked : !!(cfg && cfg.control && cfg.control.block_local)),
    blankScreen: ($("cfg-blank-screen") ? !!$("cfg-blank-screen").checked : !!(cfg && cfg.control && cfg.control.blank_screen)),
    lockOnEnd: ($("cfg-lock-on-end") ? !!$("cfg-lock-on-end").checked : !!(cfg && cfg.control && cfg.control.lock_on_end)),
    record: ($("cfg-record-sessions") ? !!$("cfg-record-sessions").checked : !!(cfg && cfg.control && cfg.control.record_sessions)),
    unattended: ($("cfg-unattended") ? !!$("cfg-unattended").checked : !!(cfg && cfg.access && cfg.access.unattended)),
    keepAwake: ($("cfg-keep-awake") ? !!$("cfg-keep-awake").checked : !!(cfg && cfg.control && cfg.control.keep_awake)),
    audio: audioEl ? !!audioEl.checked : !!(cfg && cfg.capture && cfg.capture.audio),
    voice: ($("cfg-voice") ? !!$("cfg-voice").checked : !!(cfg && cfg.control && cfg.control.voice)),
    mjpeg: mode === "mjpeg",
  };
}

function syncEncoderUi() {
  const modeEl = $("cfg-mode");
  const mode = (modeEl && modeEl.value) || (cfg && cfg.encoder && cfg.encoder.mode) || "ffmpeg";
  const mjpeg = mode === "mjpeg";
  setHidden($("jpeg-fields"), !mjpeg);
  setHidden($("bitrate-fields"), mjpeg);
  setHidden($("gop-fields"), mjpeg);
}

function syncFeatureUi() {
  const f = featureFlags();
  setHidden($("llm-fields"), !f.llm);
  setHidden($("ctl-hint"), !f.ctl);
  setHidden($("keys-hint"), !f.ctl);
  setHidden($("keys-bar"), !f.ctl);
  setHidden($("block-local-fields"), !f.ctl);
  setHidden($("block-hint"), !(f.ctl && f.block));
  setHidden($("blank-screen-fields"), !f.ctl);
  setHidden($("blank-screen-hint"), !(f.ctl && f.blankScreen));
  setHidden($("lock-on-end-fields"), !f.ctl);
  setHidden($("lock-on-end-hint"), !(f.ctl && f.lockOnEnd));
  setHidden($("record-fields"), !f.ctl);
  setHidden($("record-hint"), !(f.ctl && f.record));
  setHidden($("recordings-section"), !(f.ctl && f.record));
  setHidden($("ai-hint"), !f.ai);
  setHidden($("cu-cancel"), !f.ai);
  setHidden($("cu-section"), !f.ai);
  setHidden($("files-section"), !f.ctl);
  setHidden($("chat-section"), !f.ctl);
  setHidden($("chat-hint"), !f.ctl);
  setHidden($("analysis-section"), !f.llm);
  setHidden($("analysis-banner"), !f.llm);
  setHidden($("analysis-pane"), !(f.llm || f.ai || f.ctl));
  setHidden($("unattended-hint"), !f.unattended);
  setHidden($("unattended-fields"), !f.unattended);
  setHidden($("keep-awake-fields"), !(f.ctl || f.unattended));
  setHidden($("keep-awake-hint"), !((f.ctl || f.unattended) && f.keepAwake));
  setHidden($("wol-fields"), !(f.ctl || f.unattended || f.keepAwake));
  setHidden($("audio-hint"), !f.audio);
  setHidden($("audio-fields"), !(f.audio && !f.mjpeg));
  setHidden($("unmute"), !(f.audio && !f.mjpeg));
  setHidden($("voice-hint"), !f.voice);
  setHidden($("voice-aec-hint"), !(f.voice && f.audio && !f.mjpeg));
  setHidden($("talk"), !f.voice);
  syncEncoderUi();
  syncPermissionUi();
  if (f.ctl) refreshFiles();
  if (f.ctl && f.record) refreshRecordings();
}

function setDrawerOpen(open) {
  const d = $("config-drawer");
  const backdrop = $("drawer-backdrop");
  if (d) d.classList.toggle("hidden", !open);
  if (backdrop) backdrop.classList.toggle("hidden", !open);
  if (open && d && cfg) fillConfigForm(cfg);
}
function closeDrawer() {
  setDrawerOpen(false);
}
function openDrawer() {
  setDrawerOpen(true);
}

async function api(path, opts) {
  opts = opts || {};
  const headers = Object.assign({}, opts.headers || {});
  const token = currentToken();
  if (token && !headers.Authorization) headers.Authorization = "Bearer " + token;
  const res = await fetch(url(path), Object.assign({}, opts, {
    headers: headers,
    credentials: "same-origin",
  }));
  if (res.status === 401) {
    if (!hasViewerSession()) showLogin();
    throw new Error("unauthorized");
  }
  return res;
}

function showLoginError(msg) {
  const el = $("login-error");
  if (el) el.textContent = msg || "";
}
function showLogin() {
  const el = $("login-overlay");
  if (el) el.classList.remove("hidden");
}
function hideLogin() {
  const el = $("login-overlay");
  if (el) el.classList.add("hidden");
  showLoginError("");
}

function fmtTs(ts) {
  return String(ts || "").replace("T", " ").slice(0, 19);
}

function renderStatus(s) {
  const cap = (s && s.capture) || {};
  const st = (s && s.stream) || {};
  const llm = (s && s.llm) || {};
  const q = (s && s.quality) || {};
  const fps = (cap.fps_actual || 0).toFixed(1);
  const label = st.mode === "ffmpeg" ? "h264" : (st.mode === "hevc" ? "hevc" : "mjpeg");
  const qsel = $("stream-quality");
  if (qsel && st.preset && document.activeElement !== qsel) qsel.value = st.preset;
  const n = st.clients || 0;
  const el = $("status-pill");
  if (!el) return;
  el.textContent = fps + " fps · " + label + " · ws · " + n + " client" + (n === 1 ? "" : "s");
  el.classList.toggle("error", !!(cap.error || llm.last_error));
  el.title = (cap.error ? "capture: " + cap.error + " " : "") + (llm.last_error ? "llm: " + llm.last_error : "");
  const qp = $("quality-pill");
  if (!qp) return;
  if (q.last_check_at) {
    qp.textContent = "quality " + (q.score || 0) + "% " + (q.ok ? "✓" : "⚠");
    qp.classList.toggle("error", !q.ok);
  } else {
    qp.textContent = "quality —";
  }
  const ctl = (s && s.control) || {};
  setHidden($("session-banner"), !ctl.controller);
  const lab = $("session-banner-label");
  if (lab) {
    let t = ctl.blocking ? "REMOTE SESSION · LOCAL INPUT LOCKED" : "REMOTE SESSION";
    if (ctl.blanking) t += " · SCREEN BLANKED";
    if (ctl.recording) t += " · RECORDING";
    lab.textContent = t;
  }
  if (typeof ctl.voice === "boolean") setHidden($("talk"), !ctl.voice);
  if (s && s.permissions) syncPermissionUi(s.permissions);
  if (s && s.wol) fillWolMacs(s.wol.macs);
  if (featureFlags().record) refreshRecordings();
}

let lastWolMacs = [];
function fillWolMacs(macs) {
  lastWolMacs = (macs || []).filter(Boolean);
  const el = $("wol-host-mac");
  if (el) el.textContent = lastWolMacs.length ? ("This Mac: " + lastWolMacs.join(", ")) : "This Mac: —";
  setHidden($("wol-copy"), !lastWolMacs.length);
}

function copyWolMac() {
  const t = lastWolMacs.join(", ");
  if (!t) return "";
  applyClipboardText(t);
  return t;
}

function wolPayload(mac) {
  return { mac: String(mac || "").trim() };
}

function sendWol() {
  const mac = $("cfg-wol-mac") && $("cfg-wol-mac").value;
  const note = $("wol-hint");
  fetch(url("/api/wol"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(wolPayload(mac))
  }).then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); }).then(function (res) {
    if (!note) return;
    note.textContent = res.ok
      ? ("Sent wake packet to " + ((res.body && res.body.mac) || mac))
      : ("Wake failed: " + ((res.body && res.body.error) || "bad MAC"));
  }).catch(function () {});
}

let lastPerm = { screen: true, accessibility: true, input: true };
function syncPermissionUi(p) {
  if (p) lastPerm = p;
  p = lastPerm || {};
  const screenOk = p.screen !== false;
  const axOk = p.accessibility !== false;
  const inputOk = p.input !== false;
  const needScreen = !screenOk;
  const needAx = !axOk && !!featureFlags().ctl;
  const needInput = !inputOk && !!featureFlags().block;
  setHidden($("perm-banner"), !needScreen && !needAx && !needInput);
  setHidden($("perm-screen"), !needScreen);
  setHidden($("perm-ax"), !needAx);
  setHidden($("perm-input"), !needInput);
  const lab = $("perm-banner-label");
  if (!lab) return;
  const bits = [];
  if (!screenOk) bits.push("Screen Recording");
  if (!axOk) bits.push("Accessibility");
  if (needInput) bits.push("Input Monitoring");
  lab.textContent = bits.length
    ? ("Allow " + bits.join(" and ") + " in System Settings")
    : "PERMISSION NEEDED";
}

function openPrivacyPane(which) {
  fetch(url("/api/permissions/open"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ which: which })
  }).catch(function () {});
}

function wsUrl() {
  // Same-origin UI always plays the local hub unless ?watch= is set.
  // cloudflare.watch_url is for the edge player, not this page — using it
  // here made localhost go black when the Worker publisher dropped.
  const q = new URLSearchParams(typeof location !== "undefined" ? location.search : "");
  const fromQuery = q.get("watch");
  const base = fromQuery || url("/stream.ws");
  const u = new URL(base, typeof location !== "undefined" ? location.href : "http://127.0.0.1/");
  u.protocol = u.protocol.replace("http", "ws");
  return u.toString();
}

function normEvent(el, ev) {
  const r = el.getBoundingClientRect();
  const x = r.width ? (ev.clientX - r.left) / r.width : 0;
  const y = r.height ? (ev.clientY - r.top) / r.height : 0;
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}

function sendControl(action, extra) {
  if (!ws || ws.readyState !== 1) return;
  const msg = Object.assign({ type: "control", action: action }, extra || {});
  try { ws.send(JSON.stringify(msg)); } catch (e) { /* ignore */ }
}

function qualityPayload(preset) {
  return { type: "quality", preset: String(preset || "quality") };
}

function sendQuality(preset) {
  if (!ws || ws.readyState !== 1) return;
  const p = qualityPayload(preset);
  try { ws.send(JSON.stringify(p)); } catch (e) { /* ignore */ }
}

function bindStreamQuality(sel) {
  if (!sel || sel.dataset.qBound) return;
  sel.dataset.qBound = "1";
  sel.addEventListener("change", function () {
    sendQuality(sel.value);
  });
}

function voicePayload(pcm, rate) {
  return { type: "voice", pcm: pcm, rate: rate || 16000 };
}

function talkMicConstraints() {
  return {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1
    },
    video: false
  };
}

function sendVoice(u8, rate) {
  if (!ws || ws.readyState !== 1) return;
  if (!u8 || !u8.length) return;
  try { ws.send(JSON.stringify(voicePayload(bytesToB64(u8), rate || 16000))); } catch (e) { /* ignore */ }
}

let talkState = null;
let talkEchoSaved = null;
function setTalkEchoGate(on) {
  const video = $("stream-video");
  if (on) {
    if (talkEchoSaved) return talkEchoSaved;
    talkEchoSaved = {
      muted: video ? !!video.muted : true,
      volume: video && typeof video.volume === "number" ? video.volume : 1
    };
    if (video) video.muted = true;
    return talkEchoSaved;
  }
  if (talkEchoSaved && video) {
    video.muted = !!talkEchoSaved.muted;
    if (typeof talkEchoSaved.volume === "number") video.volume = talkEchoSaved.volume;
    const unmute = $("unmute");
    if (unmute) unmute.textContent = video.muted ? "Unmute" : "Mute";
  }
  talkEchoSaved = null;
  return talkEchoSaved;
}

function stopTalk() {
  if (!talkState) return;
  try { talkState.proc.disconnect(); } catch (e) {}
  try { talkState.src.disconnect(); } catch (e) {}
  try { talkState.ac.close(); } catch (e) {}
  if (talkState.stream) talkState.stream.getTracks().forEach(function (t) { t.stop(); });
  talkState = null;
  setTalkEchoGate(false);
  const btn = $("talk");
  if (btn) { btn.textContent = "Talk"; btn.classList.remove("on"); }
}

function startTalk() {
  if (talkState || typeof navigator === "undefined" || !navigator.mediaDevices) return;
  navigator.mediaDevices.getUserMedia(talkMicConstraints()).then(function (stream) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
    const ac = new AC();
    const src = ac.createMediaStreamSource(stream);
    const proc = ac.createScriptProcessor(4096, 1, 1);
    const mute = ac.createGain();
    mute.gain.value = 0;
    proc.onaudioprocess = function (ev) {
      if (!talkState) return;
      const input = ev.inputBuffer.getChannelData(0);
      const outRate = 16000;
      const step = ac.sampleRate / outRate;
      const n = Math.max(0, Math.floor(input.length / step));
      if (n < 1) return;
      const pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        const s = Math.max(-1, Math.min(1, input[Math.floor(i * step)] || 0));
        pcm[i] = s < 0 ? s * 32768 : s * 32767;
      }
      sendVoice(new Uint8Array(pcm.buffer), outRate);
    };
    src.connect(proc);
    proc.connect(mute);
    mute.connect(ac.destination);
    setTalkEchoGate(true);
    talkState = { stream: stream, ac: ac, src: src, proc: proc };
    const btn = $("talk");
    if (btn) { btn.textContent = "Talking…"; btn.classList.add("on"); }
  }).catch(function () {});
}

function bindTalk(btn) {
  if (!btn || btn.dataset.talkBound) return;
  btn.dataset.talkBound = "1";
  btn.addEventListener("click", function () {
    if (talkState) stopTalk();
    else startTalk();
  });
}

function watchRecordMime() {
  if (typeof MediaRecorder === "undefined") return "";
  const types = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];
  for (let i = 0; i < types.length; i++) {
    try {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(types[i])) return types[i];
    } catch (e) { /* ignore */ }
  }
  return "video/webm";
}

function streamForRecord() {
  const video = $("stream-video");
  if (video && !video.classList.contains("hidden") && video.captureStream) {
    try { return video.captureStream(); } catch (e) { /* ignore */ }
  }
  const canvas = $("stream-canvas");
  if (canvas && !canvas.classList.contains("hidden") && canvas.captureStream) {
    try { return canvas.captureStream(30); } catch (e) { /* ignore */ }
  }
  return null;
}

function saveWatchRecord(blob, mime) {
  const ext = (mime || "").indexOf("mp4") >= 0 ? "mp4" : "webm";
  const name = "session-" + new Date().toISOString().replace(/[:.]/g, "-") + "." + ext;
  function fallback() {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(function () { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 2000);
  }
  if (window.showSaveFilePicker) {
    window.showSaveFilePicker({ suggestedName: name }).then(function (h) {
      return h.createWritable();
    }).then(function (w) {
      return w.write(blob).then(function () { return w.close(); });
    }).catch(function () { fallback(); });
    return;
  }
  fallback();
}

let recState = null;
function syncRecBtn() {
  const btn = $("rec");
  if (!btn) return;
  btn.textContent = recState ? "Stop" : "Record";
  btn.classList.toggle("on", !!recState);
}

function startWatchRecord() {
  if (recState || typeof MediaRecorder === "undefined") return false;
  const stream = streamForRecord();
  if (!stream) return false;
  const mime = watchRecordMime();
  let mr;
  try {
    mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch (e) {
    return false;
  }
  const chunks = [];
  mr.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
  mr.onstop = function () {
    const type = (mr.mimeType || mime || "video/webm");
    recState = null;
    syncRecBtn();
    if (!chunks.length) return;
    saveWatchRecord(new Blob(chunks, { type: type }), type);
  };
  recState = mr;
  try { mr.start(1000); } catch (e) { recState = null; return false; }
  syncRecBtn();
  return true;
}

function stopWatchRecord() {
  if (!recState) return;
  const mr = recState;
  try { mr.stop(); } catch (e) { recState = null; syncRecBtn(); }
}

function bindRec(btn) {
  if (!btn || btn.dataset.recBound) return;
  btn.dataset.recBound = "1";
  btn.addEventListener("click", function () {
    if (recState) stopWatchRecord();
    else startWatchRecord();
  });
}

function isWatchFullscreen() {
  const el = document.fullscreenElement || document.webkitFullscreenElement;
  return !!el;
}

function fullscreenTarget() {
  return $("stream-pane") || $("stage") || document.documentElement;
}

function syncFsBtn() {
  const btn = $("fs");
  if (!btn) return;
  btn.textContent = isWatchFullscreen() ? "Exit" : "Full";
  btn.classList.toggle("on", isWatchFullscreen());
}

function toggleWatchFullscreen() {
  const doc = document;
  if (isWatchFullscreen()) {
    const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
    if (exit) exit.call(doc);
    return;
  }
  const el = fullscreenTarget();
  if (!el) return;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (req) req.call(el);
}

function bindFs(btn) {
  if (!btn || btn.dataset.fsBound) return;
  btn.dataset.fsBound = "1";
  btn.addEventListener("click", function () { toggleWatchFullscreen(); });
  document.addEventListener("fullscreenchange", syncFsBtn);
  document.addEventListener("webkitfullscreenchange", syncFsBtn);
}

function comboPayload(key, modifiers) {
  return {
    type: "control",
    action: "key",
    key: String(key || ""),
    modifiers: (modifiers || []).slice(),
  };
}

function sendCombo(key, modifiers) {
  if (!key) return;
  const p = comboPayload(key, modifiers);
  sendControl(p.action, { key: p.key, modifiers: p.modifiers });
}

function bindKeysBar(el) {
  if (!el || el.dataset.keysBound) return;
  el.dataset.keysBound = "1";
  el.addEventListener("mousedown", function (ev) { ev.preventDefault(); });
  el.addEventListener("click", function (ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!btn || !el.contains(btn)) return;
    const key = btn.getAttribute("data-key");
    if (!key) return;
    const raw = btn.getAttribute("data-mods") || "";
    const mods = raw ? raw.split(",").map(function (s) { return s.trim(); }).filter(Boolean) : [];
    sendCombo(key, mods);
  });
}

function chatPayload(text) {
  const t = String(text || "").trim();
  return { type: "chat", text: t.length > 2000 ? t.slice(0, 2000) : t };
}

function sendChat(text) {
  if (!ws || ws.readyState !== 1) return;
  const p = chatPayload(text);
  if (!p.text) return;
  try { ws.send(JSON.stringify(p)); } catch (e) { /* ignore */ }
}

function appendChat(msg) {
  const log = $("chat-log");
  if (!log || !msg || !msg.text) return;
  const line = document.createElement("div");
  line.className = "chat-line " + (msg.from === "host" ? "host" : "viewer");
  const who = document.createElement("span");
  who.className = "chat-from";
  who.textContent = msg.from === "host" ? "Host" : "Remote";
  const body = document.createElement("span");
  body.textContent = msg.text;
  line.appendChild(who);
  line.appendChild(body);
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

function handleChatMsg(msg) {
  if (!msg) return;
  if (msg.type === "chat-history" && Array.isArray(msg.messages)) {
    const log = $("chat-log");
    if (log) log.textContent = "";
    msg.messages.forEach(appendChat);
    return;
  }
  if (msg.type === "chat") appendChat(msg);
}

function bindChatForm(form) {
  if (!form || form.dataset.chatBound) return;
  form.dataset.chatBound = "1";
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    const input = $("chat-input");
    if (!input) return;
    sendChat(input.value);
    input.value = "";
  });
}

function mouseButtonName(ev) {
  if (ev.button === 2) return "right";
  if (ev.button === 1) return "middle";
  return "left";
}

function eventMods(ev) {
  const m = [];
  if (ev.metaKey) m.push("Meta");
  if (ev.ctrlKey) m.push("Control");
  if (ev.altKey) m.push("Alt");
  if (ev.shiftKey) m.push("Shift");
  return m;
}

function pointerPayload(el, ev) {
  const p = normEvent(el, ev);
  return {
    x: p.x,
    y: p.y,
    button: mouseButtonName(ev),
    clicks: ev.detail || 1,
    modifiers: eventMods(ev),
  };
}

function applyClipboardText(text) {
  if (!text || typeof navigator === "undefined" || !navigator.clipboard || !navigator.clipboard.writeText) return;
  navigator.clipboard.writeText(text).catch(function () {});
}

function applyClipboardPngBlob(blob) {
  if (!blob || typeof navigator === "undefined" || !navigator.clipboard || !window.ClipboardItem) return;
  navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).catch(function () {});
}

function applyClipboardPng(b64) {
  if (!b64) return;
  try {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    applyClipboardPngBlob(new Blob([u8], { type: "image/png" }));
  } catch (e) { /* ignore */ }
}

const CLIP_PNG_MAX = 128 * 1024 * 1024;
const CLIP_PNG_CHUNK = 24 * 1024;
let incomingPng = null;

function sendClipboardPng(u8) {
  if (!u8 || !u8.length || u8.length > CLIP_PNG_MAX) return;
  if (u8.length <= CLIP_PNG_CHUNK) {
    sendControl("clipboard", { mime: "image/png", data: bytesToB64(u8) });
    return;
  }
  sendControl("clipboard", { mime: "image/png", phase: "begin", size: u8.length });
  let off = 0;
  function pump() {
    let n = 0;
    while (n < 8 && off < u8.length) {
      const end = Math.min(off + CLIP_PNG_CHUNK, u8.length);
      sendControl("clipboard", { mime: "image/png", phase: "chunk", data: bytesToB64(u8.subarray(off, end)) });
      off = end;
      n += 1;
    }
    if (off >= u8.length) sendControl("clipboard", { mime: "image/png", phase: "end" });
    else setTimeout(pump, 0);
  }
  pump();
}

function handleClipboardMsg(msg) {
  if (msg.mime === "image/png") {
    if (msg.action === "begin") {
      const size = Number(msg.size) || 0;
      incomingPng = (size > 0 && size <= CLIP_PNG_MAX) ? { size: size, parts: [], got: 0 } : null;
      return;
    }
    if (msg.action === "chunk" && incomingPng) {
      const u8 = b64ToBytes(msg.data);
      if (!u8 || incomingPng.got + u8.length > incomingPng.size || incomingPng.got + u8.length > CLIP_PNG_MAX) {
        incomingPng = null;
        return;
      }
      incomingPng.parts.push(u8);
      incomingPng.got += u8.length;
      return;
    }
    if (msg.action === "end" && incomingPng) {
      const done = incomingPng;
      incomingPng = null;
      if (done.got !== done.size) return;
      applyClipboardPngBlob(new Blob(done.parts, { type: "image/png" }));
      return;
    }
    if (msg.data) applyClipboardPng(msg.data);
    return;
  }
  if (typeof msg.text === "string") applyClipboardText(msg.text);
}

function pasteImageFile(file) {
  if (!file || file.size > CLIP_PNG_MAX) return;
  function fromBuf(buf) { sendClipboardPng(new Uint8Array(buf)); }
  if (file.type === "image/png") {
    file.arrayBuffer().then(fromBuf).catch(function () {});
    return;
  }
  if (typeof createImageBitmap !== "function") {
    file.arrayBuffer().then(fromBuf).catch(function () {});
    return;
  }
  createImageBitmap(file).then(function (bmp) {
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(bmp, 0, 0);
    c.toBlob(function (blob) {
      if (!blob) return;
      blob.arrayBuffer().then(fromBuf).catch(function () {});
    }, "image/png");
  }).catch(function () {
    file.arrayBuffer().then(fromBuf).catch(function () {});
  });
}

const FILE_MAX = 2 * 1024 * 1024 * 1024;
const FILE_CHUNK = 24 * 1024;
const pendingUploads = {};

function bytesToB64(u8) {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) {
    s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + step, u8.length)));
  }
  return btoa(s);
}

function sendFileJson(msg) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(msg)); return true; } catch (e) { /* fall through */ }
  }
  return false;
}

function makeFilePane(root) {
  return { root: root || "inbox", path: "", selected: [], items: [], anchor: null };
}
let filePanes = { a: makeFilePane("inbox"), b: makeFilePane("desktop") };
let fileFocus = "a";
let fileSplitOn = false;
let fileClip = null;

function P(id) {
  if (id === "b" && fileSplitOn) return filePanes.b;
  if (id === "a") return filePanes.a;
  return fileSplitOn && fileFocus === "b" ? filePanes.b : filePanes.a;
}

function paneEls(id) {
  if (id === "b") {
    return {
      pane: $("file-pane-b"),
      roots: $("file-b-roots"),
      path: $("file-b-path"),
      list: $("file-b-list"),
      drop: $("file-b-drop")
    };
  }
  return {
    pane: $("file-pane-a"),
    roots: $("file-roots"),
    path: $("file-path"),
    list: $("file-list"),
    drop: $("file-drop")
  };
}

function setFileFocus(id) {
  fileFocus = id === "b" && fileSplitOn ? "b" : "a";
  const a = $("file-pane-a");
  const b = $("file-pane-b");
  if (a) a.classList.toggle("on", fileFocus === "a");
  if (b) b.classList.toggle("on", fileFocus === "b");
  syncFileSel();
  syncFilePaste();
}

function setFileSplit(on) {
  fileSplitOn = !!on;
  const wrap = $("files-panes");
  const btn = $("file-split");
  if (wrap) wrap.classList.toggle("split", fileSplitOn);
  setHidden($("file-pane-b"), !fileSplitOn);
  if (btn) btn.classList.toggle("on", fileSplitOn);
  if (!fileSplitOn) setFileFocus("a");
  else {
    setFileFocus(fileFocus);
    browseFiles(P("b").root, P("b").path, "b");
  }
  return fileSplitOn;
}

function bindFilePane(el, id) {
  if (!el || el.dataset.paneBound) return;
  el.dataset.paneBound = "1";
  el.addEventListener("mousedown", function () { setFileFocus(id); });
}

function bindFileSplit(el) {
  if (!el || el.dataset.splitBound) return;
  el.dataset.splitBound = "1";
  el.addEventListener("click", function () { setFileSplit(!fileSplitOn); });
}

function fileLocQuery(id) {
  const p = P(id);
  return "root=" + encodeURIComponent(p.root) + "&path=" + encodeURIComponent(p.path);
}

function fileNamesQuery(names) {
  let q = fileLocQuery();
  (names || []).forEach(function (n) {
    q += "&name=" + encodeURIComponent(n);
  });
  return q;
}

function selectedFileNames(id) {
  return P(id).selected.map(function (s) { return s.name; });
}

function selectedHasDir(id) {
  return P(id).selected.some(function (s) { return s.dir; });
}

function fileRangeItems(items, from, to) {
  items = items || [];
  let a = -1;
  let b = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].name === from) a = i;
    if (items[i].name === to) b = i;
  }
  if (a < 0) a = b;
  if (b < 0) b = a;
  if (a < 0) return [];
  if (a > b) {
    const t = a;
    a = b;
    b = t;
  }
  return items.slice(a, b + 1);
}

function toggleFileSel(name, dir, on, id) {
  const n = String(name || "").trim();
  if (!n) return;
  const p = P(id);
  p.selected = p.selected.filter(function (s) { return s.name !== n; });
  if (on) p.selected.push({ name: n, dir: !!dir });
  p.anchor = n;
  syncFileSelChecks(id);
  syncFileSel();
}

function syncFileSelChecks(id) {
  const ul = paneEls(id).list;
  if (!ul) return;
  const selected = {};
  P(id).selected.forEach(function (s) { selected[s.name] = true; });
  ul.querySelectorAll("li[data-name]").forEach(function (li) {
    const name = li.getAttribute("data-name");
    const cb = li.querySelector('input[type="checkbox"]');
    const on = !!selected[name];
    if (cb) cb.checked = on;
    li.classList.toggle("on", on);
  });
}

function clickFileSel(ev, name, dir, id) {
  const n = String(name || "").trim();
  const p = P(id);
  if (!n) return p.selected;
  if (id) setFileFocus(id);
  const accel = !!(ev && (ev.metaKey || ev.ctrlKey));
  const shift = !!(ev && ev.shiftKey);
  if (shift && p.anchor) {
    const range = fileRangeItems(p.items, p.anchor, n);
    if (accel) {
      const have = {};
      p.selected.forEach(function (s) { have[s.name] = s; });
      range.forEach(function (e) { have[e.name] = { name: e.name, dir: !!e.dir }; });
      p.selected = p.items.filter(function (e) { return have[e.name]; }).map(function (e) {
        return { name: e.name, dir: !!e.dir };
      });
    } else {
      p.selected = range.map(function (e) { return { name: e.name, dir: !!e.dir }; });
    }
    syncFileSelChecks(id);
    syncFileSel();
    return p.selected;
  }
  if (accel) {
    const on = !p.selected.some(function (s) { return s.name === n; });
    toggleFileSel(n, dir, on, id);
    return p.selected;
  }
  p.selected = [{ name: n, dir: !!dir }];
  p.anchor = n;
  syncFileSelChecks(id);
  syncFileSel();
  return p.selected;
}

function selectAllFiles(id) {
  const p = P(id);
  p.selected = p.items.map(function (e) { return { name: e.name, dir: !!e.dir }; });
  if (p.items.length) p.anchor = p.items[p.items.length - 1].name;
  syncFileSelChecks(id);
  syncFileSel();
  return p.selected;
}

function pruneFileSel(files, id) {
  const live = {};
  (files || []).forEach(function (f) { if (f && f.name) live[f.name] = !!f.dir; });
  const p = P(id);
  p.selected = p.selected.filter(function (s) { return Object.prototype.hasOwnProperty.call(live, s.name); });
  p.selected.forEach(function (s) { s.dir = live[s.name]; });
  syncFileSel();
}

function syncFileSel() {
  const p = P();
  const n = p.selected.length;
  const names = selectedFileNames();
  ["file-sel-copy", "file-sel-cut", "file-sel-delete"].forEach(function (id) {
    setHidden($(id), n === 0);
  });
  const get = $("file-sel-get");
  if (get) {
    setHidden(get, n === 0);
    if (n) {
      get.href = url("/api/files/download?" + fileNamesQuery(names));
      get.download = n === 1 ? (p.selected[0].dir ? names[0] + ".zip" : names[0]) : "files.zip";
    }
  }
  setHidden($("file-sel-all"), p.items.length === 0);
}

function addFileCheck(li, f, id) {
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.setAttribute("aria-label", "Select " + f.name);
  cb.checked = P(id).selected.some(function (s) { return s.name === f.name; });
  cb.addEventListener("click", function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.shiftKey) clickFileSel(ev, f.name, !!f.dir, id);
    else clickFileSel({ metaKey: true, ctrlKey: true, shiftKey: false }, f.name, !!f.dir, id);
  });
  li.appendChild(cb);
  return cb;
}

function bindFileRowSel(li, f, id) {
  li.setAttribute("data-name", f.name);
  li.classList.toggle("on", P(id).selected.some(function (s) { return s.name === f.name; }));
  li.addEventListener("click", function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest("button, a, input")) return;
    clickFileSel(ev, f.name, !!f.dir, id);
  });
}

function bindFileListKeys(ul, id) {
  if (!ul || ul.dataset.keysBound) return;
  ul.dataset.keysBound = "1";
  ul.setAttribute("tabindex", "0");
  ul.addEventListener("keydown", function (ev) {
    if (!ev) return;
    const k = String(ev.key || "");
    if ((ev.metaKey || ev.ctrlKey) && k.toLowerCase() === "a") {
      ev.preventDefault();
      setFileFocus(id);
      selectAllFiles(id);
    }
  });
}

function joinFilePath(base, name) {
  return base ? base + "/" + name : name;
}

function parentFilePath(p) {
  const i = String(p || "").lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

const FILE_DRAG = "application/x-streamaid-files";

function sameFileLoc(aRoot, aPath, bRoot, bPath) {
  return String(aRoot || "inbox") === String(bRoot || "inbox") && String(aPath || "") === String(bPath || "");
}

function filterDropNames(names, fromPath, toPath) {
  fromPath = String(fromPath || "");
  toPath = String(toPath || "");
  return (names || []).map(function (n) { return String(n || "").trim(); }).filter(function (n) {
    if (!n) return false;
    const src = joinFilePath(fromPath, n);
    if (src === toPath) return false;
    if (toPath.indexOf(src + "/") === 0) return false;
    return true;
  });
}

function fileCopyKey(ev) {
  return !!(ev && (ev.altKey || ev.ctrlKey));
}

function fileDragPayload(name, id) {
  const p = P(id);
  let names = p.selected.map(function (s) { return s.name; });
  const n = String(name || "").trim();
  if (n && names.indexOf(n) < 0) names = [n];
  if (!names.length && n) names = [n];
  return { root: p.root, path: p.path, names: names };
}

function parseFileDrag(dt) {
  if (!dt) return null;
  let raw = "";
  try { raw = dt.getData(FILE_DRAG) || ""; } catch (e) { /* ignore */ }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || !Array.isArray(v.names) || !v.names.length) return null;
    return { root: v.root || "inbox", path: v.path || "", names: v.names };
  } catch (e) {
    return null;
  }
}

function browseFiles(root, path, id) {
  if (id !== "a" && id !== "b") id = fileFocus;
  if (id === "b" && !fileSplitOn) id = "a";
  const p = P(id);
  if (root) p.root = String(root);
  p.path = path == null ? p.path : String(path);
  p.selected = [];
  p.anchor = null;
  const els = paneEls(id);
  if (els.roots) {
    els.roots.querySelectorAll("button").forEach(function (b) {
      b.classList.toggle("on", b.getAttribute("data-root") === p.root);
    });
  }
  if (els.path) els.path.textContent = p.path ? (p.root + " / " + p.path.replace(/\//g, " / ")) : p.root;
  syncFileSel();
  syncFilePaste();
  refreshFiles();
  return { root: p.root, path: p.path };
}

function bindFileRoots(el, id) {
  if (!el || el.dataset.rootsBound) return;
  el.dataset.rootsBound = "1";
  el.addEventListener("click", function (ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!btn || !el.contains(btn)) return;
    const root = btn.getAttribute("data-root");
    if (!root) return;
    setFileFocus(id);
    browseFiles(root, "", id);
  });
  el.querySelectorAll("button[data-root]").forEach(function (btn) {
    bindFileDropTarget(btn, function () {
      return { root: btn.getAttribute("data-root"), path: "" };
    });
  });
}

function renderFileList(files, root, path, id) {
  if (id !== "a" && id !== "b") id = fileFocus;
  if (id === "b" && !fileSplitOn) id = "a";
  const p = P(id);
  const els = paneEls(id);
  if (root) p.root = root;
  if (typeof path === "string") p.path = path;
  if (els.roots) {
    els.roots.querySelectorAll("button").forEach(function (b) {
      b.classList.toggle("on", b.getAttribute("data-root") === p.root);
    });
  }
  if (els.path) els.path.textContent = p.path ? (p.root + " / " + p.path.replace(/\//g, " / ")) : p.root;
  const ul = els.list;
  if (!ul) return;
  ul.innerHTML = "";
  bindFileListKeys(ul, id);
  p.items = (files || []).map(function (f) { return { name: f.name, dir: !!f.dir }; });
  if (p.path) {
    const up = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Up";
    btn.addEventListener("click", function () { browseFiles(p.root, parentFilePath(p.path), id); });
    up.appendChild(btn);
    bindFileDropTarget(up, function () {
      return { root: P(id).root, path: parentFilePath(P(id).path) };
    });
    ul.appendChild(up);
  }
  pruneFileSel(files, id);
  (files || []).forEach(function (f) {
    const li = document.createElement("li");
    addFileCheck(li, f, id);
    bindFileRowSel(li, f, id);
    bindFileDrag(li, f, id);
    if (f.dir) {
      const open = document.createElement("button");
      open.type = "button";
      open.textContent = f.name + "/";
      open.addEventListener("click", function (ev) {
        if (ev.shiftKey || ev.metaKey || ev.ctrlKey) {
          ev.preventDefault();
          clickFileSel(ev, f.name, true, id);
          return;
        }
        browseFiles(P(id).root, joinFilePath(P(id).path, f.name), id);
      });
      li.appendChild(open);
      const renDir = document.createElement("button");
      renDir.type = "button";
      renDir.textContent = "Rename";
      renDir.addEventListener("click", function () { setFileFocus(id); renameInboxFile(f.name); });
      li.appendChild(renDir);
      const copyDir = document.createElement("button");
      copyDir.type = "button";
      copyDir.textContent = "Copy";
      copyDir.addEventListener("click", function () { setFileFocus(id); clipFile("copy", f.name); });
      li.appendChild(copyDir);
      const cutDir = document.createElement("button");
      cutDir.type = "button";
      cutDir.textContent = "Cut";
      cutDir.addEventListener("click", function () { setFileFocus(id); clipFile("move", f.name); });
      li.appendChild(cutDir);
      const getDir = document.createElement("a");
      getDir.href = url("/api/files/download?name=" + encodeURIComponent(f.name) + "&" + fileLocQuery(id));
      getDir.textContent = "Get";
      getDir.download = f.name + ".zip";
      li.appendChild(getDir);
      const delDir = document.createElement("button");
      delDir.type = "button";
      delDir.textContent = "Delete";
      delDir.addEventListener("click", function () { setFileFocus(id); deleteInboxFile(f.name, true); });
      li.appendChild(delDir);
      ul.appendChild(li);
      return;
    }
    const a = document.createElement("a");
    a.href = url("/api/files/download?name=" + encodeURIComponent(f.name) + "&" + fileLocQuery(id));
    a.textContent = f.name + (f.size != null ? " (" + f.size + " B)" : "");
    a.download = f.name;
    a.draggable = false;
    a.addEventListener("click", function (ev) {
      if (ev.shiftKey || ev.metaKey || ev.ctrlKey) {
        ev.preventDefault();
        clickFileSel(ev, f.name, false, id);
      }
    });
    li.appendChild(a);
    const ren = document.createElement("button");
    ren.type = "button";
    ren.textContent = "Rename";
    ren.addEventListener("click", function () { setFileFocus(id); renameInboxFile(f.name); });
    li.appendChild(ren);
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", function () { setFileFocus(id); clipFile("copy", f.name); });
    li.appendChild(copyBtn);
    const cutBtn = document.createElement("button");
    cutBtn.type = "button";
    cutBtn.textContent = "Cut";
    cutBtn.addEventListener("click", function () { setFileFocus(id); clipFile("move", f.name); });
    li.appendChild(cutBtn);
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "Delete";
    del.addEventListener("click", function () { setFileFocus(id); deleteInboxFile(f.name); });
    li.appendChild(del);
    ul.appendChild(li);
  });
}

function renameInboxFile(from, to) {
  const out = $("file-out");
  const src = String(from || "").trim();
  if (!src) return "";
  let dest = to;
  if (dest == null && typeof window.prompt === "function") dest = window.prompt("New name", src);
  dest = String(dest || "").trim();
  if (!dest || dest === src) return dest;
  if (sendFileJson({ type: "file", action: "rename", name: src, to: dest, root: P().root, path: P().path })) {
    if (out) out.textContent = "renaming " + src + "…";
    return dest;
  }
  if (typeof fetch !== "function") return dest;
  fetch(url("/api/files/rename"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: src, to: dest, root: P().root, path: P().path })
  }).then(function (r) { return r.json(); }).then(function (body) {
    if (!body) return;
    if (out) out.textContent = body.error ? ("error: " + body.error) : ("renamed " + dest);
    refreshFiles();
  }).catch(function (err) {
    if (out) out.textContent = "error: " + err.message;
  });
  return dest;
}

function clipNames(clip) {
  if (!clip) return [];
  if (clip.names && clip.names.length) return clip.names.slice();
  return clip.name ? [clip.name] : [];
}

function syncFilePaste() {
  const btn = $("file-paste");
  if (!btn) return;
  const names = clipNames(fileClip);
  if (names.length) {
    setHidden(btn, false);
    const label = names.length === 1 ? names[0] : (names.length + " items");
    btn.textContent = (fileClip.op === "move" ? "Move" : "Paste") + " " + label + " here";
  } else {
    setHidden(btn, true);
    btn.textContent = "Paste here";
  }
}

function clipFile(op, name) {
  const names = (Array.isArray(name) ? name : [name]).map(function (n) {
    return String(n || "").trim();
  }).filter(Boolean);
  if (!names.length || (op !== "copy" && op !== "move")) {
    fileClip = null;
    syncFilePaste();
    return null;
  }
  fileClip = { op: op, root: P().root, path: P().path, name: names[0], names: names };
  syncFilePaste();
  const out = $("file-out");
  const label = names.length === 1 ? names[0] : (names.length + " items");
  if (out) out.textContent = (op === "move" ? "cut " : "copied ") + label + " — browse to a folder and Paste here";
  return fileClip;
}

function transferFilesTo(fromRoot, fromPath, names, toRoot, toPath, moving) {
  names = filterDropNames(names, fromPath, toPath);
  if (!names.length) return false;
  if (sameFileLoc(fromRoot, fromPath, toRoot, toPath)) return false;
  const out = $("file-out");
  const msg = {
    type: "file",
    action: moving ? "move" : "copy",
    name: names[0],
    names: names,
    root: fromRoot || "inbox",
    path: fromPath || "",
    toRoot: toRoot || "inbox",
    toPath: toPath || ""
  };
  const label = names.length === 1 ? names[0] : (names.length + " items");
  if (sendFileJson(msg)) {
    if (out) out.textContent = (moving ? "moving " : "copying ") + label + "…";
    return true;
  }
  if (typeof fetch !== "function") return false;
  fetch(url(moving ? "/api/files/move" : "/api/files/copy"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(msg)
  }).then(function (r) { return r.json(); }).then(function (body) {
    if (!body) return;
    if (out) out.textContent = body.error ? ("error: " + body.error) : ((moving ? "moved " : "copied ") + (body.name || names[0]));
    refreshFiles();
  }).catch(function (err) {
    if (out) out.textContent = "error: " + err.message;
  });
  return true;
}

function pasteHere() {
  const names = clipNames(fileClip);
  if (!names.length) return;
  const clip = fileClip;
  transferFilesTo(clip.root, clip.path, names, P().root, P().path, clip.op === "move");
  if (clip.op === "move") fileClip = null;
  syncFilePaste();
}

function dropOnFileDest(ev, toRoot, toPath) {
  const dt = ev && ev.dataTransfer;
  if (!dt) return;
  const payload = parseFileDrag(dt);
  if (payload && payload.names && payload.names.length) {
    transferFilesTo(payload.root, payload.path, payload.names, toRoot, toPath, !fileCopyKey(ev));
    return;
  }
  if (dt.files && dt.files.length) {
    uploadDroppedFiles(dt.files, toRoot, toPath);
  }
}

function bindFileDropTarget(el, destFn) {
  if (!el || el.dataset.dropDestBound) return;
  el.dataset.dropDestBound = "1";
  el.addEventListener("dragover", function (ev) {
    if (!ev.dataTransfer) return;
    const types = ev.dataTransfer.types;
    let has = false;
    if (types) {
      for (let i = 0; i < types.length; i++) {
        if (types[i] === FILE_DRAG || types[i] === "Files") has = true;
      }
    }
    if (!has) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = fileCopyKey(ev) ? "copy" : "move";
    el.classList.add("drop-hover");
  });
  el.addEventListener("dragleave", function () { el.classList.remove("drop-hover"); });
  el.addEventListener("drop", function (ev) {
    el.classList.remove("drop-hover");
    const dest = typeof destFn === "function" ? destFn() : destFn;
    if (!dest) return;
    ev.preventDefault();
    ev.stopPropagation();
    dropOnFileDest(ev, dest.root, dest.path);
  });
}

function bindFileDrag(li, f, id) {
  if (!li || !f) return;
  li.draggable = true;
  li.addEventListener("dragstart", function (ev) {
    if (!ev.dataTransfer) return;
    const payload = fileDragPayload(f.name, id);
    try { ev.dataTransfer.setData(FILE_DRAG, JSON.stringify(payload)); } catch (e) { /* ignore */ }
    try { ev.dataTransfer.setData("text/plain", (payload.names || []).join("\n")); } catch (e2) { /* ignore */ }
    ev.dataTransfer.effectAllowed = "copyMove";
    li.classList.add("dragging");
  });
  li.addEventListener("dragend", function () { li.classList.remove("dragging"); });
  if (f.dir) {
    bindFileDropTarget(li, function () {
      return { root: P(id).root, path: joinFilePath(P(id).path, f.name) };
    });
  }
}

function bindFilePaste(el) {
  if (!el || el.dataset.pasteBound) return;
  el.dataset.pasteBound = "1";
  el.addEventListener("click", function () { pasteHere(); });
}

function mkdirInboxFolder(name) {
  const out = $("file-out");
  const n = String(name || "").trim();
  if (!n) return "";
  if (sendFileJson({ type: "file", action: "mkdir", name: n, root: P().root, path: P().path })) {
    if (out) out.textContent = "creating " + n + "…";
    return n;
  }
  if (typeof fetch !== "function") return n;
  fetch(url("/api/files/mkdir"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: n, root: P().root, path: P().path })
  }).then(function (r) { return r.json(); }).then(function (body) {
    if (!body) return;
    if (out) out.textContent = body.error ? ("error: " + body.error) : ("created " + n);
    refreshFiles();
  }).catch(function (err) {
    if (out) out.textContent = "error: " + err.message;
  });
  return n;
}

function bindFileMkdir(el) {
  if (!el || el.dataset.mkdirBound) return;
  el.dataset.mkdirBound = "1";
  el.addEventListener("click", function () {
    const name = typeof window.prompt === "function" ? window.prompt("Folder name") : "";
    mkdirInboxFolder(name);
  });
}

function deleteInboxFile(name, isDir) {
  const out = $("file-out");
  if (!name) return;
  if (isDir && typeof window.confirm === "function"
      && !window.confirm("Delete “" + name + "” and everything inside?")) {
    return;
  }
  if (sendFileJson({ type: "file", action: "delete", name: name, root: P().root, path: P().path })) {
    if (out) out.textContent = "deleting " + name + "…";
    return;
  }
  if (typeof fetch !== "function") return;
  fetch(url("/api/files?name=" + encodeURIComponent(name) + "&" + fileLocQuery()), { method: "DELETE" })
    .then(function (r) { return r.json(); })
    .then(function (body) {
      if (!body) return;
      if (out) out.textContent = body.error ? ("error: " + body.error) : ("deleted " + name);
      refreshFiles();
    })
    .catch(function (err) {
      if (out) out.textContent = "error: " + err.message;
    });
}

function deleteInboxFiles(names, hasDir) {
  const list = (names || []).map(function (n) { return String(n || "").trim(); }).filter(Boolean);
  if (!list.length) return;
  if (list.length === 1) {
    deleteInboxFile(list[0], hasDir);
    return;
  }
  const out = $("file-out");
  if (typeof window.confirm === "function"
      && !window.confirm("Delete " + list.length + " items" + (hasDir ? " and everything inside folders" : "") + "?")) {
    return;
  }
  if (sendFileJson({ type: "file", action: "delete", name: list[0], names: list, root: P().root, path: P().path })) {
    if (out) out.textContent = "deleting " + list.length + " items…";
    return;
  }
  if (typeof fetch !== "function") return;
  fetch(url("/api/files?" + fileNamesQuery(list)), { method: "DELETE" })
    .then(function (r) { return r.json(); })
    .then(function (body) {
      if (!body) return;
      if (out) out.textContent = body.error ? ("error: " + body.error) : ("deleted " + list.length + " items");
      refreshFiles();
    })
    .catch(function (err) {
      if (out) out.textContent = "error: " + err.message;
    });
}

function bindFileSel() {
  const all = $("file-sel-all");
  if (all && !all.dataset.selBound) {
    all.dataset.selBound = "1";
    all.addEventListener("click", function () { selectAllFiles(); });
  }
  const copy = $("file-sel-copy");
  if (copy && !copy.dataset.selBound) {
    copy.dataset.selBound = "1";
    copy.addEventListener("click", function () { clipFile("copy", selectedFileNames()); });
  }
  const cut = $("file-sel-cut");
  if (cut && !cut.dataset.selBound) {
    cut.dataset.selBound = "1";
    cut.addEventListener("click", function () { clipFile("move", selectedFileNames()); });
  }
  const del = $("file-sel-delete");
  if (del && !del.dataset.selBound) {
    del.dataset.selBound = "1";
    del.addEventListener("click", function () { deleteInboxFiles(selectedFileNames(), selectedHasDir()); });
  }
  syncFileSel();
}

function renderRecordingsList(files, recording, name) {
  const ul = $("recordings-list");
  const out = $("recordings-out");
  if (out) out.textContent = recording ? ("recording " + (name || "…")) : "";
  if (!ul) return;
  ul.innerHTML = "";
  (files || []).forEach(function (f) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = url("/api/recordings/download?name=" + encodeURIComponent(f.name));
    a.textContent = f.name + (f.size != null ? " (" + f.size + " B)" : "");
    a.download = f.name;
    li.appendChild(a);
    ul.appendChild(li);
  });
}

function refreshRecordings() {
  if (!featureFlags().record) return;
  if (typeof fetch !== "function") return;
  fetch(url("/api/recordings")).then(function (r) { return r.json(); }).then(function (body) {
    if (!body) return;
    renderRecordingsList(body.files, body.recording, body.name);
  }).catch(function () {});
}

function applyFileList(files, root, path) {
  root = root || "inbox";
  path = path == null ? "" : String(path);
  const ids = [];
  if (filePanes.a.root === root && filePanes.a.path === path) ids.push("a");
  if (fileSplitOn && filePanes.b.root === root && filePanes.b.path === path) ids.push("b");
  if (!ids.length) ids.push(fileFocus);
  ids.forEach(function (id) { renderFileList(files, root, path, id); });
}

function fetchFileList(id) {
  if (typeof fetch !== "function") return;
  fetch(url("/api/files?" + fileLocQuery(id))).then(function (r) { return r.json(); }).then(function (body) {
    if (body && body.files) renderFileList(body.files, body.root, body.path, id);
  }).catch(function () {});
}

function refreshFiles() {
  if (!featureFlags().ctl) return;
  sendFileJson({ type: "file", action: "list", root: P("a").root, path: P("a").path });
  if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: P("b").root, path: P("b").path });
  fetchFileList("a");
  if (fileSplitOn) fetchFileList("b");
}

function uploadFile(file, root, path) {
  const out = $("file-out");
  if (!file) return;
  root = root == null ? P().root : root;
  path = path == null ? P().path : path;
  if (file.size > FILE_MAX) {
    if (out) out.textContent = "file too large (2 GB max)";
    return;
  }
  if (ws && ws.readyState === 1) {
    if (out) out.textContent = "sending " + file.name + "…";
    const id = "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    pendingUploads[id] = { name: file.name, file: file };
    sendFileJson({ type: "file", action: "begin", id: id, name: file.name, size: file.size, root: root, path: path });
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    if (out) out.textContent = "file too large for HTTP; wait for the live session";
    return;
  }
  if (typeof fetch !== "function") return;
  file.arrayBuffer().then(function (buf) {
    const u8 = new Uint8Array(buf);
    return fetch(url("/api/files"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: file.name, data: bytesToB64(u8), root: root, path: path }),
    });
  }).then(function (r) { return r && r.json(); }).then(function (body) {
    if (!body) return;
    if (out) out.textContent = body.error ? ("error: " + body.error) : ("saved " + (body.name || file.name));
    refreshFiles();
  }).catch(function (err) {
    if (out) out.textContent = "error: " + err.message;
  });
}

function uploadDroppedFiles(fileList, root, path) {
  if (!featureFlags().ctl) return;
  Array.prototype.forEach.call(fileList || [], function (file) {
    uploadFile(file, root, path);
  });
}

function clipboardHasNonImageFiles(files) {
  if (!files || !files.length) return false;
  for (let i = 0; i < files.length; i++) {
    const t = files[i].type || "";
    if (t.indexOf("image/") !== 0) return true;
  }
  return false;
}

function bindControl(el) {
  if (!el || el.dataset.ctlBound) return;
  el.dataset.ctlBound = "1";
  el.addEventListener("contextmenu", function (ev) {
    ev.preventDefault();
    sendControl("click", pointerPayload(el, ev));
  });
  el.addEventListener("mousedown", function (ev) {
    ev.preventDefault();
    try { if (el.setPointerCapture && ev.pointerId != null) el.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    sendControl("down", pointerPayload(el, ev));
  });
  el.addEventListener("mouseup", function (ev) {
    sendControl("up", pointerPayload(el, ev));
  });
  el.addEventListener("mousemove", function (ev) {
    if (!ev.buttons) return;
    sendControl("move", pointerPayload(el, ev));
  });
  el.addEventListener("wheel", function (ev) {
    ev.preventDefault();
    const p = normEvent(el, ev);
    sendControl("scroll", { x: p.x, y: p.y, dy: ev.deltaY, dx: ev.deltaX, modifiers: eventMods(ev) });
  }, { passive: false });
}

function isIOS() {
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  return /iPad|iPhone|iPod/.test(ua);
}

function showStreamError(msg) {
  const el = $("stream-error");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
}

function hideVideoLike() {
  const img = $("stream-img");
  const video = $("stream-video");
  const canvas = $("stream-canvas");
  if (video) { video.pause(); video.removeAttribute("src"); video.classList.add("hidden"); }
  if (img) img.classList.add("hidden");
  if (canvas) canvas.classList.add("hidden");
}

function initKey(chunk) {
  let h = chunk.length;
  for (let i = 0; i < chunk.length; i += 97) h = (h * 31 + chunk[i]) >>> 0;
  return h + ":" + chunk.length;
}

function sendAck() {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify({ type: "ack", frags: ackFrags, bytes: ackBytes })); } catch (e) { /* ignore */ }
  }
}

function enqueue(kind, chunk) {
  if (kind === TYPE_INIT) {
    const key = initKey(chunk);
    if (haveInit && key === lastInitKey) return; // duplicate init: no-op
    lastInitKey = key;
    haveInit = false;
    pending = [{ kind: kind, chunk: chunk }];
    pendingBytes = chunk.length;
    return;
  }
  if (!haveInit && !pending.length) return; // fragment before init is undecodable
  pending.push({ kind: kind, chunk: chunk });
  pendingBytes += chunk.length;
  if (pending.length > PENDING_MAX || pendingBytes > PENDING_MAX_BYTES) {
    // Appends stalled. Dropping a middle fragment corrupts decode;
    // reconnecting resyncs with init plus the cached GOP at live edge.
    pending = [];
    pendingBytes = 0;
    haveInit = false;
    lastInitKey = "";
    liveSeeked = false;
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } }
  }
}

function teardownMse() {
  playerGen += 1; // stale socket handlers check this and stand down
  if (mseReconnectTimer) { clearTimeout(mseReconnectTimer); mseReconnectTimer = null; }
  if (jpegReconnectTimer) { clearTimeout(jpegReconnectTimer); jpegReconnectTimer = null; }
  if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
  if (ws) {
    try { ws.onclose = null; ws.onmessage = null; } catch (e) { /* ignore */ }
    try { ws.close(); } catch (e) { /* ignore */ }
    ws = null;
  }
  if (sb) { try { sb.removeEventListener("updateend", pump); } catch (e) { /* ignore */ } }
  const video = $("stream-video");
  if (video) {
    video.removeEventListener("timeupdate", pruneBuffer);
    video.removeEventListener("error", onVideoError);
    try { video.pause(); } catch (e) { /* ignore */ }
    if (video.src && video.src.indexOf("blob:") === 0) {
      const old = video.src;
      video.removeAttribute("src");
      try { URL.revokeObjectURL(old); } catch (e) { /* ignore */ }
    }
    if (video.srcObject) video.srcObject = null;
    try { video.playbackRate = 1; } catch (e) { /* ignore */ }
  }
  sb = null; ms = null; pending = []; pendingBytes = 0; liveSeeked = false;
  haveInit = false; lastInitKey = ""; quotaRetried = false;
}

function bufferedEnd() {
  if (!sb || !sb.buffered.length) return 0;
  return sb.buffered.end(sb.buffered.length - 1);
}

function evictBehind(keepS) {
  const video = $("stream-video");
  if (!sb || sb.updating || !video || !sb.buffered.length) return false;
  const start = sb.buffered.start(0);
  const cut = video.currentTime - keepS;
  if (cut > start + 2) {
    try { sb.remove(start, cut); return true; } catch (e) { /* ignore */ }
  }
  return false;
}

function safeAppend(item) {
  try {
    sb.appendBuffer(item.chunk);
    if (item.kind === TYPE_INIT) haveInit = true;
    quotaRetried = false;
  } catch (e) {
    if (e && e.name === "QuotaExceededError" && !quotaRetried) {
      quotaRetried = true;
      pending.unshift(item);
      pendingBytes += item.chunk.length;
      if (!evictBehind(1)) rebuildMse();
      return;
    }
    rebuildMse();
  }
}

function handleNewStream() {
  try {
    if (sb.buffered.length) sb.remove(0, bufferedEnd());
  } catch (e) { /* ignore */ }
  liveSeeked = false;
  const video = $("stream-video");
  if (video) {
    video.currentTime = 0;
    try { video.playbackRate = 1; } catch (e) { /* ignore */ }
  }
}

function maybeLiveSeek() {
  const video = $("stream-video");
  if (!sb || !sb.buffered.length || !video) return;
  const start = sb.buffered.start(0);
  const end = bufferedEnd();
  if (end - start < 0.05) return;
  // Capture PTS can be hours in; playing at t=0 is a black screen.
  if (!liveSeeked || video.currentTime < start - 0.25) {
    liveSeeked = true;
    video.currentTime = Math.max(start, end - LIVE_EDGE_S);
    seekDeadline = (typeof performance !== "undefined" ? performance.now() : 0) + 1500;
    video.play().catch(function () {});
  }
}

function catchUp() {
  const video = $("stream-video");
  if (!sb || !sb.buffered.length || !video || !liveSeeked) return;
  const lead = bufferedEnd() - video.currentTime;
  if (lead > 1.6) video.playbackRate = 1.15;
  else if (lead > CATCHUP_LEAD_S) video.playbackRate = CATCHUP_RATE;
  else if (lead < 0.35) video.playbackRate = 0.97;
  else video.playbackRate = 1.0;
}

function watchPlayback() {
  const video = $("stream-video");
  if (!video) return;
  const now = typeof performance !== "undefined" ? performance.now() : 0;
  if (typeof document !== "undefined" && document.hidden) return;
  if (video.paused && liveSeeked) video.play().catch(function () {});
  if (lastFragAt && Date.now() - lastFragAt > 4000 && ws && ws.readyState === 1) {
    lastFragAt = Date.now();
    try { ws.close(); } catch (e) { /* ignore */ } // silent stall: resync
    return;
  }
  if (!sb || !sb.buffered.length) return;
  const ct = video.currentTime;
  const end = bufferedEnd();
  if (video.seeking) {
    if (seekDeadline && now > seekDeadline) {
      // Seek to the live edge of the last range, never back to the start.
      video.currentTime = Math.max(sb.buffered.start(sb.buffered.length - 1), end - LIVE_EDGE_S);
      seekDeadline = now + 1500;
    }
    return;
  }
  const lead = end - ct;
  let inGap = true;
  for (let i = 0; i < sb.buffered.length; i++) {
    if (ct >= sb.buffered.start(i) - 0.05 && ct <= sb.buffered.end(i)) inGap = false;
  }
  if (liveSeeked && (lead > 3 || (inGap && lead > 0.3))) {
    video.currentTime = Math.max(sb.buffered.start(sb.buffered.length - 1), end - LIVE_EDGE_S);
    seekDeadline = now + 1500;
    lastCT = -1;
    return;
  }
  if (ct === lastCT) {
    if (now - lastCTAt > 1500 && lead > 0.8) {
      video.currentTime = Math.max(sb.buffered.start(sb.buffered.length - 1), end - LIVE_EDGE_S);
      seekDeadline = now + 1500;
      lastCTAt = now;
    }
  } else {
    lastCT = ct;
    lastCTAt = now;
  }
  catchUp();
  evictBehind(5);
}

function pruneBuffer() {
  evictBehind(5);
}

function pump() {
  if (!sb || sb.updating) return;
  maybeLiveSeek();
  if (evictBehind(5)) return; // updateend re-enters pump
  if (!pending.length) return;
  const item = pending[0];
  if (item.kind === TYPE_INIT && sb.buffered.length) {
    handleNewStream();
    return; // updateend re-enters; init appends on a clean buffer
  }
  pending.shift();
  pendingBytes -= item.chunk.length;
  safeAppend(item);
}

function onVideoError() {
  if (ms && $("stream-video") && $("stream-video").error) rebuildMse();
}

let rebuilds = 0;
function rebuildMse() {
  rebuilds += 1;
  showStreamError("stream error, reconnecting");
  if (rebuilds > 3) {
    const delay = Math.min(15000, 500 * Math.pow(2, rebuilds - 3));
    teardownMse();
    mseReconnectTimer = setTimeout(function () {
      mseReconnectTimer = null;
      startMse();
    }, delay / 2 + Math.random() * (delay / 2));
    return;
  }
  startMse();
}

function scheduleMseReconnect() {
  if (mseReconnectTimer) return;
  const base = Math.min(500 * Math.pow(2, Math.min(wsFails, 5)), 15000);
  const delay = base / 2 + Math.random() * (base / 2);
  mseReconnectTimer = setTimeout(function () {
    mseReconnectTimer = null;
    startMse();
  }, delay);
}

function startChunkPump(id, name, file, off) {
  const out = $("file-out");
  const total = file.size;
  function pump() {
    if (off >= total) {
      sendFileJson({ type: "file", action: "end", id: id });
      if (out) out.textContent = "sending " + name + " 100%";
      return;
    }
    function next(n) {
      if (off >= total) {
        sendFileJson({ type: "file", action: "end", id: id });
        if (out) out.textContent = "sending " + name + " 100%";
        return;
      }
      if (n >= 8) {
        setTimeout(pump, 0);
        return;
      }
      const end = Math.min(off + FILE_CHUNK, total);
      file.slice(off, end).arrayBuffer().then(function (buf) {
        sendFileJson({ type: "file", action: "chunk", id: id, data: bytesToB64(new Uint8Array(buf)) });
        off = end;
        if (out) {
          out.textContent = "sending " + name + " " + Math.min(100, Math.round((off * 100) / total)) + "%";
        }
        next(n + 1);
      }).catch(function () {
        if (out) out.textContent = "error: failed to read " + name;
      });
    }
    next(0);
  }
  pump();
}

function handleFileMsg(msg) {
  const out = $("file-out");
  if (msg.action === "accept" && msg.id && pendingUploads[msg.id]) {
    const job = pendingUploads[msg.id];
    delete pendingUploads[msg.id];
    startChunkPump(msg.id, job.name, job.file, msg.offset || 0);
    return;
  }
  if (msg.action === "list" && msg.files) {
    applyFileList(msg.files, msg.root, msg.path);
    return;
  }
  if (msg.action === "ok") {
    if (out) out.textContent = "saved " + (msg.name || "");
    refreshFiles();
    return;
  }
  if (msg.action === "deleted") {
    if (out) out.textContent = "deleted " + (msg.name || "");
    refreshFiles();
    return;
  }
  if (msg.action === "mkdir") {
    if (out) out.textContent = "created " + (msg.name || "");
    refreshFiles();
    return;
  }
  if (msg.action === "renamed") {
    if (out) out.textContent = "renamed " + (msg.name || "");
    refreshFiles();
    return;
  }
  if (msg.action === "copied" || msg.action === "moved") {
    if (out) out.textContent = (msg.action === "moved" ? "moved " : "copied ") + (msg.name || "");
    refreshFiles();
    return;
  }
  if (msg.action === "error" && out) out.textContent = "error: " + (msg.error || "file");
}

function onWsMessage(ev) {
  if (typeof ev.data === "string") {
    try {
      const msg = JSON.parse(ev.data);
      if (msg && msg.type === "clipboard") handleClipboardMsg(msg);
      if (msg && msg.type === "thumbs") applyDisplayThumbs(msg.items);
      if (msg && (msg.type === "chat" || msg.type === "chat-history")) handleChatMsg(msg);
      if (msg && msg.type === "file") {
        handleFileMsg(msg);
      }
    } catch (e) { /* ignore */ }
    return;
  }
  const buf = new Uint8Array(ev.data);
  if (!buf.length) return;
  const type = buf[0];
  const payload = buf.subarray(1); // view, not a copy
  if (type === TYPE_SNAP) return;
  if (type === TYPE_JPEG) {
    drawJpeg(payload);
    return;
  }
  if (type === TYPE_INIT || type === TYPE_FRAG) {
    if (type === TYPE_FRAG) {
      ackFrags += 1;
      ackBytes += payload.length + 1;
      lastFragAt = Date.now();
      wsFails = 0;
      rebuilds = 0;
      if (ackFrags % 5 === 0) sendAck();
    }
    enqueue(type, payload);
    pump();
  }
}

function workerHttp(path) {
  const w = cfg && cfg.cloudflare && cfg.cloudflare.watch_url;
  if (!w) return null;
  try {
    const u = new URL(w);
    u.protocol = u.protocol === "wss:" ? "https:" : "http:";
    u.pathname = path;
    return u.toString();
  } catch (e) {
    return null;
  }
}

function renderEdgeAnalysis(body) {
  const note = $("llm-note");
  const st = (body && body.llm) || {};
  if (note) {
    if (!st.configured) {
      note.textContent = "Worker ready. Attach DeepSeek later: npx wrangler secret put DEEPSEEK_API_KEY";
    } else if (!st.has_snapshot) {
      note.textContent = "Waiting for a screenshot from this origin (~8s)…";
    } else {
      note.textContent = "DeepSeek " + (st.model || "") + (st.analyzing ? " — analyzing" : " — ready");
    }
  }
  const last = body && body.last;
  const sum = $("latest-summary");
  if (sum && last) {
    sum.textContent = last.error ? ("error: " + last.error) : (last.summary || "No analysis yet.");
  }
  const qs = $("questions");
  if (qs) {
    qs.innerHTML = "";
    ((last && last.questions) || []).forEach(function (q) {
      const d = document.createElement("div");
      d.className = "qa";
      const qe = document.createElement("div");
      qe.className = "q";
      qe.textContent = q.question || "";
      const ae = document.createElement("div");
      ae.className = "a";
      ae.textContent = (q.answer || "") + (q.confidence != null ? " (" + q.confidence + "%)" : "");
      d.append(qe, ae);
      qs.appendChild(d);
    });
  }
  const hist = $("history");
  if (hist) {
    hist.innerHTML = "";
    ((body && body.history) || []).slice(0, 12).forEach(function (a) {
      const li = document.createElement("li");
      li.textContent = fmtTs(a.ts) + " — " + (a.summary || a.error || "");
      hist.appendChild(li);
    });
  }
}

async function refreshEdgeAnalysis() {
  const href = workerHttp("/api/analysis");
  if (!href) return;
  try {
    const res = await fetch(href);
    const body = await res.json();
    renderEdgeAnalysis(body);
  } catch (e) { /* ignore */ }
}

function connectWsForMse() {
  if (typeof WebSocket === "undefined") {
    showStreamError("WebSocket unsupported");
    return;
  }
  const gen = playerGen;
  let sock;
  try {
    sock = new WebSocket(wsUrl());
  } catch (e) {
    wsFails += 1;
    scheduleMseReconnect();
    return;
  }
  ws = sock;
  sock.binaryType = "arraybuffer";
  sock.onopen = function () { if (gen === playerGen) lastFragAt = Date.now(); };
  sock.onmessage = function (ev) { if (gen === playerGen && ws === sock) onWsMessage(ev); };
  sock.onerror = function () { if (gen === playerGen) wsFails += 1; };
  sock.onclose = function () {
    if (gen !== playerGen || ws !== sock) return; // stale socket stands down
    ws = null;
    wsFails += 1;
    scheduleMseReconnect();
  };
}

function mediaSourceCtor() {
  return window.ManagedMediaSource || window.MediaSource || window.WebKitMediaSource || null;
}

function onSourceOpen() {
  const MS = mediaSourceCtor();
  const hevc = mode === "hevc";
  const audio = featureFlags().audio && !featureFlags().mjpeg;
  const candidates = hevc
    ? (audio
        ? ['video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"', 'video/mp4; codecs="hev1.1.6.L153.B0,mp4a.40.2"', 'video/mp4; codecs="hvc1.1.6.L93.B0,mp4a.40.2"', "video/mp4"]
        : ['video/mp4; codecs="hvc1.1.6.L153.B0"', 'video/mp4; codecs="hev1.1.6.L153.B0"', 'video/mp4; codecs="hvc1.1.6.L93.B0"', "video/mp4"])
    : (audio
        ? [
            'video/mp4; codecs="avc1.640033,mp4a.40.2"',
            'video/mp4; codecs="avc1.640028,mp4a.40.2"',
            'video/mp4; codecs="avc1.64001F,mp4a.40.2"',
            "video/mp4",
          ]
        : [
            'video/mp4; codecs="avc1.640033"',
            'video/mp4; codecs="avc1.640028"',
            'video/mp4; codecs="avc1.64001F"',
            'video/mp4; codecs="avc1.4D401F"',
            'video/mp4; codecs="avc1.42E01E"',
            "video/mp4",
          ]);
  const type = candidates.find(function (t) {
    try { return !!(MS && MS.isTypeSupported && MS.isTypeSupported(t)); } catch (e) { return false; }
  });
  if (!type) {
    showStreamError((hevc ? "HEVC" : "MP4") + " not supported — switch encoder");
    return;
  }
  try {
    sb = ms.addSourceBuffer(type);
    try { sb.mode = "sequence"; } catch (e) { /* ignore */ }
  } catch (e) {
    showStreamError("SourceBuffer error: " + e.message);
    return;
  }
  try { ms.duration = Infinity; } catch (e) { /* ignore */ }
  sb.addEventListener("updateend", pump);
  sb.addEventListener("error", function () { rebuildMse(); });
  const video = $("stream-video");
  if (video) {
    video.addEventListener("timeupdate", pruneBuffer);
    video.play().catch(function () {});
  }
  connectWsForMse();
}

function startMse() {
  const MS = mediaSourceCtor();
  if (!MS) {
    showStreamError("This browser needs Safari 17.1+ (or Chrome on Android) for live H.264. Or set encoder to MJPEG.");
    return;
  }
  teardownMse();
  const video = $("stream-video");
  if (!video) return;
  video.classList.remove("hidden");
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "true");
  video.playsInline = true;
  video.muted = true;
  video.disableRemotePlayback = true;
  ms = new MS();
  if (window.ManagedMediaSource && ms instanceof window.ManagedMediaSource) {
    video.srcObject = ms;
  } else {
    video.src = URL.createObjectURL(ms);
  }
  ms.addEventListener("sourceopen", onSourceOpen);
  video.addEventListener("error", onVideoError);
  const gen = playerGen;
  watchdogTimer = setInterval(function () {
    if (gen === playerGen) watchPlayback();
  }, 250);
}

function drawJpeg(jpeg) {
  const canvas = $("stream-canvas");
  if (!canvas) return;
  canvas.classList.remove("hidden");
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof createImageBitmap === "undefined") return;
  if (drawJpeg._busy) return; // latest frame wins
  drawJpeg._busy = true;
  createImageBitmap(new Blob([jpeg], { type: "image/jpeg" })).then(function (bmp) {
    drawJpeg._busy = false;
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
      canvas.width = bmp.width;
      canvas.height = bmp.height;
    }
    ctx.drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();
  }).catch(function () { drawJpeg._busy = false; });
}

function startJpegWs() {
  hideVideoLike();
  const canvas = $("stream-canvas");
  if (canvas) canvas.classList.remove("hidden");
  const gen = playerGen;
  if (ws) {
    try { ws.onclose = null; ws.onmessage = null; } catch (e) { /* ignore */ }
    try { ws.close(); } catch (e) { /* ignore */ }
  }
  const sock = new WebSocket(wsUrl());
  ws = sock;
  sock.binaryType = "arraybuffer";
  sock.onmessage = function (ev) { if (gen === playerGen && ws === sock) onWsMessage(ev); };
  sock.onclose = function () {
    if (gen !== playerGen || ws !== sock) return;
    ws = null;
    jpegReconnectTimer = setTimeout(function () {
      jpegReconnectTimer = null;
      if (gen === playerGen) startJpegWs();
    }, 1000);
  };
}

function showMjpeg() {
  playerMode = "mjpeg";
  teardownMse();
  hideVideoLike();
  if (typeof WebSocket !== "undefined") startJpegWs();
}

function showH264() {
  playerMode = "h264";
  hideVideoLike();
  startMse();
}

function layoutDisplayMap(devices, boxW, boxH) {
  const list = devices || [];
  if (!list.length) return [];
  const hasGeo = list.some(function (d) { return (d.width || 0) > 0 && (d.height || 0) > 0; });
  if (!hasGeo) {
    return list.map(function (d, i) {
      const w = Math.max(8, boxW / list.length - 4);
      return { id: d.id, left: i * (w + 4), top: 2, width: w, height: boxH - 4, label: String(i + 1) };
    });
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  list.forEach(function (d) {
    const x = d.x || 0, y = d.y || 0, w = d.width || 1, h = d.height || 1;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);
  });
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const scale = Math.min((boxW - 4) / spanX, (boxH - 4) / spanY);
  return list.map(function (d, i) {
    const x = d.x || 0, y = d.y || 0, w = d.width || 1, h = d.height || 1;
    return {
      id: d.id,
      left: 2 + (x - minX) * scale,
      top: 2 + (y - minY) * scale,
      width: Math.max(8, w * scale),
      height: Math.max(8, h * scale),
      label: String(i + 1),
    };
  });
}

function liveStreamSource() {
  const video = $("stream-video");
  if (video && !video.classList.contains("hidden") && video.videoWidth) return video;
  const canvas = $("stream-canvas");
  if (canvas && !canvas.classList.contains("hidden") && canvas.width) return canvas;
  return null;
}

function b64ToBytes(b64) {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (e) {
    return null;
  }
}

function applyDisplayThumbs(items) {
  const map = $("display-map");
  if (!map || map.classList.contains("hidden")) return;
  (items || []).forEach(function (it) {
    if (!it || !it.id || !it.data) return;
    const tiles = map.querySelectorAll(".mon");
    for (let i = 0; i < tiles.length; i++) {
      const b = tiles[i];
      if (b.dataset.id !== it.id || b.classList.contains("on")) continue;
      const c = b.querySelector("canvas.mon-thumb");
      if (!c) continue;
      const u8 = b64ToBytes(it.data);
      if (!u8 || typeof createImageBitmap === "undefined") continue;
      const seq = (Number(c.dataset.thumbSeq) || 0) + 1;
      c.dataset.thumbSeq = String(seq);
      createImageBitmap(new Blob([u8], { type: "image/jpeg" })).then(function (bmp) {
        if (c.dataset.thumbSeq !== String(seq) || b.classList.contains("on")) {
          if (bmp.close) bmp.close();
          return;
        }
        c.width = bmp.width;
        c.height = bmp.height;
        const ctx = c.getContext("2d");
        if (ctx) ctx.drawImage(bmp, 0, 0);
        if (bmp.close) bmp.close();
      }).catch(function () {});
    }
  });
}

function paintMapThumbs() {
  const map = $("display-map");
  if (!map || map.classList.contains("hidden")) return;
  const dest = map.querySelector(".mon.on canvas.mon-thumb");
  if (!dest) return;
  const src = liveStreamSource();
  if (!src) return;
  const w = src.videoWidth || src.width;
  const h = src.videoHeight || src.height;
  if (!w || !h) return;
  if (dest.width !== w || dest.height !== h) {
    dest.width = w;
    dest.height = h;
  }
  const ctx = dest.getContext("2d");
  if (!ctx) return;
  try { ctx.drawImage(src, 0, 0, w, h); } catch (e) { /* frame not ready */ }
}

function renderDisplayMap(el, devices, current, onPick) {
  if (!el) return;
  const list = devices || [];
  if (list.length < 2) {
    setHidden(el, true);
    el.innerHTML = "";
    delete el.dataset.idsKey;
    return;
  }
  setHidden(el, false);
  const idsKey = list.map(function (d) { return d.id; }).join("|");
  if (el.dataset.idsKey === idsKey && el.querySelector(".mon-thumb")) {
    el.querySelectorAll(".mon").forEach(function (b) {
      b.classList.toggle("on", b.dataset.id === current);
    });
    return;
  }
  const prev = {};
  el.querySelectorAll(".mon").forEach(function (b) {
    const c = b.querySelector("canvas.mon-thumb");
    if (c && b.dataset.id) prev[b.dataset.id] = c;
  });
  el.innerHTML = "";
  el.dataset.idsKey = idsKey;
  const boxW = el.clientWidth || 220;
  const boxH = el.clientHeight || 100;
  layoutDisplayMap(list, boxW, boxH).forEach(function (m) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mon" + (m.id === current ? " on" : "");
    b.dataset.id = m.id;
    b.style.left = m.left + "px";
    b.style.top = m.top + "px";
    b.style.width = m.width + "px";
    b.style.height = m.height + "px";
    b.title = m.id;
    const c = document.createElement("canvas");
    c.className = "mon-thumb";
    const old = prev[m.id];
    if (old && old.width) {
      c.width = old.width;
      c.height = old.height;
      try { c.getContext("2d").drawImage(old, 0, 0); } catch (e) { /* ignore */ }
    }
    b.appendChild(c);
    const lab = document.createElement("span");
    lab.className = "mon-label";
    lab.textContent = m.label;
    b.appendChild(lab);
    b.addEventListener("click", function () { if (onPick) onPick(m.id); });
    el.appendChild(b);
  });
}

function fillAudioSelect(sel, devices, current) {
  if (!sel) return;
  const list = devices || [];
  sel.innerHTML = "";
  if (!list.length) {
    const opt = document.createElement("option");
    opt.value = "0";
    opt.textContent = "default mic (0)";
    sel.appendChild(opt);
  }
  list.forEach(function (d) {
    const opt = document.createElement("option");
    opt.value = d.id;
    opt.textContent = (d.name || d.id) + " [" + d.id + "]";
    sel.appendChild(opt);
  });
  if (current) sel.value = current;
}

function fillDisplaySelect(sel, devices, current) {
  if (!sel) return;
  const list = devices || [];
  sel.innerHTML = "";
  if (!list.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "auto-detect";
    sel.appendChild(opt);
  }
  list.forEach(function (d) {
    const opt = document.createElement("option");
    opt.value = d.id;
    opt.textContent = d.name || d.id;
    sel.appendChild(opt);
  });
  if (current) sel.value = current;
  setHidden(sel, list.length === 0 && sel.id === "display-pill");
}

function loadDisplays() {
  const current = (cfg && cfg.capture && cfg.capture.input) || ($("cfg-input") && $("cfg-input").value) || "";
  const apply = function (body) {
    const devices = Array.isArray(body) ? body : (body && body.displays) || [];
    const audioDevs = (!Array.isArray(body) && body && body.audio) || [];
    fillAudioSelect($("cfg-audio-device"), audioDevs, (cfg && cfg.capture && cfg.capture.audio_input) || "0");
    fillDisplaySelect($("cfg-display"), devices, current);
    fillDisplaySelect($("display-pill"), devices, current);
    renderDisplayMap($("display-map"), devices, current, function (id) {
      const input = $("cfg-input");
      if (input) input.value = id;
      const pill = $("display-pill");
      if (pill) pill.value = id;
      if (typeof fetch !== "function") return;
      api("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capture: { input: id } }),
      }).catch(function () {});
    });
    const input = $("cfg-input");
    if (input && $("cfg-display") && $("cfg-display").value) input.value = $("cfg-display").value;
  };
  if (typeof fetch !== "function") return;
  fetch(url("/api/capture-devices")).then(function (r) { return r.json(); }).then(apply).catch(function () {
    fetch(url("/api/status")).then(function (r) { return r.json(); }).then(function (s) {
      apply((s && s.capture && s.capture.displays) || []);
    }).catch(function () {});
  });
}

function fillConfigForm(c) {
  if (!c) return;
  function set(id, val) { const el = $(id); if (el) el.value = val; }
  set("cfg-host", c.host);
  set("cfg-port", c.port);
  set("cfg-token", c.token);
  set("cfg-input", c.capture && c.capture.input || "");
  loadDisplays();
  set("cfg-fps", c.capture && c.capture.fps);
  set("cfg-scale", String(c.capture && c.capture.scale));
  set("cfg-jpeg", c.capture && c.capture.jpeg_quality);
  const jv = $("jpeg-val");
  if (jv) jv.textContent = c.capture && c.capture.jpeg_quality;
  set("cfg-mode", c.encoder && c.encoder.mode);
  syncEncoderUi();
  set("cfg-bitrate", c.encoder && c.encoder.bitrate_kbps);
  set("cfg-gop", c.encoder && c.encoder.gop_frames || 15);
  set("cfg-max-w", c.encoder && c.encoder.max_width || 3840);
  set("cfg-max-h", c.encoder && c.encoder.max_height || 4320);
  set("cfg-publish", c.cloudflare && c.cloudflare.publish_url || "");
  set("cfg-watch", c.cloudflare && c.cloudflare.watch_url || "");
  const unat = $("cfg-unattended");
  if (unat) unat.checked = !!(c.access && c.access.unattended);
  const unatPw = $("cfg-unattended-password");
  if (unatPw) {
    unatPw.value = "";
    unatPw.placeholder = (c.access && c.access.password_set) ? "saved — leave blank to keep" : "8–128 characters";
  }
  const ctl = $("cfg-control-enabled");
  if (ctl) ctl.checked = !!(c.control && c.control.enabled);
  const blk = $("cfg-block-local");
  if (blk) blk.checked = !!(c.control && c.control.block_local);
  const blank = $("cfg-blank-screen");
  if (blank) blank.checked = !!(c.control && c.control.blank_screen);
  const lockEnd = $("cfg-lock-on-end");
  if (lockEnd) lockEnd.checked = !!(c.control && c.control.lock_on_end);
  const rec = $("cfg-record-sessions");
  if (rec) rec.checked = !!(c.control && c.control.record_sessions);
  const ai = $("cfg-ai-enabled");
  if (ai) ai.checked = !!(c.control && c.control.ai_enabled);
  const en = $("cfg-llm-enabled");
  if (en) en.checked = !!(c.llm && c.llm.enabled);
  const aud = $("cfg-audio");
  if (aud) aud.checked = !!(c.capture && c.capture.audio);
  const voiceEl = $("cfg-voice");
  if (voiceEl) voiceEl.checked = !!(c.control && c.control.voice);
  const keepAwake = $("cfg-keep-awake");
  if (keepAwake) keepAwake.checked = !!(c.control && c.control.keep_awake);
  const audDev = $("cfg-audio-device");
  if (audDev && c.capture && c.capture.audio_input) audDev.value = c.capture.audio_input;
  set("cfg-base-url", c.llm && c.llm.base_url || "");
  set("cfg-api-key", c.llm && c.llm.api_key || "");
  set("cfg-model", c.llm && c.llm.model || "");
  set("cfg-interval", c.llm && c.llm.interval_sec);
  set("cfg-prompt", c.llm && c.llm.prompt || "");
  syncFeatureUi();
}

function readConfigForm() {
  function val(id) { const el = $(id); return el ? el.value : ""; }
  const llmEn = $("cfg-llm-enabled");
  const ctlEn = $("cfg-control-enabled");
  const aiEn = $("cfg-ai-enabled");
  return {
    host: val("cfg-host"),
    port: parseInt(val("cfg-port"), 10) || 8080,
    token: val("cfg-token"),
    control: {
      enabled: !!(ctlEn && ctlEn.checked),
      ai_enabled: !!(aiEn && aiEn.checked),
      block_local: !!( $("cfg-block-local") && $("cfg-block-local").checked ),
      blank_screen: !!( $("cfg-blank-screen") && $("cfg-blank-screen").checked ),
      lock_on_end: !!( $("cfg-lock-on-end") && $("cfg-lock-on-end").checked ),
      record_sessions: !!( $("cfg-record-sessions") && $("cfg-record-sessions").checked ),
      voice: !!( $("cfg-voice") && $("cfg-voice").checked ),
      keep_awake: !!( $("cfg-keep-awake") && $("cfg-keep-awake").checked ),
    },
    capture: {
      driver: "ffmpeg",
      input: val("cfg-input"),
      fps: parseInt(val("cfg-fps"), 10) || 30,
      scale: parseFloat(val("cfg-scale")) || 1.0,
      jpeg_quality: parseInt(val("cfg-jpeg"), 10) || 95,
      audio: !!( $("cfg-audio") && $("cfg-audio").checked ),
      audio_input: val("cfg-audio-device") || "0",
    },
    encoder: {
      mode: val("cfg-mode") || "ffmpeg",
      bitrate_kbps: parseInt(val("cfg-bitrate"), 10) || 20000,
      gop_frames: parseInt(val("cfg-gop"), 10) || 15,
      max_width: parseInt(val("cfg-max-w"), 10) || 3840,
      max_height: parseInt(val("cfg-max-h"), 10) || 4320,
    },
    cloudflare: {
      publish_url: val("cfg-publish"),
      watch_url: val("cfg-watch"),
    },
    access: {
      unattended: !!( $("cfg-unattended") && $("cfg-unattended").checked ),
      password: val("cfg-unattended-password"),
    },
    llm: {
      enabled: !!(llmEn && llmEn.checked),
      base_url: val("cfg-base-url"),
      api_key: val("cfg-api-key"),
      model: val("cfg-model"),
      interval_sec: parseInt(val("cfg-interval"), 10) || 5,
      prompt: val("cfg-prompt"),
    },
  };
}

async function loadConfig() {
  try {
    const res = await fetch(url("/api/config"));
    if (res.status === 401) {
      if (hasViewerSession()) {
        hideLogin();
        showH264();
        return;
      }
      showLogin();
      return;
    }
    cfg = await res.json();
  } catch (e) {
    if (hasViewerSession()) showH264();
    return;
  }
  hideLogin();
  mode = (cfg.encoder && cfg.encoder.mode) || "ffmpeg";
  fillConfigForm(cfg);
  syncFeatureUi();
  // Restart the player only when the mode actually changed: an
  // unrelated settings save must not tear down a healthy stream.
  const want = mode === "mjpeg" ? "mjpeg" : "h264";
  if (want !== playerMode) {
    if (want === "mjpeg") showMjpeg();
    else showH264();
  }
}

function connectEvents() {
  if (typeof EventSource === "undefined") return;
  if (eventSource) eventSource.close();
  eventSource = new EventSource(url("/api/events"));
  eventSource.addEventListener("status", function (e) {
    try { renderStatus(JSON.parse(e.data)); } catch (err) { /* ignore */ }
  });
  eventSource.addEventListener("config-applied", function () { loadConfig(); });
  eventSource.onerror = function () {
    if (eventSource) eventSource.close();
    eventSource = null;
    setTimeout(connectEvents, 3000);
  };
}

function onReady() {
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        pending = [];
        pendingBytes = 0; // never accumulate a stale backlog
      } else if (playerMode === "h264") {
        showH264(); // fresh init plus GOP at the live edge
      }
    });
  }
  const bootToken = currentToken();
  if (bootToken && !getCookie("streamaid_token")) setCookie("streamaid_token", bootToken);
  const login = $("login-form");
  if (login) {
    login.addEventListener("submit", function (e) {
      e.preventDefault();
      const pin = ($("login-pin") && $("login-pin").value || "").trim();
      const t = ($("login-token") && $("login-token").value || "").replace(/^Bearer\s+/i, "").trim();
      showLoginError("");
      function afterHostUnlock() {
        hideLogin();
        loadConfig().then(function () {
          refreshPin();
          connectEvents();
        });
      }
      function tryToken() {
        if (!t) {
          showLoginError("Enter the PIN, unattended password, or host token");
          return;
        }
        fetch("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ token: t }),
        }).then(function (r) { return r.json().then(function (b) { return { status: r.status, b: b }; }); }).then(function (x) {
          if (x.status !== 200 || !x.b.ok) {
            showLoginError(x.b.error || "bad token");
            return;
          }
          setCookie("streamaid_token", t);
          afterHostUnlock();
        }).catch(function (err) {
          showLoginError(String(err && err.message || err));
        });
      }
      if (pin) {
        fetch("/api/otp/redeem", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ pin: pin }),
        }).then(function (r) { return r.json().then(function (b) { return { status: r.status, b: b }; }); }).then(function (x) {
          if (x.status !== 200 || !x.b.ok) {
            if (t) {
              tryToken();
              return;
            }
            showLoginError(x.b.error || (x.status === 429 ? "too many tries" : "bad PIN or password"));
            return;
          }
          setCookie("streamaid_viewer", "1"); // session cookie is HttpOnly, set by server
          hideLogin();
          showH264();
        }).catch(function (err) {
          if (t) tryToken();
          else showLoginError(String(err && err.message || err));
        });
        return;
      }
      tryToken();
    });
  }
  function refreshPin() {
    api("/api/otp").then(function (r) { return r.json(); }).then(function (b) {
      const el = $("pin-pill");
      if (el && b.pin) el.textContent = "PIN " + b.pin;
    }).catch(function () {});
  }
  refreshPin();
  setInterval(refreshPin, 15000);
  const gear = $("gear");
  if (gear) {
    gear.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (isDrawerOpen()) closeDrawer();
      else openDrawer();
    });
  }
  const drawerClose = $("drawer-close");
  if (drawerClose) {
    drawerClose.addEventListener("click", function () { closeDrawer(); });
  }
  const backdrop = $("drawer-backdrop");
  if (backdrop) {
    backdrop.addEventListener("click", function () { closeDrawer(); });
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape") return;
    if (!isDrawerOpen()) return;
    ev.preventDefault();
    ev.stopPropagation();
    closeDrawer();
  }, true);
  const jpeg = $("cfg-jpeg");
  if (jpeg) {
    jpeg.addEventListener("input", function () {
      const jv = $("jpeg-val");
      if (jv) jv.textContent = jpeg.value;
    });
  }
  ["cfg-llm-enabled", "cfg-ai-enabled", "cfg-control-enabled", "cfg-audio", "cfg-voice", "cfg-block-local", "cfg-blank-screen", "cfg-lock-on-end", "cfg-record-sessions", "cfg-unattended", "cfg-keep-awake"].forEach(function (id) {
    const el = $(id);
    if (!el) return;
    el.addEventListener("change", function () { syncFeatureUi(); });
  });
  const modeEl = $("cfg-mode");
  if (modeEl) modeEl.addEventListener("change", function () { syncFeatureUi(); });
  const unmute = $("unmute");
  if (unmute) {
    unmute.addEventListener("click", function () {
      const video = $("stream-video");
      if (!video) return;
      if (talkState || talkEchoSaved) {
        talkEchoSaved = { muted: false, volume: 1 };
        unmute.textContent = "Mute";
        return;
      }
      video.muted = false;
      video.volume = 1;
      video.play().catch(function () {});
      unmute.textContent = "Mute";
    });
  }
  const save = $("save");
  if (save) {
    save.addEventListener("click", async function () {
      const form = readConfigForm();
      save.disabled = true;
      try {
        const res = await api("/api/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(form),
        });
        const r = await res.json();
        const note = $("save-note");
        if (note) note.textContent = r.note || "saved";
        const rn = $("restart-note");
        if (rn) rn.classList.toggle("hidden", !r.restart_required);
        if (form.token) setCookie("streamaid_token", form.token);
        if (r.applied) closeDrawer();
        if (r.applied && (form.encoder.mode !== mode || !!(form.capture && form.capture.audio) !== !!(cfg && cfg.capture && cfg.capture.audio))) {
          setTimeout(function () { location.reload(); }, 400);
          return;
        }
        await loadConfig();
      } catch (err) {
        const note = $("save-note");
        if (note) note.textContent = "error: " + err.message;
      } finally {
        save.disabled = false;
      }
    });
  }
  const detect = $("detect");
  if (detect) {
    detect.addEventListener("click", function () { loadDisplays(); });
  }
  const disp = $("cfg-display");
  if (disp) {
    disp.addEventListener("change", function () {
      const input = $("cfg-input");
      if (input) input.value = disp.value;
    });
  }
  const pill = $("display-pill");
  if (pill) {
    pill.addEventListener("change", function () {
      const input = $("cfg-input");
      if (input) input.value = pill.value;
      if (typeof fetch !== "function") return;
      api("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capture: { input: pill.value } }),
      }).catch(function () {});
    });
  }
  bindControl($("stream-video"));
  bindControl($("stream-canvas"));
  bindKeysBar($("keys-bar"));
  bindStreamQuality($("stream-quality"));
  bindTalk($("talk"));
  bindRec($("rec"));
  bindFs($("fs"));
  bindChatForm($("chat-form"));
  function bindFileDrop(el) {
    if (!el || el.dataset.fileBound) return;
    el.dataset.fileBound = "1";
    el.addEventListener("dragover", function (ev) {
      if (!featureFlags().ctl) return;
      ev.preventDefault();
      el.classList.add("drop-hover");
    });
    el.addEventListener("dragleave", function () { el.classList.remove("drop-hover"); });
    el.addEventListener("drop", function (ev) {
      el.classList.remove("drop-hover");
      if (!featureFlags().ctl) return;
      ev.preventDefault();
      uploadDroppedFiles(ev.dataTransfer && ev.dataTransfer.files);
    });
  }
  bindFileDrop($("stream-pane"));
  bindFileDropTarget($("file-drop"), function () { return { root: filePanes.a.root, path: filePanes.a.path }; });
  bindFileDropTarget($("file-b-drop"), function () { return { root: filePanes.b.root, path: filePanes.b.path }; });
  bindFileRoots($("file-roots"), "a");
  bindFileRoots($("file-b-roots"), "b");
  bindFilePane($("file-pane-a"), "a");
  bindFilePane($("file-pane-b"), "b");
  bindFileSplit($("file-split"));
  bindFileMkdir($("file-mkdir"));
  bindFilePaste($("file-paste"));
  bindFileSel();
  syncFilePaste();
  const fileInput = $("file-input");
  if (fileInput) {
    fileInput.addEventListener("change", function () {
      uploadDroppedFiles(fileInput.files);
      fileInput.value = "";
    });
  }
  function sendKeyEvent(ev, down) {
    if (isDrawerOpen()) return;
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
    if (!ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key === "F11") {
      if (down) { ev.preventDefault(); toggleWatchFullscreen(); }
      return;
    }
    if (isWatchFullscreen() && ev.key === "Escape") return;
    if (!featureFlags().ctl) return;
    const mods = eventMods(ev);
    const accel = ev.metaKey || ev.ctrlKey || ev.altKey;
    if (down) ev.preventDefault();
    if (!accel && ev.key.length === 1 && down) {
      sendControl("type", { text: ev.key, modifiers: mods });
      return;
    }
    sendControl(down ? "keydown" : "keyup", { key: ev.key, down: down, modifiers: mods });
  }
  document.addEventListener("keydown", function (ev) { sendKeyEvent(ev, true); });
  document.addEventListener("keyup", function (ev) { sendKeyEvent(ev, false); });
  document.addEventListener("paste", function (ev) {
    if (isDrawerOpen()) return;
    if (!featureFlags().ctl) return;
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
    const files = ev.clipboardData && ev.clipboardData.files;
    if (clipboardHasNonImageFiles(files)) {
      ev.preventDefault();
      uploadDroppedFiles(files);
      return;
    }
    const items = ev.clipboardData && ev.clipboardData.items;
    if (items) {
      for (let i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.indexOf("image/") === 0) {
          const f = items[i].getAsFile();
          if (!f) continue;
          ev.preventDefault();
          pasteImageFile(f);
          return;
        }
      }
    }
    const text = ev.clipboardData && ev.clipboardData.getData("text/plain");
    if (!text) return;
    ev.preventDefault();
    sendControl("paste", { text: text });
  });
  const sessionEnd = $("session-end");
  if (sessionEnd) {
    sessionEnd.addEventListener("click", async function () {
      try {
        await fetch(url("/api/control/release"), { method: "POST" });
        setHidden($("session-banner"), true);
      } catch (err) { /* ignore */ }
    });
  }
  const permScreen = $("perm-screen");
  if (permScreen) {
    permScreen.addEventListener("click", function () { openPrivacyPane("screen"); });
  }
  const permAx = $("perm-ax");
  if (permAx) {
    permAx.addEventListener("click", function () { openPrivacyPane("accessibility"); });
  }
  const permInput = $("perm-input");
  if (permInput) {
    permInput.addEventListener("click", function () { openPrivacyPane("input"); });
  }
  const wolSend = $("wol-send");
  if (wolSend) {
    wolSend.addEventListener("click", function () { sendWol(); });
  }
  const wolCopy = $("wol-copy");
  if (wolCopy) {
    wolCopy.addEventListener("click", function () { copyWolMac(); });
  }
  const cancelAi = $("cu-cancel");
  if (cancelAi) {
    cancelAi.addEventListener("click", async function () {
      try {
        await fetch(url("/api/computer-use/cancel"), { method: "POST" });
        const out = $("cu-out");
        if (out) out.textContent = "cancelled";
      } catch (err) { /* ignore */ }
    });
  }
  const cu = $("cu-form");
  if (cu) {
    cu.addEventListener("submit", async function (e) {
      e.preventDefault();
      const task = ($("cu-task") && $("cu-task").value || "").trim();
      if (!task) return;
      const out = $("cu-out");
      if (out) out.textContent = "running…";
      try {
        const res = await fetch(url("/api/computer-use"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ task: task }),
        });
        const body = await res.json();
        if (out) {
          if (res.status === 403) out.textContent = "host has AI control off";
          else out.textContent = body.error ? ("error: " + body.error) : "ok";
        }
      } catch (err) {
        if (out) out.textContent = "error: " + err.message;
      }
    });
  }
  const ask = $("ask-form");
  if (ask) {
    ask.addEventListener("submit", async function (e) {
      e.preventDefault();
      const q = ($("ask-input") && $("ask-input").value || "").trim();
      if (!q) return;
      const box = $("ask-result");
      if (box) box.textContent = "asking…";
      const href = workerHttp("/api/ask") || url("/api/ask");
      try {
        const res = await fetch(href, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: q }),
        });
        const body = await res.json();
        if (box) {
          box.textContent = body.error
            ? ("error: " + body.error)
            : ((body.answer || "") + (body.confidence != null ? " (" + body.confidence + "%)" : ""));
        }
      } catch (err) {
        if (box) box.textContent = "error: " + err.message;
      }
    });
  }
  loadConfig().then(function () {
    refreshEdgeAnalysis();
    setInterval(refreshEdgeAnalysis, 4000);
  });
  connectEvents();
  (function loopMapThumbs() {
    paintMapThumbs();
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(loopMapThumbs);
    else setTimeout(loopMapThumbs, 33);
  })();
  api("/api/status").then(function (res) { return res.json(); }).then(renderStatus).catch(function () {});
}

if (typeof window !== "undefined") {
  window.streamaidUi = {
    closeDrawer: closeDrawer,
    openDrawer: openDrawer,
    isDrawerOpen: isDrawerOpen,
    setDrawerOpen: setDrawerOpen,
    syncFeatureUi: syncFeatureUi,
    syncEncoderUi: syncEncoderUi,
    featureFlags: featureFlags,
    comboPayload: comboPayload,
    sendCombo: sendCombo,
    chatPayload: chatPayload,
    sendChat: sendChat,
    qualityPayload: qualityPayload,
    sendQuality: sendQuality,
    voicePayload: voicePayload,
    talkMicConstraints: talkMicConstraints,
    setTalkEchoGate: setTalkEchoGate,
    sendVoice: sendVoice,
    watchRecordMime: watchRecordMime,
    startWatchRecord: startWatchRecord,
    stopWatchRecord: stopWatchRecord,
    isWatchFullscreen: isWatchFullscreen,
    toggleWatchFullscreen: toggleWatchFullscreen,
    layoutDisplayMap: layoutDisplayMap,
    paintMapThumbs: paintMapThumbs,
    currentToken: currentToken,
    url: url,
    syncPermissionUi: syncPermissionUi,
    openPrivacyPane: openPrivacyPane,
    wolPayload: wolPayload,
    fillWolMacs: fillWolMacs,
    copyWolMac: copyWolMac,
    browseFiles: browseFiles,
    mkdirInboxFolder: mkdirInboxFolder,
    renameInboxFile: renameInboxFile,
    clipFile: clipFile,
    pasteHere: pasteHere,
    selectedFileNames: selectedFileNames,
    deleteInboxFiles: deleteInboxFiles,
    fileRangeItems: fileRangeItems,
    clickFileSel: clickFileSel,
    selectAllFiles: selectAllFiles,
    filterDropNames: filterDropNames,
    dropOnFileDest: dropOnFileDest,
    transferFilesTo: transferFilesTo,
    setFileSplit: setFileSplit,
    setFileFocus: setFileFocus,
  };
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", onReady);
  } else if (typeof document.addEventListener === "function") {
    onReady();
  }
}
