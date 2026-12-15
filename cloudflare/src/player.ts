/** Public watch page served at GET /. Token is taken from ?token=. */

export const PLAYER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>streamaid live</title>
<style>
  :root { color-scheme: dark; --bg:#0d0d0d; --panel:#161616; --line:#2c2c2c; --text:#e8e8e8; --muted:#9a9a9a; --accent:#7eb8ff; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: ui-sans-serif, system-ui, sans-serif; }
  header { padding: 10px 16px; display: flex; gap: 12px; align-items: center; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  #displays { display: none; gap: 8px; align-items: center; }
  #displays button { padding: 4px 8px; font-size: 12px; border-radius: 999px; }
  #displays button.on { border-color: var(--accent); color: var(--accent); }
  #display-map { position: relative; width: 220px; height: 100px; background: #111; border: 1px solid var(--line); border-radius: 6px; flex-shrink: 0; }
  #display-map .mon { position: absolute; border: 1px solid #555; background: #1c1c1c; border-radius: 3px; cursor: pointer; font-size: 9px; color: var(--muted); overflow: hidden; display: flex; align-items: center; justify-content: center; padding: 0; }
  #display-map .mon-thumb { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
  #display-map .mon-label { position: relative; z-index: 1; color: #fff; text-shadow: 0 1px 2px #000, 0 0 6px #000; pointer-events: none; font-weight: 650; }
  #display-map .mon.on { border-color: var(--accent); color: var(--accent); }
  h1 { font-size: 15px; margin: 0; letter-spacing: 0.14em; font-weight: 650; text-transform: uppercase; }
  #pill { font-size: 12px; border: 1px solid var(--line); border-radius: 999px; padding: 4px 10px; color: var(--muted); }
  #unmute { display: none; }
  #talk { display: none; }
  #wol-copy { display: none; }
  #host-offline { display: none; padding: 8px 16px; background: #2a1818; border-bottom: 1px solid #633; color: #f88; font-size: 13px; line-height: 1.4; }
  #talk.on { border-color: var(--accent); color: var(--accent); }
  #rec.on { border-color: #f88; color: #f88; }
  #fs.on { border-color: var(--accent); color: var(--accent); }
  #stage:fullscreen, #stage:-webkit-full-screen {
    width: 100%; height: 100%; background: #000; display: flex; align-items: center; justify-content: center; padding: 0;
  }
  #stage:fullscreen video, #stage:fullscreen canvas,
  #stage:-webkit-full-screen video, #stage:-webkit-full-screen canvas {
    width: 100%; height: 100%; max-height: none; object-fit: contain; border-radius: 0;
  }
  main { display: grid; grid-template-columns: minmax(0, 3fr) minmax(300px, 1fr); gap: 12px; padding: 12px; }
  @media (max-width: 800px) { main { grid-template-columns: 1fr; } }
  video, canvas { width: 100%; max-height: 80vh; background: #000; display: block; border-radius: 8px; }
  canvas { display: none; }
  #err { color: #f88; padding: 8px 0; font-size: 13px; }
  aside { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; min-height: 0; }
  aside h2 { font-size: 13px; margin: 0 0 6px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
  #llm-note { font-size: 12px; color: var(--muted); margin-bottom: 10px; line-height: 1.4; }
  #summary { font-size: 14px; line-height: 1.45; margin-bottom: 10px; }
  .qa { border: 1px solid var(--line); background: #111; border-radius: 8px; padding: 8px 10px; margin: 8px 0; }
  .q { font-weight: 600; }
  .a { margin: 4px 0 2px; }
  .meta { font-size: 12px; color: var(--muted); }
  #ask-form { display: flex; gap: 6px; margin: 10px 0 8px; }
  #ask-form input { flex: 1; background: #111; color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 8px; font: inherit; }
  button { background: #222; color: var(--text); border: 1px solid #555; border-radius: 6px; padding: 8px 10px; cursor: pointer; font: inherit; }
  button:hover { border-color: var(--accent); }
  #ask-out { font-size: 13px; color: var(--muted); min-height: 1.2em; }
  #history { list-style: none; padding: 0; margin: 10px 0 0; font-size: 12px; color: var(--muted); overflow: auto; max-height: 28vh; }
  #history li { border-top: 1px solid var(--line); padding: 6px 0; }
  #tap {
    display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.55);
    color: #fff; font-size: 18px; align-items: center; justify-content: center;
  }
  #gate {
    position: fixed; inset: 0; background: rgba(8,8,8,0.92); display: flex;
    align-items: center; justify-content: center; z-index: 20;
  }
  #gate form { display: flex; gap: 8px; }
  #gate input { font-size: 18px; letter-spacing: 0.12em; width: 16em; text-align: center;
    background: #111; color: #fff; border: 1px solid #444; border-radius: 8px; padding: 10px; }
  #cu-form { display: flex; gap: 6px; margin: 8px 0; }
  #cu-form input { flex: 1; background: #111; color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 8px; font: inherit; }
  #cu-out { font-size: 12px; color: var(--muted); min-height: 1.2em; }
  #file-drop, #file-b-drop { border: 1px dashed #555; border-radius: 8px; padding: 10px; font-size: 13px; color: var(--muted); text-align: center; margin: 8px 0; }
  #file-drop.drop-hover, #file-b-drop.drop-hover { border-color: var(--accent); }
  .file-pick { color: var(--accent); cursor: pointer; }
  .file-pick input { display: none; }
  #file-split.on { border-color: var(--accent); color: var(--accent); }
  #files-panes { display: grid; grid-template-columns: 1fr; gap: 12px; }
  #files-panes.split { grid-template-columns: 1fr 1fr; }
  .file-pane { min-width: 0; border: 1px solid transparent; border-radius: 8px; padding: 4px 6px 8px; }
  .file-pane.on { border-color: var(--accent); }
  #file-roots, #file-b-roots { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 4px; }
  #file-roots button, #file-b-roots button { padding: 4px 8px; font-size: 12px; }
  #file-roots button.on, #file-b-roots button.on { border-color: var(--accent); color: var(--accent); }
  #file-path, #file-b-path { font-size: 12px; color: var(--muted); min-height: 1.2em; }
  #file-list, #file-b-list { list-style: none; padding: 0; margin: 8px 0 0; font-size: 13px; outline: none; }
  #file-list li, #file-b-list li { border-top: 1px solid var(--line); padding: 6px 0; }
  #file-list li.on, #file-b-list li.on { background: #1a2a3a; }
  #file-list li.dragging, #file-b-list li.dragging { opacity: 0.5; }
  #file-list li.drop-hover, #file-b-list li.drop-hover,
  #file-roots button.drop-hover, #file-b-roots button.drop-hover { outline: 1px dashed var(--accent); background: #1a2a3a; }
  #file-list button, #file-b-list button { padding: 2px 8px; margin-left: 8px; }
  #file-list input[type="checkbox"], #file-b-list input[type="checkbox"] { margin-right: 8px; vertical-align: middle; }
  #file-out { font-size: 12px; color: var(--muted); min-height: 1.2em; }
  #file-offer { display: none; border: 1px solid var(--accent); border-radius: 8px; padding: 8px 10px; margin: 8px 0; font-size: 13px; }
  #file-offer-save { margin-left: 8px; }
  #chat-section { display: none; margin-bottom: 14px; }
  #chat-log { background: #111; border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; min-height: 72px; max-height: 28vh; overflow: auto; font-size: 13px; }
  #chat-log .chat-line { margin: 4px 0; line-height: 1.35; }
  #chat-log .chat-from { color: var(--muted); font-weight: 650; margin-right: 6px; }
  #chat-log .chat-line.host .chat-from { color: var(--accent); }
  #chat-form { display: flex; gap: 6px; margin: 8px 0 0; }
  #chat-form input { flex: 1; background: #111; color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 8px; font: inherit; }
  #keys-bar { display: none; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px 16px; border-bottom: 1px solid var(--line); background: #141414; }
  #keys-bar .keys-label { font-size: 11px; color: var(--muted); letter-spacing: 0.08em; text-transform: uppercase; margin-right: 4px; }
  #keys-bar button { padding: 4px 8px; font-size: 12px; }
  #stream-quality { font-size: 12px; border-radius: 999px; padding: 4px 8px; background: #222; color: var(--text); border: 1px solid var(--line); }
</style>
</head>
<body>
<header>
  <h1>streamaid</h1>
  <div id="pill">enter PIN</div>
  <select id="stream-quality" title="Stream quality vs speed">
    <option value="quality">Quality</option>
    <option value="balanced">Balanced</option>
    <option value="speed">Speed</option>
  </select>
  <button id="unmute" type="button">Unmute</button>
  <button id="talk" type="button">Talk</button>
  <button id="wol-copy" type="button" title="Copy the host MAC for Wake-on-LAN">Copy MAC</button>
  <button id="rec" type="button" title="Record this view to a local file">Record</button>
  <button id="fs" type="button" title="Fullscreen this view (F11)">Full</button>
  <div id="displays"></div>
  <div id="display-map" style="display:none"></div>
</header>
<div id="host-offline">Host is offline. Waiting for the origin to publish again.</div>
<div id="keys-bar" role="toolbar" aria-label="Send keys the browser would steal">
  <span class="keys-label">Send</span>
  <button type="button" data-key="Escape">Esc</button>
  <button type="button" data-key="Tab">Tab</button>
  <button type="button" data-key="Enter">Enter</button>
  <button type="button" data-key="Backspace">Bksp</button>
  <button type="button" data-key="Delete">Del</button>
  <button type="button" data-key="Tab" data-mods="Meta">⌘Tab</button>
  <button type="button" data-key="\`" data-mods="Meta">⌘\`</button>
  <button type="button" data-key="Space" data-mods="Meta">⌘Space</button>
  <button type="button" data-key="w" data-mods="Meta">⌘W</button>
  <button type="button" data-key="q" data-mods="Meta">⌘Q</button>
  <button type="button" data-key="l" data-mods="Meta">⌘L</button>
  <button type="button" data-key="Tab" data-mods="Alt">Alt+Tab</button>
  <button type="button" data-key="F4" data-mods="Alt">Alt+F4</button>
  <button type="button" data-key="Delete" data-mods="Control,Alt">Ctrl+Alt+Del</button>
  <button type="button" data-key="q" data-mods="Control,Meta">Lock</button>
  <button type="button" data-key="Meta">⌘/Win</button>
  <button type="button" data-key="F11">F11</button>
</div>
<div id="gate">
  <form id="pin-form">
    <input id="pin" maxlength="128" placeholder="PIN or password" autocomplete="one-time-code">
    <button type="submit">Unlock</button>
  </form>
</div>
<main>
  <section id="stage">
    <video id="v" autoplay muted playsinline webkit-playsinline></video>
    <canvas id="c"></canvas>
    <div id="err"></div>
  </section>
  <aside>
    <div id="cu-section" style="display:none">
    <h2>Have AI use this computer</h2>
    <form id="cu-form">
      <input id="cu-task" placeholder="Task for the host computer…" autocomplete="off">
      <button type="submit">Run</button>
    </form>
    <div id="cu-out"></div>
    </div>
    <div id="files-section" style="display:none">
    <h2>Files</h2>
    <div id="file-offer">Incoming file <span id="file-offer-name"></span><button type="button" id="file-offer-save">Save</button></div>
    <button id="file-split" type="button">Split</button>
    <button id="file-mkdir" type="button">New folder</button>
    <button id="file-sel-all" type="button" style="display:none">Select all</button>
    <button id="file-sel-copy" type="button" style="display:none">Copy</button>
    <button id="file-sel-cut" type="button" style="display:none">Cut</button>
    <button id="file-sel-get" type="button" style="display:none">Get</button>
    <button id="file-sel-delete" type="button" style="display:none">Delete</button>
    <button id="file-paste" type="button" style="display:none">Paste here</button>
    <div id="files-panes">
    <div id="file-pane-a" class="file-pane on">
    <div id="file-roots" role="tablist" aria-label="Host folders">
      <button type="button" data-root="inbox" class="on">Inbox</button>
      <button type="button" data-root="home">Home</button>
      <button type="button" data-root="desktop">Desktop</button>
      <button type="button" data-root="documents">Documents</button>
      <button type="button" data-root="downloads">Downloads</button>
    </div>
    <div id="file-path"></div>
    <div id="file-drop">Drop files into this folder or <label class="file-pick">browse<input id="file-input" type="file" multiple></label></div>
    <ul id="file-list"></ul>
    </div>
    <div id="file-pane-b" class="file-pane" style="display:none">
    <div id="file-b-roots" role="tablist" aria-label="Host folders">
      <button type="button" data-root="inbox">Inbox</button>
      <button type="button" data-root="home">Home</button>
      <button type="button" data-root="desktop" class="on">Desktop</button>
      <button type="button" data-root="documents">Documents</button>
      <button type="button" data-root="downloads">Downloads</button>
    </div>
    <div id="file-b-path"></div>
    <div id="file-b-drop">Drop files into this folder</div>
    <ul id="file-b-list"></ul>
    </div>
    </div>
    <div id="file-out"></div>
    </div>
    <div id="chat-section">
    <h2>Chat</h2>
    <div id="chat-log" aria-live="polite"></div>
    <form id="chat-form">
      <input id="chat-input" maxlength="2000" placeholder="Message the host…" autocomplete="off">
      <button type="submit">Send</button>
    </form>
    </div>
    <h2>Screen analysis</h2>
    <div id="llm-note">Waiting for DeepSeek key and a screenshot…</div>
    <div id="summary">No analysis yet.</div>
    <div id="qs"></div>
    <form id="ask-form">
      <input id="ask-input" placeholder="Ask about the screen…" autocomplete="off">
      <button type="submit">Ask</button>
    </form>
    <button id="analyze" type="button">Analyze now</button>
    <div id="ask-out"></div>
    <ul id="history"></ul>
  </aside>
</main>
<div id="tap">Tap to play</div>
<script>
(function () {
  var TYPE_INIT = 1, TYPE_FRAG = 2, TYPE_JPEG = 3, TYPE_SNAP = 4;
  var LIVE = 0.7, PENDING_MAX_BYTES = 8 * 1024 * 1024, PENDING_MAX = 40;
  var session = ""; // cookie-only auth; never put the token in a URL
  var controlOn = false;
  var audioOn = false;
  var aiOn = false;
  var talkState = null;
  var talkEchoSaved = null;
  var pill = document.getElementById("pill");
  var err = document.getElementById("err");
  var video = document.getElementById("v");
  var canvas = document.getElementById("c");
  var tap = document.getElementById("tap");
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "true");
  video.playsInline = true;
  video.muted = true;
  video.disableRemotePlayback = true;
  var unmuteBtn = document.getElementById("unmute");
  if (unmuteBtn) {
    unmuteBtn.addEventListener("click", function () {
      if (talkState || talkEchoSaved) {
        talkEchoSaved = { muted: false, volume: 1 };
        unmuteBtn.textContent = "Mute";
        return;
      }
      video.muted = false;
      video.volume = 1;
      video.play().catch(function () { showTap(); });
      unmuteBtn.textContent = "Mute";
    });
  }

  function mediaSourceCtor() {
    return window.ManagedMediaSource || window.MediaSource || window.WebKitMediaSource || null;
  }
  function isTypeSupported(MS, t) {
    try { return !!(MS && MS.isTypeSupported && MS.isTypeSupported(t)); } catch (e) { return false; }
  }

  var MS = mediaSourceCtor();
  var ms, sb, ws, pending = [], pendingBytes = 0, liveSeeked = false, jpegMode = false, reconnectTimer = null;
  var playerGen = 0, wsGen = 0, backoffMs = 500, haveInit = false, lastInitKey = "";
  var ackFrags = 0, ackBytes = 0, lastFragAt = 0, watchdog = null, objectUrl = null, quotaRetried = false;

  function wsUrl() {
    var u = new URL("/watch", location.href);
    u.protocol = u.protocol.replace("http", "ws");
    return u.toString();
  }
  function sendControl(action, extra) {
    if (!controlOn || !ws || ws.readyState !== 1) return;
    var msg = { type: "control", action: action };
    if (extra) Object.keys(extra).forEach(function (k) { msg[k] = extra[k]; });
    try { ws.send(JSON.stringify(msg)); } catch (e) {}
  }
  function comboPayload(key, modifiers) {
    return { type: "control", action: "key", key: String(key || ""), modifiers: (modifiers || []).slice() };
  }
  function sendCombo(key, modifiers) {
    if (!key) return;
    var p = comboPayload(key, modifiers);
    sendControl(p.action, { key: p.key, modifiers: p.modifiers });
  }
  function bindKeysBar(el) {
    if (!el || el.dataset.keysBound) return;
    el.dataset.keysBound = "1";
    el.addEventListener("mousedown", function (ev) { ev.preventDefault(); });
    el.addEventListener("click", function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
      if (!btn || !el.contains(btn)) return;
      var key = btn.getAttribute("data-key");
      if (!key) return;
      var raw = btn.getAttribute("data-mods") || "";
      var mods = raw ? raw.split(",").map(function (s) { return s.trim(); }).filter(Boolean) : [];
      sendCombo(key, mods);
    });
  }
  bindKeysBar(document.getElementById("keys-bar"));
  function qualityPayload(preset) {
    return { type: "quality", preset: String(preset || "quality") };
  }
  function sendQuality(preset) {
    if (!ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(qualityPayload(preset))); } catch (e) {}
  }
  (function bindStreamQuality() {
    var sel = document.getElementById("stream-quality");
    if (!sel || sel.dataset.qBound) return;
    sel.dataset.qBound = "1";
    sel.addEventListener("change", function () { sendQuality(sel.value); });
  })();
  var lastWolMacs = [];
  var hostLive = null;
  function syncHostPresence() {
    var banner = document.getElementById("host-offline");
    var offline = hostLive === false;
    if (banner) {
      banner.style.display = offline ? "block" : "none";
      banner.textContent = lastWolMacs.length
        ? "Host is offline. Copy MAC and send a Wake-on-LAN packet from another device on the same LAN. A closed MacBook lid often will not wake."
        : "Host is offline. Waiting for the origin to publish again.";
    }
    var copy = document.getElementById("wol-copy");
    if (copy) copy.style.display = lastWolMacs.length ? "inline-block" : "none";
    if (offline) pill.textContent = "host offline";
    else if (hostLive) pill.textContent = jpegMode ? "live (jpeg)" : "live";
  }
  function fillWolMacs(macs) {
    if (!Array.isArray(macs)) return;
    if (!macs.length && lastWolMacs.length) return;
    lastWolMacs = macs.filter(Boolean);
    syncHostPresence();
  }
  function copyWolMac() {
    var t = lastWolMacs.join(", ");
    if (!t) return "";
    try { navigator.clipboard.writeText(t); } catch (e) {}
    return t;
  }
  (function bindWolCopy() {
    var btn = document.getElementById("wol-copy");
    if (!btn || btn.dataset.wolBound) return;
    btn.dataset.wolBound = "1";
    btn.addEventListener("click", function () { copyWolMac(); });
  })();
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
    try { ws.send(JSON.stringify(voicePayload(bytesToB64(u8), rate || 16000))); } catch (e) {}
  }
  function setTalkEchoGate(on) {
    if (on) {
      if (talkEchoSaved) return;
      talkEchoSaved = { muted: !!(video && video.muted), volume: video && typeof video.volume === "number" ? video.volume : 1 };
      if (video) video.muted = true;
      return;
    }
    if (talkEchoSaved && video) {
      video.muted = !!talkEchoSaved.muted;
      if (typeof talkEchoSaved.volume === "number") video.volume = talkEchoSaved.volume;
      if (unmuteBtn) unmuteBtn.textContent = video.muted ? "Unmute" : "Mute";
    }
    talkEchoSaved = null;
  }
  function stopTalk() {
    if (!talkState) return;
    try { talkState.proc.disconnect(); } catch (e) {}
    try { talkState.src.disconnect(); } catch (e) {}
    try { talkState.ac.close(); } catch (e) {}
    if (talkState.stream) talkState.stream.getTracks().forEach(function (t) { t.stop(); });
    talkState = null;
    setTalkEchoGate(false);
    var btn = document.getElementById("talk");
    if (btn) { btn.textContent = "Talk"; btn.classList.remove("on"); }
  }
  function startTalk() {
    if (talkState || !navigator.mediaDevices) return;
    navigator.mediaDevices.getUserMedia(talkMicConstraints()).then(function (stream) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      var ac = new AC();
      var src = ac.createMediaStreamSource(stream);
      var proc = ac.createScriptProcessor(4096, 1, 1);
      var mute = ac.createGain();
      mute.gain.value = 0;
      proc.onaudioprocess = function (ev) {
        if (!talkState) return;
        var input = ev.inputBuffer.getChannelData(0);
        var outRate = 16000;
        var step = ac.sampleRate / outRate;
        var n = Math.max(0, Math.floor(input.length / step));
        if (n < 1) return;
        var pcm = new Int16Array(n);
        for (var i = 0; i < n; i++) {
          var s = Math.max(-1, Math.min(1, input[Math.floor(i * step)] || 0));
          pcm[i] = s < 0 ? s * 32768 : s * 32767;
        }
        sendVoice(new Uint8Array(pcm.buffer), outRate);
      };
      src.connect(proc);
      proc.connect(mute);
      mute.connect(ac.destination);
      setTalkEchoGate(true);
      talkState = { stream: stream, ac: ac, src: src, proc: proc };
      var btn = document.getElementById("talk");
      if (btn) { btn.textContent = "Talking…"; btn.classList.add("on"); }
    }).catch(function () {});
  }
  (function bindTalk() {
    var btn = document.getElementById("talk");
    if (!btn || btn.dataset.talkBound) return;
    btn.dataset.talkBound = "1";
    btn.addEventListener("click", function () {
      if (talkState) stopTalk();
      else startTalk();
    });
  })();
  function watchRecordMime() {
    if (typeof MediaRecorder === "undefined") return "";
    var types = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];
    for (var i = 0; i < types.length; i++) {
      try {
        if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(types[i])) return types[i];
      } catch (e) {}
    }
    return "video/webm";
  }
  function streamForRecord() {
    if (video && video.style.display !== "none" && video.captureStream) {
      try { return video.captureStream(); } catch (e) {}
    }
    if (canvas && canvas.style.display !== "none" && canvas.captureStream) {
      try { return canvas.captureStream(30); } catch (e) {}
    }
    return null;
  }
  function saveWatchRecord(blob, mime) {
    var ext = (mime || "").indexOf("mp4") >= 0 ? "mp4" : "webm";
    var name = "session-" + new Date().toISOString().replace(/[:.]/g, "-") + "." + ext;
    function fallback() {
      var a = document.createElement("a");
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
  var recState = null;
  function syncRecBtn() {
    var btn = document.getElementById("rec");
    if (!btn) return;
    btn.textContent = recState ? "Stop" : "Record";
    btn.classList.toggle("on", !!recState);
  }
  function startWatchRecord() {
    if (recState || typeof MediaRecorder === "undefined") return false;
    var stream = streamForRecord();
    if (!stream) return false;
    var mime = watchRecordMime();
    var mr;
    try { mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
    catch (e) { return false; }
    var chunks = [];
    mr.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
    mr.onstop = function () {
      var type = mr.mimeType || mime || "video/webm";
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
    try { recState.stop(); } catch (e) { recState = null; syncRecBtn(); }
  }
  (function bindRec() {
    var btn = document.getElementById("rec");
    if (!btn || btn.dataset.recBound) return;
    btn.dataset.recBound = "1";
    btn.addEventListener("click", function () {
      if (recState) stopWatchRecord();
      else startWatchRecord();
    });
  })();
  function isWatchFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }
  function toggleWatchFullscreen() {
    if (isWatchFullscreen()) {
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) exit.call(document);
      return;
    }
    var el = document.getElementById("stage") || document.documentElement;
    var req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) req.call(el);
  }
  function syncFsBtn() {
    var btn = document.getElementById("fs");
    if (!btn) return;
    btn.textContent = isWatchFullscreen() ? "Exit" : "Full";
    btn.classList.toggle("on", isWatchFullscreen());
  }
  (function bindFs() {
    var btn = document.getElementById("fs");
    if (btn && !btn.dataset.fsBound) {
      btn.dataset.fsBound = "1";
      btn.addEventListener("click", function () { toggleWatchFullscreen(); });
    }
    document.addEventListener("fullscreenchange", syncFsBtn);
    document.addEventListener("webkitfullscreenchange", syncFsBtn);
  })();
  function chatPayload(text) {
    var t = String(text || "").trim();
    return { type: "chat", text: t.length > 2000 ? t.slice(0, 2000) : t };
  }
  function sendChat(text) {
    if (!ws || ws.readyState !== 1) return;
    var p = chatPayload(text);
    if (!p.text) return;
    try { ws.send(JSON.stringify(p)); } catch (e) {}
  }
  function appendChat(msg) {
    var log = document.getElementById("chat-log");
    if (!log || !msg || !msg.text) return;
    var line = document.createElement("div");
    line.className = "chat-line " + (msg.from === "host" ? "host" : "viewer");
    var who = document.createElement("span");
    who.className = "chat-from";
    who.textContent = msg.from === "host" ? "Host" : "You";
    var body = document.createElement("span");
    body.textContent = msg.text;
    line.appendChild(who);
    line.appendChild(body);
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }
  function handleChatMsg(msg) {
    if (!msg) return;
    if (msg.type === "chat-history" && Array.isArray(msg.messages)) {
      var log = document.getElementById("chat-log");
      if (log) log.textContent = "";
      msg.messages.forEach(appendChat);
      return;
    }
    if (msg.type === "chat") appendChat(msg);
  }
  (function bindChatForm() {
    var form = document.getElementById("chat-form");
    if (!form || form.dataset.chatBound) return;
    form.dataset.chatBound = "1";
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var input = document.getElementById("chat-input");
      if (!input) return;
      sendChat(input.value);
      input.value = "";
    });
  })();
  function normEvent(el, ev) {
    var r = el.getBoundingClientRect();
    var x = r.width ? (ev.clientX - r.left) / r.width : 0;
    var y = r.height ? (ev.clientY - r.top) / r.height : 0;
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
  }
  function mouseButtonName(ev) {
    if (ev.button === 2) return "right";
    if (ev.button === 1) return "middle";
    return "left";
  }
  function eventMods(ev) {
    var m = [];
    if (ev.metaKey) m.push("Meta");
    if (ev.ctrlKey) m.push("Control");
    if (ev.altKey) m.push("Alt");
    if (ev.shiftKey) m.push("Shift");
    return m;
  }
  function pointerPayload(el, ev) {
    var p = normEvent(el, ev);
    return { x: p.x, y: p.y, button: mouseButtonName(ev), clicks: ev.detail || 1, modifiers: eventMods(ev) };
  }
  function applyClipboardText(text) {
    if (!text || !navigator.clipboard || !navigator.clipboard.writeText) return;
    navigator.clipboard.writeText(text).catch(function () {});
  }
  function applyClipboardPngBlob(blob) {
    if (!blob || !navigator.clipboard || !window.ClipboardItem) return;
    navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).catch(function () {});
  }
  function applyClipboardPng(b64) {
    if (!b64) return;
    try {
      var bin = atob(b64);
      var u8 = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      applyClipboardPngBlob(new Blob([u8], { type: "image/png" }));
    } catch (e) {}
  }
  var CLIP_PNG_MAX = 128 * 1024 * 1024;
  var CLIP_PNG_CHUNK = 24 * 1024;
  var incomingPng = null;
  function sendClipboardPng(u8) {
    if (!u8 || !u8.length || u8.length > CLIP_PNG_MAX) return;
    if (u8.length <= CLIP_PNG_CHUNK) {
      sendControl("clipboard", { mime: "image/png", data: bytesToB64(u8) });
      return;
    }
    sendControl("clipboard", { mime: "image/png", phase: "begin", size: u8.length });
    var off = 0;
    function pump() {
      var n = 0;
      while (n < 8 && off < u8.length) {
        var end = Math.min(off + CLIP_PNG_CHUNK, u8.length);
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
        var size = Number(msg.size) || 0;
        incomingPng = (size > 0 && size <= CLIP_PNG_MAX) ? { size: size, parts: [], got: 0 } : null;
        return;
      }
      if (msg.action === "chunk" && incomingPng) {
        var u8 = b64ToBytes(msg.data);
        if (!u8 || incomingPng.got + u8.length > incomingPng.size || incomingPng.got + u8.length > CLIP_PNG_MAX) {
          incomingPng = null;
          return;
        }
        incomingPng.parts.push(u8);
        incomingPng.got += u8.length;
        return;
      }
      if (msg.action === "end" && incomingPng) {
        var done = incomingPng;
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
      var c = document.createElement("canvas");
      c.width = bmp.width;
      c.height = bmp.height;
      var ctx = c.getContext("2d");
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
  function bindControl(el) {
    if (!el) return;
    el.addEventListener("contextmenu", function (ev) {
      ev.preventDefault();
      sendControl("click", pointerPayload(el, ev));
    });
    el.addEventListener("mousedown", function (ev) {
      ev.preventDefault();
      try { if (el.setPointerCapture && ev.pointerId != null) el.setPointerCapture(ev.pointerId); } catch (e) {}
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
      var p = normEvent(el, ev);
      sendControl("scroll", { x: p.x, y: p.y, dy: ev.deltaY, dx: ev.deltaX, modifiers: eventMods(ev) });
    }, { passive: false });
  }
  function sendKeyEvent(ev, down) {
    if (!ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key === "F11") {
      if (down) { ev.preventDefault(); toggleWatchFullscreen(); }
      return;
    }
    if (isWatchFullscreen() && ev.key === "Escape") return;
    if (!controlOn) return;
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
    var mods = eventMods(ev);
    var accel = ev.metaKey || ev.ctrlKey || ev.altKey;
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
    if (!controlOn) return;
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
    var files = ev.clipboardData && ev.clipboardData.files;
    if (clipboardHasNonImageFiles(files)) {
      ev.preventDefault();
      uploadDroppedFiles(files);
      return;
    }
    var items = ev.clipboardData && ev.clipboardData.items;
    if (items) {
      for (var i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.indexOf("image/") === 0) {
          var f = items[i].getAsFile();
          if (!f) continue;
          ev.preventDefault();
          pasteImageFile(f);
          return;
        }
      }
    }
    var text = ev.clipboardData && ev.clipboardData.getData("text/plain");
    if (!text) return;
    ev.preventDefault();
    sendControl("paste", { text: text });
  });
  bindControl(video);
  bindControl(canvas);
  var FILE_MAX = 2 * 1024 * 1024 * 1024;
  var FILE_CHUNK = 24 * 1024;
  var incomingFiles = {};
  var pendingUploads = {};
  function sendFileJson(msg) {
    if (!controlOn || !ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(msg)); return true; } catch (e) { return false; }
  }
  function bytesToB64(u8) {
    var s = "", step = 0x8000;
    for (var i = 0; i < u8.length; i += step) {
      s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + step, u8.length)));
    }
    return btoa(s);
  }
  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function triggerDownload(name, blob) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name || "file";
    a.click();
    setTimeout(function () { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 2000);
  }
  function makeFilePane(root) {
    return { root: root || "inbox", path: "", selected: [], items: [], anchor: null };
  }
  var filePanes = { a: makeFilePane("inbox"), b: makeFilePane("desktop") };
  var fileFocus = "a";
  var fileSplitOn = false;
  var fileClip = null;
  function P(id) {
    if (id === "b" && fileSplitOn) return filePanes.b;
    if (id === "a") return filePanes.a;
    return fileSplitOn && fileFocus === "b" ? filePanes.b : filePanes.a;
  }
  function paneEls(id) {
    if (id === "b") {
      return {
        pane: document.getElementById("file-pane-b"),
        roots: document.getElementById("file-b-roots"),
        path: document.getElementById("file-b-path"),
        list: document.getElementById("file-b-list"),
        drop: document.getElementById("file-b-drop")
      };
    }
    return {
      pane: document.getElementById("file-pane-a"),
      roots: document.getElementById("file-roots"),
      path: document.getElementById("file-path"),
      list: document.getElementById("file-list"),
      drop: document.getElementById("file-drop")
    };
  }
  function setFileFocus(id) {
    fileFocus = id === "b" && fileSplitOn ? "b" : "a";
    var a = document.getElementById("file-pane-a");
    var b = document.getElementById("file-pane-b");
    if (a) a.classList.toggle("on", fileFocus === "a");
    if (b) b.classList.toggle("on", fileFocus === "b");
    syncFileSel();
    syncFilePaste();
  }
  function setFileSplit(on) {
    fileSplitOn = !!on;
    var wrap = document.getElementById("files-panes");
    var btn = document.getElementById("file-split");
    var paneB = document.getElementById("file-pane-b");
    if (wrap) wrap.classList.toggle("split", fileSplitOn);
    if (paneB) paneB.style.display = fileSplitOn ? "block" : "none";
    if (btn) btn.classList.toggle("on", fileSplitOn);
    if (!fileSplitOn) setFileFocus("a");
    else browseFiles(P("b").root, P("b").path, "b");
    return fileSplitOn;
  }
  function fileLocQuery(id) {
    var p = P(id);
    return "root=" + encodeURIComponent(p.root) + "&path=" + encodeURIComponent(p.path);
  }
  function fileNamesQuery(names) {
    var q = fileLocQuery();
    (names || []).forEach(function (n) {
      q += "&name=" + encodeURIComponent(n);
    });
    return q;
  }
  function selectedFileNames() {
    return P().selected.map(function (s) { return s.name; });
  }
  function selectedHasDir() {
    return P().selected.some(function (s) { return s.dir; });
  }
  function fileRangeItems(items, from, to) {
    items = items || [];
    var a = -1, b = -1, i;
    for (i = 0; i < items.length; i++) {
      if (items[i].name === from) a = i;
      if (items[i].name === to) b = i;
    }
    if (a < 0) a = b;
    if (b < 0) b = a;
    if (a < 0) return [];
    if (a > b) { i = a; a = b; b = i; }
    return items.slice(a, b + 1);
  }
  function toggleFileSel(name, dir, on) {
    var n = String(name || "").trim();
    if (!n) return;
    P().selected = P().selected.filter(function (s) { return s.name !== n; });
    if (on) P().selected.push({ name: n, dir: !!dir });
    P().anchor = n;
    syncFileSelChecks();
    syncFileSel();
  }
  function syncFileSelChecks() {
    var ul = document.getElementById("file-list");
    if (!ul) return;
    var selected = {};
    P().selected.forEach(function (s) { selected[s.name] = true; });
    ul.querySelectorAll("li[data-name]").forEach(function (li) {
      var name = li.getAttribute("data-name");
      var cb = li.querySelector('input[type="checkbox"]');
      var on = !!selected[name];
      if (cb) cb.checked = on;
      li.classList.toggle("on", on);
    });
  }
  function clickFileSel(ev, name, dir) {
    var n = String(name || "").trim();
    if (!n) return P().selected;
    var accel = !!(ev && (ev.metaKey || ev.ctrlKey));
    var shift = !!(ev && ev.shiftKey);
    if (shift && P().anchor) {
      var range = fileRangeItems(P().items, P().anchor, n);
      if (accel) {
        var have = {};
        P().selected.forEach(function (s) { have[s.name] = s; });
        range.forEach(function (e) { have[e.name] = { name: e.name, dir: !!e.dir }; });
        P().selected = P().items.filter(function (e) { return have[e.name]; }).map(function (e) {
          return { name: e.name, dir: !!e.dir };
        });
      } else {
        P().selected = range.map(function (e) { return { name: e.name, dir: !!e.dir }; });
      }
      syncFileSelChecks();
      syncFileSel();
      return P().selected;
    }
    if (accel) {
      var on = !P().selected.some(function (s) { return s.name === n; });
      toggleFileSel(n, dir, on);
      return P().selected;
    }
    P().selected = [{ name: n, dir: !!dir }];
    P().anchor = n;
    syncFileSelChecks();
    syncFileSel();
    return P().selected;
  }
  function selectAllFiles() {
    P().selected = P().items.map(function (e) { return { name: e.name, dir: !!e.dir }; });
    if (P().items.length) P().anchor = P().items[P().items.length - 1].name;
    syncFileSelChecks();
    syncFileSel();
    return P().selected;
  }
  function pruneFileSel(files) {
    var live = {};
    (files || []).forEach(function (f) { if (f && f.name) live[f.name] = !!f.dir; });
    P().selected = P().selected.filter(function (s) { return Object.prototype.hasOwnProperty.call(live, s.name); });
    P().selected.forEach(function (s) { s.dir = live[s.name]; });
    syncFileSel();
  }
  function syncFileSel() {
    var n = P().selected.length;
    ["file-sel-copy", "file-sel-cut", "file-sel-get", "file-sel-delete"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.style.display = n ? "inline-block" : "none";
    });
    var all = document.getElementById("file-sel-all");
    if (all) all.style.display = P().items.length ? "inline-block" : "none";
  }
  function addFileCheck(li, f) {
    var cb = document.createElement("input");
    cb.type = "checkbox";
    cb.setAttribute("aria-label", "Select " + f.name);
    cb.checked = P().selected.some(function (s) { return s.name === f.name; });
    cb.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.shiftKey) clickFileSel(ev, f.name, !!f.dir);
      else clickFileSel({ metaKey: true, ctrlKey: true, shiftKey: false }, f.name, !!f.dir);
    });
    li.appendChild(cb);
    return cb;
  }
  function bindFileRowSel(li, f) {
    li.setAttribute("data-name", f.name);
    li.classList.toggle("on", P().selected.some(function (s) { return s.name === f.name; }));
    li.addEventListener("click", function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest("button, a, input")) return;
      clickFileSel(ev, f.name, !!f.dir);
    });
  }
  function bindFileListKeys(ul) {
    if (!ul || ul.dataset.keysBound) return;
    ul.dataset.keysBound = "1";
    ul.setAttribute("tabindex", "0");
    ul.addEventListener("keydown", function (ev) {
      if (!ev) return;
      var k = String(ev.key || "");
      if ((ev.metaKey || ev.ctrlKey) && k.toLowerCase() === "a") {
        ev.preventDefault();
        selectAllFiles();
      }
    });
  }
  function joinFilePath(base, name) {
    return base ? base + "/" + name : name;
  }
  function parentFilePath(p) {
    var i = String(p || "").lastIndexOf("/");
    return i < 0 ? "" : p.slice(0, i);
  }
  var FILE_DRAG = "application/x-streamaid-files";
  function sameFileLoc(aRoot, aPath, bRoot, bPath) {
    return String(aRoot || "inbox") === String(bRoot || "inbox") && String(aPath || "") === String(bPath || "");
  }
  function filterDropNames(names, fromPath, toPath) {
    fromPath = String(fromPath || "");
    toPath = String(toPath || "");
    return (names || []).map(function (n) { return String(n || "").trim(); }).filter(function (n) {
      if (!n) return false;
      var src = joinFilePath(fromPath, n);
      if (src === toPath) return false;
      if (toPath.indexOf(src + "/") === 0) return false;
      return true;
    });
  }
  function fileCopyKey(ev) {
    return !!(ev && (ev.altKey || ev.ctrlKey));
  }
  function fileDragPayload(name) {
    var names = selectedFileNames();
    var n = String(name || "").trim();
    if (n && names.indexOf(n) < 0) names = [n];
    if (!names.length && n) names = [n];
    return { root: P().root, path: P().path, names: names };
  }
  function parseFileDrag(dt) {
    if (!dt) return null;
    var raw = "";
    try { raw = dt.getData(FILE_DRAG) || ""; } catch (e) { /* ignore */ }
    if (!raw) return null;
    try {
      var v = JSON.parse(raw);
      if (!v || !Array.isArray(v.names) || !v.names.length) return null;
      return { root: v.root || "inbox", path: v.path || "", names: v.names };
    } catch (e) {
      return null;
    }
  }
  function browseFiles(root, path, id) {
    if (id !== "a" && id !== "b") id = fileFocus;
    if (id === "b" && !fileSplitOn) id = "a";
    var p = P(id);
    if (root) p.root = String(root);
    p.path = path == null ? p.path : String(path);
    p.selected = [];
    p.anchor = null;
    var els = paneEls(id);
    if (els.roots) {
      els.roots.querySelectorAll("button").forEach(function (b) {
        b.classList.toggle("on", b.getAttribute("data-root") === p.root);
      });
    }
    if (els.path) els.path.textContent = p.path ? (p.root + " / " + p.path.split("/").join(" / ")) : p.root;
    syncFileSel();
    syncFilePaste();
    sendFileJson({ type: "file", action: "list", root: filePanes.a.root, path: filePanes.a.path });
    if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: filePanes.b.root, path: filePanes.b.path });
    return { root: p.root, path: p.path };
  }
  function bindFileRoots(el, id) {
    if (!el || el.dataset.rootsBound) return;
    el.dataset.rootsBound = "1";
    el.addEventListener("click", function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
      if (!btn || !el.contains(btn)) return;
      var root = btn.getAttribute("data-root");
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
  bindFileRoots(document.getElementById("file-roots"), "a");
  bindFileRoots(document.getElementById("file-b-roots"), "b");
  function renameInboxFile(from, to) {
    var out = document.getElementById("file-out");
    var src = String(from || "").trim();
    if (!src) return "";
    var dest = to;
    if (dest == null && typeof window.prompt === "function") dest = window.prompt("New name", src);
    dest = String(dest || "").trim();
    if (!dest || dest === src) return dest;
    if (sendFileJson({ type: "file", action: "rename", name: src, to: dest, root: P().root, path: P().path })) {
      if (out) out.textContent = "renaming " + src + "…";
    }
    return dest;
  }
  function mkdirInboxFolder(name) {
    var out = document.getElementById("file-out");
    var n = String(name || "").trim();
    if (!n) return "";
    if (sendFileJson({ type: "file", action: "mkdir", name: n, root: P().root, path: P().path })) {
      if (out) out.textContent = "creating " + n + "…";
    }
    return n;
  }
  function bindFileMkdir(el) {
    if (!el || el.dataset.mkdirBound) return;
    el.dataset.mkdirBound = "1";
    el.addEventListener("click", function () {
      var name = typeof window.prompt === "function" ? window.prompt("Folder name") : "";
      mkdirInboxFolder(name);
    });
  }
  bindFileMkdir(document.getElementById("file-mkdir"));
  function clipNames(clip) {
    if (!clip) return [];
    if (clip.names && clip.names.length) return clip.names.slice();
    return clip.name ? [clip.name] : [];
  }
  function syncFilePaste() {
    var btn = document.getElementById("file-paste");
    if (!btn) return;
    var names = clipNames(fileClip);
    if (names.length) {
      btn.style.display = "inline-block";
      var label = names.length === 1 ? names[0] : (names.length + " items");
      btn.textContent = (fileClip.op === "move" ? "Move" : "Paste") + " " + label + " here";
    } else {
      btn.style.display = "none";
      btn.textContent = "Paste here";
    }
  }
  function clipFile(op, name) {
    var names = (Array.isArray(name) ? name : [name]).map(function (n) {
      return String(n || "").trim();
    }).filter(Boolean);
    if (!names.length || (op !== "copy" && op !== "move")) {
      fileClip = null;
      syncFilePaste();
      return null;
    }
    fileClip = { op: op, root: P().root, path: P().path, name: names[0], names: names };
    syncFilePaste();
    var out = document.getElementById("file-out");
    var label = names.length === 1 ? names[0] : (names.length + " items");
    if (out) out.textContent = (op === "move" ? "cut " : "copied ") + label + " — browse to a folder and Paste here";
    return fileClip;
  }
  function transferFilesTo(fromRoot, fromPath, names, toRoot, toPath, moving) {
    names = filterDropNames(names, fromPath, toPath);
    if (!names.length) return false;
    if (sameFileLoc(fromRoot, fromPath, toRoot, toPath)) return false;
    var out = document.getElementById("file-out");
    var label = names.length === 1 ? names[0] : (names.length + " items");
    if (sendFileJson({
      type: "file",
      action: moving ? "move" : "copy",
      name: names[0],
      names: names,
      root: fromRoot || "inbox",
      path: fromPath || "",
      toRoot: toRoot || "inbox",
      toPath: toPath || ""
    })) {
      if (out) out.textContent = (moving ? "moving " : "copying ") + label + "…";
      return true;
    }
    return false;
  }
  function pasteHere() {
    var names = clipNames(fileClip);
    if (!names.length) return;
    var clip = fileClip;
    transferFilesTo(clip.root, clip.path, names, P().root, P().path, clip.op === "move");
    if (clip.op === "move") fileClip = null;
    syncFilePaste();
  }
  function dropOnFileDest(ev, toRoot, toPath) {
    var dt = ev && ev.dataTransfer;
    if (!dt) return;
    var payload = parseFileDrag(dt);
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
      var types = ev.dataTransfer.types;
      var has = false;
      if (types) {
        for (var i = 0; i < types.length; i++) {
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
      var dest = typeof destFn === "function" ? destFn() : destFn;
      if (!dest) return;
      ev.preventDefault();
      ev.stopPropagation();
      dropOnFileDest(ev, dest.root, dest.path);
    });
  }
  function bindFileDrag(li, f) {
    if (!li || !f) return;
    li.draggable = true;
    li.addEventListener("dragstart", function (ev) {
      if (!ev.dataTransfer) return;
      var payload = fileDragPayload(f.name);
      try { ev.dataTransfer.setData(FILE_DRAG, JSON.stringify(payload)); } catch (e) { /* ignore */ }
      try { ev.dataTransfer.setData("text/plain", (payload.names || []).join(String.fromCharCode(10))); } catch (e2) { /* ignore */ }
      ev.dataTransfer.effectAllowed = "copyMove";
      li.classList.add("dragging");
    });
    li.addEventListener("dragend", function () { li.classList.remove("dragging"); });
    if (f.dir) {
      bindFileDropTarget(li, function () {
        return { root: P().root, path: joinFilePath(P().path, f.name) };
      });
    }
  }
  function bindFilePaste(el) {
    if (!el || el.dataset.pasteBound) return;
    el.dataset.pasteBound = "1";
    el.addEventListener("click", function () { pasteHere(); });
  }
  bindFilePaste(document.getElementById("file-paste"));
  syncFilePaste();
  function deleteInboxFile(name, isDir) {
    var out = document.getElementById("file-out");
    if (!name) return;
    if (isDir && typeof window.confirm === "function"
        && !window.confirm("Delete “" + name + "” and everything inside?")) {
      return;
    }
    if (sendFileJson({ type: "file", action: "delete", name: name, root: P().root, path: P().path })) {
      if (out) out.textContent = "deleting " + name + "…";
    }
  }
  function deleteInboxFiles(names, hasDir) {
    var list = (names || []).map(function (n) { return String(n || "").trim(); }).filter(Boolean);
    if (!list.length) return;
    if (list.length === 1) {
      deleteInboxFile(list[0], hasDir);
      return;
    }
    var out = document.getElementById("file-out");
    if (typeof window.confirm === "function"
        && !window.confirm("Delete " + list.length + " items" + (hasDir ? " and everything inside folders" : "") + "?")) {
      return;
    }
    if (sendFileJson({ type: "file", action: "delete", name: list[0], names: list, root: P().root, path: P().path })) {
      if (out) out.textContent = "deleting " + list.length + " items…";
    }
  }
  function bindFileSel() {
    var all = document.getElementById("file-sel-all");
    if (all && !all.dataset.selBound) {
      all.dataset.selBound = "1";
      all.addEventListener("click", function () { selectAllFiles(); });
    }
    var copy = document.getElementById("file-sel-copy");
    if (copy && !copy.dataset.selBound) {
      copy.dataset.selBound = "1";
      copy.addEventListener("click", function () { clipFile("copy", selectedFileNames()); });
    }
    var cut = document.getElementById("file-sel-cut");
    if (cut && !cut.dataset.selBound) {
      cut.dataset.selBound = "1";
      cut.addEventListener("click", function () { clipFile("move", selectedFileNames()); });
    }
    var get = document.getElementById("file-sel-get");
    if (get && !get.dataset.selBound) {
      get.dataset.selBound = "1";
      get.addEventListener("click", function () {
        var names = selectedFileNames();
        if (!names.length) return;
        var save = names.length === 1
          ? (P().selected[0].dir ? names[0] + ".zip" : names[0])
          : "files.zip";
        startInboxGet(names[0], 0, save, names);
      });
    }
    var del = document.getElementById("file-sel-delete");
    if (del && !del.dataset.selBound) {
      del.dataset.selBound = "1";
      del.addEventListener("click", function () { deleteInboxFiles(selectedFileNames(), selectedHasDir()); });
    }
    syncFileSel();
  }
  bindFileSel();
  function startInboxGet(name, size, saveAs, names) {
    var out = document.getElementById("file-out");
    var save = saveAs || name;
    var list = names && names.length ? names : [name];
    function sendGet() {
      sendFileJson({ type: "file", action: "get", name: name, names: list, root: P().root, path: P().path });
    }
    if (typeof window.showSaveFilePicker === "function") {
      window.showSaveFilePicker({ suggestedName: save || "file" }).then(function (handle) {
        return handle.createWritable();
      }).then(function (writable) {
        incomingFiles[save] = { writable: writable, written: 0, size: size || 0, queue: Promise.resolve() };
        if (out) out.textContent = "saving " + save + "…";
        sendGet();
      }).catch(function () {});
      return;
    }
    var a = document.createElement("a");
    a.href = "/api/files/download?" + fileNamesQuery(list);
    a.download = save || "file";
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (out) out.textContent = "saving " + save + "…";
  }
  function applyFileList(files, root, path) {
    root = root || "inbox";
    path = path == null ? "" : String(path);
    var ids = [];
    if (filePanes.a.root === root && filePanes.a.path === path) ids.push("a");
    if (fileSplitOn && filePanes.b.root === root && filePanes.b.path === path) ids.push("b");
    if (!ids.length) ids.push(fileFocus);
    ids.forEach(function (id) { renderFileList(files, root, path, id); });
  }
  function renderFileList(files, root, path, id) {
    if (id !== "a" && id !== "b") id = fileFocus;
    if (id === "b" && !fileSplitOn) id = "a";
    var p = P(id);
    var els = paneEls(id);
    if (root) p.root = root;
    if (typeof path === "string") p.path = path;
    if (els.roots) {
      els.roots.querySelectorAll("button").forEach(function (b) {
        b.classList.toggle("on", b.getAttribute("data-root") === p.root);
      });
    }
    if (els.path) els.path.textContent = p.path ? (p.root + " / " + p.path.split("/").join(" / ")) : p.root;
    var ul = els.list;
    if (!ul) return;
    ul.innerHTML = "";
    bindFileListKeys(ul);
    p.items = (files || []).map(function (f) { return { name: f.name, dir: !!f.dir }; });
    if (p.path) {
      var up = document.createElement("li");
      var upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.textContent = "Up";
      upBtn.addEventListener("click", function () { browseFiles(P(id).root, parentFilePath(P(id).path), id); });
      up.appendChild(upBtn);
      bindFileDropTarget(up, function () {
        return { root: P(id).root, path: parentFilePath(P(id).path) };
      });
      ul.appendChild(up);
    }
    pruneFileSel(files);
    (files || []).forEach(function (f) {
      var li = document.createElement("li");
      addFileCheck(li, f);
      bindFileRowSel(li, f);
      bindFileDrag(li, f);
      if (f.dir) {
        var open = document.createElement("button");
        open.type = "button";
        open.textContent = f.name + "/";
        open.addEventListener("click", function (ev) {
          if (ev.shiftKey || ev.metaKey || ev.ctrlKey) {
            ev.preventDefault();
            clickFileSel(ev, f.name, true);
            return;
          }
          browseFiles(P(id).root, joinFilePath(P(id).path, f.name), id);
        });
        li.appendChild(open);
        var renDir = document.createElement("button");
        renDir.type = "button";
        renDir.textContent = "Rename";
        renDir.addEventListener("click", function () { renameInboxFile(f.name); });
        li.appendChild(renDir);
        var copyDir = document.createElement("button");
        copyDir.type = "button";
        copyDir.textContent = "Copy";
        copyDir.addEventListener("click", function () { clipFile("copy", f.name); });
        li.appendChild(copyDir);
        var cutDir = document.createElement("button");
        cutDir.type = "button";
        cutDir.textContent = "Cut";
        cutDir.addEventListener("click", function () { clipFile("move", f.name); });
        li.appendChild(cutDir);
        var getDir = document.createElement("button");
        getDir.type = "button";
        getDir.textContent = "Get";
        getDir.addEventListener("click", function () { startInboxGet(f.name, 0, f.name + ".zip"); });
        li.appendChild(getDir);
        var delDir = document.createElement("button");
        delDir.type = "button";
        delDir.textContent = "Delete";
        delDir.addEventListener("click", function () { deleteInboxFile(f.name, true); });
        li.appendChild(delDir);
        ul.appendChild(li);
        return;
      }
      li.appendChild(document.createTextNode(f.name + (f.size != null ? " (" + f.size + " B)" : "")));
      var btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Get";
      btn.addEventListener("click", function () {
        startInboxGet(f.name, f.size);
      });
      li.appendChild(btn);
      var ren = document.createElement("button");
      ren.type = "button";
      ren.textContent = "Rename";
      ren.addEventListener("click", function () { renameInboxFile(f.name); });
      li.appendChild(ren);
      var copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.textContent = "Copy";
      copyBtn.addEventListener("click", function () { clipFile("copy", f.name); });
      li.appendChild(copyBtn);
      var cutBtn = document.createElement("button");
      cutBtn.type = "button";
      cutBtn.textContent = "Cut";
      cutBtn.addEventListener("click", function () { clipFile("move", f.name); });
      li.appendChild(cutBtn);
      var del = document.createElement("button");
      del.type = "button";
      del.textContent = "Delete";
      del.addEventListener("click", function () { deleteInboxFile(f.name); });
      li.appendChild(del);
      ul.appendChild(li);
    });
  }
  function startChunkPump(id, name, file, off) {
    var out = document.getElementById("file-out");
    var total = file.size;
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
        var end = Math.min(off + FILE_CHUNK, total);
        file.slice(off, end).arrayBuffer().then(function (buf) {
          sendFileJson({ type: "file", action: "chunk", id: id, data: bytesToB64(new Uint8Array(buf)) });
          off = end;
          if (out) out.textContent = "sending " + name + " " + Math.min(100, Math.round((off * 100) / total)) + "%";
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
    var out = document.getElementById("file-out");
    if (msg.action === "accept" && msg.id && pendingUploads[msg.id]) {
      var job = pendingUploads[msg.id];
      delete pendingUploads[msg.id];
      startChunkPump(msg.id, job.name, job.file, msg.offset || 0);
      return;
    }
    if (msg.action === "list") { applyFileList(msg.files || [], msg.root, msg.path); return; }
    if (msg.action === "ok") {
      if (out) out.textContent = "saved " + (msg.name || "");
      sendFileJson({ type: "file", action: "list", root: filePanes.a.root, path: filePanes.a.path });
      if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: filePanes.b.root, path: filePanes.b.path });
      if (msg.offer && msg.name) showFileOffer(msg.name, msg.size);
      return;
    }
    if (msg.action === "deleted") {
      if (out) out.textContent = "deleted " + (msg.name || "");
      sendFileJson({ type: "file", action: "list", root: filePanes.a.root, path: filePanes.a.path });
      if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: filePanes.b.root, path: filePanes.b.path });
      return;
    }
    if (msg.action === "mkdir") {
      if (out) out.textContent = "created " + (msg.name || "");
      sendFileJson({ type: "file", action: "list", root: filePanes.a.root, path: filePanes.a.path });
      if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: filePanes.b.root, path: filePanes.b.path });
      return;
    }
    if (msg.action === "renamed") {
      if (out) out.textContent = "renamed " + (msg.name || "");
      sendFileJson({ type: "file", action: "list", root: filePanes.a.root, path: filePanes.a.path });
      if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: filePanes.b.root, path: filePanes.b.path });
      return;
    }
    if (msg.action === "copied" || msg.action === "moved") {
      if (out) out.textContent = (msg.action === "moved" ? "moved " : "copied ") + (msg.name || "");
      sendFileJson({ type: "file", action: "list", root: filePanes.a.root, path: filePanes.a.path });
      if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: filePanes.b.root, path: filePanes.b.path });
      return;
    }
    if (msg.action === "error" && out) { out.textContent = "error: " + (msg.error || "file"); return; }
    if (msg.action === "blob" && msg.data) {
      var rec0 = incomingFiles[msg.name];
      var u8 = b64ToBytes(msg.data);
      delete incomingFiles[msg.name];
      if (rec0 && rec0.writable) {
        rec0.queue = rec0.queue.then(function () { return rec0.writable.write(u8); }).then(function () {
          return rec0.writable.close();
        }).then(function () {
          if (out) out.textContent = "saved " + (msg.name || "");
        }).catch(function () {
          if (out) out.textContent = "error: failed to save " + (msg.name || "");
        });
        return;
      }
      triggerDownload(msg.name, new Blob([u8]));
      return;
    }
    if (msg.action === "blob-begin") {
      if (!incomingFiles[msg.name]) incomingFiles[msg.name] = { parts: [] };
      if (incomingFiles[msg.name].writable) incomingFiles[msg.name].size = msg.size || incomingFiles[msg.name].size;
      else incomingFiles[msg.name].parts = [];
      return;
    }
    if (msg.action === "blob-chunk" && incomingFiles[msg.name]) {
      var rec = incomingFiles[msg.name];
      var chunk = b64ToBytes(msg.data);
      if (rec.writable) {
        rec.queue = rec.queue.then(function () { return rec.writable.write(chunk); });
        rec.written = (rec.written || 0) + chunk.length;
        if (out && rec.size) out.textContent = "saving " + msg.name + " " + Math.min(100, Math.round((rec.written * 100) / rec.size)) + "%";
      } else {
        rec.parts.push(chunk);
      }
    }
    if (msg.action === "blob-end" && incomingFiles[msg.name]) {
      var done = incomingFiles[msg.name];
      delete incomingFiles[msg.name];
      if (done.writable) {
        done.queue.then(function () { return done.writable.close(); }).then(function () {
          if (out) out.textContent = "saved " + (msg.name || "");
        }).catch(function () {
          if (out) out.textContent = "error: failed to save " + (msg.name || "");
        });
        return;
      }
      triggerDownload(msg.name, new Blob(done.parts));
    }
  }
  function uploadFile(file, root, path) {
    var out = document.getElementById("file-out");
    if (!file) return;
    root = root == null ? P().root : root;
    path = path == null ? P().path : path;
    if (file.size > FILE_MAX) { if (out) out.textContent = "file too large (2 GB max)"; return; }
    if (out) out.textContent = "sending " + file.name + "…";
    var id = "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    pendingUploads[id] = { name: file.name, file: file };
    sendFileJson({ type: "file", action: "begin", id: id, name: file.name, size: file.size, root: root, path: path });
  }
  function uploadDroppedFiles(fileList, root, path) {
    if (!controlOn) return;
    Array.prototype.forEach.call(fileList || [], function (file) {
      uploadFile(file, root, path);
    });
  }
  var offerName = "";
  var offerSize = 0;
  function showFileOffer(name, size) {
    offerName = name || "";
    offerSize = size || 0;
    var el = document.getElementById("file-offer");
    var lab = document.getElementById("file-offer-name");
    if (lab) lab.textContent = offerName + (offerSize ? " (" + offerSize + " B)" : "");
    if (el) el.style.display = offerName ? "block" : "none";
    var files = document.getElementById("files-section");
    if (files && controlOn) files.style.display = "block";
  }
  var offerBtn = document.getElementById("file-offer-save");
  if (offerBtn) {
    offerBtn.addEventListener("click", function () {
      if (!offerName) return;
      var n = offerName, sz = offerSize;
      showFileOffer("", 0);
      startInboxGet(n, sz);
    });
  }
  function clipboardHasNonImageFiles(files) {
    if (!files || !files.length) return false;
    for (var i = 0; i < files.length; i++) {
      var t = files[i].type || "";
      if (t.indexOf("image/") !== 0) return true;
    }
    return false;
  }
  function bindFileDrop(el) {
    if (!el) return;
    el.addEventListener("dragover", function (ev) {
      if (!controlOn) return;
      ev.preventDefault();
      el.classList.add("drop-hover");
    });
    el.addEventListener("dragleave", function () { el.classList.remove("drop-hover"); });
    el.addEventListener("drop", function (ev) {
      el.classList.remove("drop-hover");
      if (!controlOn) return;
      ev.preventDefault();
      uploadDroppedFiles(ev.dataTransfer && ev.dataTransfer.files);
    });
  }
  bindFileDrop(video);
  bindFileDropTarget(document.getElementById("file-drop"), function () { return { root: filePanes.a.root, path: filePanes.a.path }; });
  bindFileDropTarget(document.getElementById("file-b-drop"), function () { return { root: filePanes.b.root, path: filePanes.b.path }; });
  var paneA = document.getElementById("file-pane-a");
  var paneB = document.getElementById("file-pane-b");
  if (paneA) paneA.addEventListener("mousedown", function () { setFileFocus("a"); });
  if (paneB) paneB.addEventListener("mousedown", function () { setFileFocus("b"); });
  var splitBtn = document.getElementById("file-split");
  if (splitBtn) splitBtn.addEventListener("click", function () { setFileSplit(!fileSplitOn); });
  var fileInput = document.getElementById("file-input");
  if (fileInput) {
    fileInput.addEventListener("change", function () {
      uploadDroppedFiles(fileInput.files);
      fileInput.value = "";
    });
  }
  function sendAck() {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: "ack", frags: ackFrags, bytes: ackBytes })); } catch (e) {}
    }
  }
  function initKey(chunk) {
    var h = chunk.length;
    for (var i = 0; i < chunk.length; i += 97) h = (h * 31 + chunk[i]) >>> 0;
    return h + ":" + chunk.length;
  }
  function enqueue(kind, chunk) {
    if (kind === TYPE_INIT) {
      var key = initKey(chunk);
      if (haveInit && key === lastInitKey) return; // duplicate init: no-op
      lastInitKey = key;
      haveInit = false;
      pending = [{ kind: kind, chunk: chunk }];
      pendingBytes = chunk.length;
      return;
    }
    if (!haveInit && !pending.length) return; // fragment before init: undecodable
    pending.push({ kind: kind, chunk: chunk });
    pendingBytes += chunk.length;
    if (pending.length > PENDING_MAX || pendingBytes > PENDING_MAX_BYTES) {
      // Appends are stalled (hidden tab, slow decode). Dropping a middle
      // fragment corrupts decode; reconnecting resyncs at the live GOP.
      pending = [];
      pendingBytes = 0;
      haveInit = false;
      lastInitKey = "";
      liveSeeked = false;
      if (ws) { try { ws.close(); } catch (e) {} }
    }
  }
  function showTap() {
    tap.style.display = "flex";
  }
  tap.addEventListener("click", function () {
    tap.style.display = "none";
    video.play().catch(function () {});
  });

  function drawJpeg(payload) {
    if (!jpegMode) {
      jpegMode = true;
      video.style.display = "none";
      canvas.style.display = "block";
      pill.textContent = "live (jpeg)";
    }
    if (drawJpeg._busy) return; // latest frame wins; never queue decodes
    drawJpeg._busy = true;
    var blob = new Blob([payload], { type: "image/jpeg" });
    if (typeof createImageBitmap === "function") {
      createImageBitmap(blob).then(function (bmp) {
        drawJpeg._busy = false;
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width; canvas.height = bmp.height;
        }
        var ctx = canvas.getContext("2d");
        ctx.drawImage(bmp, 0, 0);
        if (bmp.close) bmp.close();
      }).catch(function () { drawJpeg._busy = false; });
    } else {
      var img = new Image();
      img.onload = function () {
        canvas.width = img.width; canvas.height = img.height;
        canvas.getContext("2d").drawImage(img, 0, 0);
        URL.revokeObjectURL(img.src);
      };
      img.src = URL.createObjectURL(blob);
    }
  }

  function bufferedEnd() {
    if (!sb || !sb.buffered.length) return 0;
    return sb.buffered.end(sb.buffered.length - 1);
  }
  function evictBehind(keepS) {
    if (!sb || sb.updating || !sb.buffered.length) return false;
    var start = sb.buffered.start(0);
    var cut = video.currentTime - keepS;
    if (cut > start + 2) {
      try { sb.remove(start, cut); return true; } catch (e) {}
    }
    return false;
  }
  function pump() {
    if (!sb || sb.updating) return;
    if (!liveSeeked && sb.buffered.length) {
      var start = sb.buffered.start(0);
      var end = bufferedEnd();
      if (end - start >= 0.2) {
        liveSeeked = true;
        try { video.currentTime = Math.max(start, end - LIVE); } catch (e) {}
        video.play().catch(function () { showTap(); });
      }
    }
    if (evictBehind(5)) return; // updateend re-enters pump
    if (!pending.length) return;
    var item = pending[0];
    if (item.kind === TYPE_INIT) {
      if (sb.buffered.length) {
        try { sb.remove(0, bufferedEnd()); } catch (e) {}
        liveSeeked = false;
        try { video.currentTime = 0; video.playbackRate = 1; } catch (e) {}
        return; // updateend re-enters; init appends on a clean buffer
      }
      liveSeeked = false;
    }
    pending.shift();
    pendingBytes -= item.chunk.length;
    try {
      sb.appendBuffer(item.chunk);
      if (item.kind === TYPE_INIT) haveInit = true;
      quotaRetried = false;
    } catch (e) {
      if (e && e.name === "QuotaExceededError" && !quotaRetried) {
        quotaRetried = true;
        pending.unshift(item);
        pendingBytes += item.chunk.length;
        if (!evictBehind(1)) {
          try { sb.remove(0, Math.max(0, video.currentTime - 0.5)); } catch (e2) { startMse(); }
        }
        return;
      }
      startMse();
    }
  }
  function watchdogTick(gen) {
    if (gen !== playerGen || jpegMode) return;
    var now = Date.now();
    if (document.hidden) return;
    if (video.paused && liveSeeked) video.play().catch(function () {});
    if (!sb || !sb.buffered.length) return;
    var end = bufferedEnd();
    var lead = end - video.currentTime;
    var inGap = true;
    for (var i = 0; i < sb.buffered.length; i++) {
      if (video.currentTime >= sb.buffered.start(i) - 0.05 && video.currentTime <= sb.buffered.end(i)) inGap = false;
    }
    if (liveSeeked && (lead > 3 || (inGap && lead > 0.3))) {
      try { video.currentTime = Math.max(sb.buffered.start(sb.buffered.length - 1), end - LIVE); } catch (e) {}
      try { video.playbackRate = 1; } catch (e) {}
      return;
    }
    try {
      video.playbackRate = lead > 1.6 ? 1.15 : lead > 1.0 ? 1.06 : lead < 0.35 ? 0.97 : 1;
    } catch (e) {}
    if (lastFragAt && now - lastFragAt > 4000 && ws && ws.readyState === 1 && hostLive) {
      lastFragAt = now;
      try { ws.close(); } catch (e) {} // silent stall: reconnect at live edge
    }
    evictBehind(5);
  }

  function applyFlags(ctl) {
    var wasControl = controlOn;
    controlOn = !!(ctl && (ctl.enabled || ctl.control));
    aiOn = !!(ctl && (ctl.ai_enabled || ctl.ai));
    var nextAudio = !!(ctl && ctl.audio);
    var cu = document.getElementById("cu-section");
    if (cu) cu.style.display = aiOn ? "block" : "none";
    var files = document.getElementById("files-section");
    if (files) files.style.display = controlOn ? "block" : "none";
    var chat = document.getElementById("chat-section");
    if (chat) chat.style.display = controlOn ? "block" : "none";
    var keys = document.getElementById("keys-bar");
    if (keys) keys.style.display = controlOn ? "flex" : "none";
    var un = document.getElementById("unmute");
    if (un) un.style.display = nextAudio ? "inline-block" : "none";
    var talk = document.getElementById("talk");
    var voiceOn = !!(ctl && ctl.voice);
    if (talk) talk.style.display = voiceOn ? "inline-block" : "none";
    if (!voiceOn) stopTalk();
    var qsel = document.getElementById("stream-quality");
    if (qsel && ctl && ctl.preset && document.activeElement !== qsel) qsel.value = ctl.preset;
    if (controlOn && !wasControl) {
      sendFileJson({ type: "file", action: "list", root: filePanes.a.root, path: filePanes.a.path });
      if (fileSplitOn) sendFileJson({ type: "file", action: "list", root: filePanes.b.root, path: filePanes.b.path });
    }
    renderDisplays(ctl && ctl.displays, ctl && (ctl.display || ctl.input));
    fillWolMacs(ctl && ctl.macs);
    if (ctl && typeof ctl.publisher === "boolean") hostLive = ctl.publisher;
    syncHostPresence();
    if (nextAudio !== audioOn) {
      audioOn = nextAudio;
      if (ms) startMse();
    } else {
      audioOn = nextAudio;
    }
  }
  function layoutDisplayMap(devices, boxW, boxH) {
    var list = devices || [];
    if (!list.length) return [];
    var hasGeo = false;
    list.forEach(function (d) { if ((d.width || 0) > 0 && (d.height || 0) > 0) hasGeo = true; });
    if (!hasGeo) {
      return list.map(function (d, i) {
        var w = Math.max(8, boxW / list.length - 4);
        return { id: d.id, left: i * (w + 4), top: 2, width: w, height: boxH - 4, label: String(i + 1) };
      });
    }
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    list.forEach(function (d) {
      var x = d.x || 0, y = d.y || 0, w = d.width || 1, h = d.height || 1;
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
    });
    var spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
    var scale = Math.min((boxW - 4) / spanX, (boxH - 4) / spanY);
    return list.map(function (d, i) {
      var x = d.x || 0, y = d.y || 0, w = d.width || 1, h = d.height || 1;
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
  function applyDisplayThumbs(items) {
    var map = document.getElementById("display-map");
    if (!map || map.style.display === "none") return;
    (items || []).forEach(function (it) {
      if (!it || !it.id || !it.data) return;
      map.querySelectorAll(".mon").forEach(function (b) {
        if (b.dataset.id !== it.id || b.classList.contains("on")) return;
        var c = b.querySelector("canvas.mon-thumb");
        if (!c) return;
        var u8 = b64ToBytes(it.data);
        if (!u8 || typeof createImageBitmap !== "function") return;
        var seq = (Number(c.dataset.thumbSeq) || 0) + 1;
        c.dataset.thumbSeq = String(seq);
        createImageBitmap(new Blob([u8], { type: "image/jpeg" })).then(function (bmp) {
          if (c.dataset.thumbSeq !== String(seq) || b.classList.contains("on")) {
            if (bmp.close) bmp.close();
            return;
          }
          c.width = bmp.width; c.height = bmp.height;
          var ctx = c.getContext("2d");
          if (ctx) ctx.drawImage(bmp, 0, 0);
          if (bmp.close) bmp.close();
        }).catch(function () {});
      });
    });
  }
  function paintMapThumbs() {
    var map = document.getElementById("display-map");
    if (!map || map.style.display === "none") return;
    var dest = map.querySelector(".mon.on canvas.mon-thumb");
    if (!dest) return;
    var src = null;
    if (video && video.style.display !== "none" && video.videoWidth) src = video;
    else if (canvas && canvas.style.display !== "none" && canvas.width) src = canvas;
    if (!src) return;
    var w = src.videoWidth || src.width, h = src.videoHeight || src.height;
    if (!w || !h) return;
    if (dest.width !== w || dest.height !== h) { dest.width = w; dest.height = h; }
    var ctx = dest.getContext("2d");
    if (!ctx) return;
    try { ctx.drawImage(src, 0, 0, w, h); } catch (e) {}
  }
  function renderDisplays(list, current) {
    var wrap = document.getElementById("displays");
    var map = document.getElementById("display-map");
    var devices = list || [];
    if (wrap) {
      wrap.innerHTML = "";
      wrap.style.display = devices.length >= 2 ? "flex" : "none";
      devices.forEach(function (d, i) {
        var b = document.createElement("button");
        b.type = "button";
        b.textContent = d.name ? d.name.replace(/ — .*/, "") : ("Display " + (i + 1));
        if (d.id === current || (!current && d.main)) b.className = "on";
        b.addEventListener("click", function () {
          if (!controlOn || !ws || ws.readyState !== 1) return;
          try { ws.send(JSON.stringify({ type: "display", id: d.id })); } catch (e) {}
        });
        wrap.appendChild(b);
      });
    }
    if (!map) return;
    if (devices.length < 2) { map.style.display = "none"; map.innerHTML = ""; return; }
    map.style.display = "block";
    var idsKey = devices.map(function (d) { return d.id; }).join("|");
    if (map.dataset.idsKey === idsKey && map.querySelector(".mon-thumb")) {
      map.querySelectorAll(".mon").forEach(function (b) {
        b.classList.toggle("on", b.dataset.id === current);
      });
      return;
    }
    var prev = {};
    map.querySelectorAll(".mon").forEach(function (b) {
      var c = b.querySelector("canvas.mon-thumb");
      if (c && b.dataset.id) prev[b.dataset.id] = c;
    });
    map.innerHTML = "";
    map.dataset.idsKey = idsKey;
    layoutDisplayMap(devices, map.clientWidth || 220, map.clientHeight || 100).forEach(function (m) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "mon" + (m.id === current ? " on" : "");
      b.dataset.id = m.id;
      b.style.left = m.left + "px";
      b.style.top = m.top + "px";
      b.style.width = m.width + "px";
      b.style.height = m.height + "px";
      var c = document.createElement("canvas");
      c.className = "mon-thumb";
      var old = prev[m.id];
      if (old && old.width) {
        c.width = old.width; c.height = old.height;
        try { c.getContext("2d").drawImage(old, 0, 0); } catch (e) {}
      }
      b.appendChild(c);
      var lab = document.createElement("span");
      lab.className = "mon-label";
      lab.textContent = m.label;
      b.appendChild(lab);
      b.addEventListener("click", function () {
        if (!controlOn || !ws || ws.readyState !== 1) return;
        try { ws.send(JSON.stringify({ type: "display", id: m.id })); } catch (e) {}
      });
      map.appendChild(b);
    });
  }
  function handleText(text) {
    try {
      var msg = JSON.parse(text);
      if (msg && msg.type === "flags") {
        applyFlags({
          enabled: !!msg.control,
          ai_enabled: !!msg.ai,
          audio: !!msg.audio,
          voice: msg.voice,
          preset: msg.preset,
          display: msg.display,
          displays: msg.displays,
          macs: msg.macs,
          publisher: msg.publisher,
        });
        return;
      }
      if (msg && msg.type === "analysis") {
        renderAnalysis(msg.data);
        refreshLlm();
      }
      if (msg && msg.type === "clipboard") handleClipboardMsg(msg);
      if (msg && msg.type === "thumbs") applyDisplayThumbs(msg.items);
      if (msg && (msg.type === "chat" || msg.type === "chat-history")) handleChatMsg(msg);
      if (msg && msg.type === "file") handleFileMsg(msg);
    } catch (e) {}
  }

  function onBinary(type, payload) {
    if (type === TYPE_SNAP) return;
    if (type === TYPE_JPEG) { drawJpeg(payload); return; }
    if (type === TYPE_INIT || type === TYPE_FRAG) {
      if (type === TYPE_FRAG) {
        ackFrags += 1;
        ackBytes += payload.length + 1;
        lastFragAt = Date.now();
        if (ackFrags % 5 === 0) sendAck();
      }
      enqueue(type, payload);
      pump();
    }
  }

  var onBinHandler = onBinary;
  function openWs(onBin) {
    if (onBin) onBinHandler = onBin;
    var gen = ++wsGen;
    if (ws) {
      try { ws.onclose = null; ws.onmessage = null; } catch (e) {}
      try { if (ws._ping) clearInterval(ws._ping); } catch (e) {}
      try { ws.close(); } catch (e) {}
    }
    var sock = new WebSocket(wsUrl());
    ws = sock;
    sock.binaryType = "arraybuffer";
    sock.onopen = function () {
      if (gen !== wsGen) return;
      backoffMs = 500;
      lastFragAt = Date.now();
      if (hostLive === false) pill.textContent = "host offline";
      else if (hostLive) pill.textContent = jpegMode ? "live (jpeg)" : "live";
      else pill.textContent = "waiting for host";
      sock._ping = setInterval(function () {
        if (gen === wsGen && sock.readyState === 1) { try { sock.send("ping"); } catch (e) {} }
      }, 15000);
    };
    sock.onclose = function (ev) {
      if (gen !== wsGen) return; // stale socket must not resurrect
      if (sock._ping) { try { clearInterval(sock._ping); } catch (e) {} }
      if (ev && ev.code === 4401) {
        pill.textContent = "session expired";
        document.getElementById("gate").style.display = "";
        return;
      }
      pill.textContent = "reconnecting";
      if (reconnectTimer) return;
      var wait = backoffMs / 2 + Math.random() * (backoffMs / 2);
      backoffMs = Math.min(15000, backoffMs * 2);
      reconnectTimer = setTimeout(function () {
        reconnectTimer = null;
        if (gen === wsGen) openWs(onBinHandler);
      }, wait);
    };
    sock.onmessage = function (ev) {
      if (gen !== wsGen) return;
      if (typeof ev.data === "string") { handleText(ev.data); return; }
      var buf = new Uint8Array(ev.data);
      if (!buf.length) return;
      onBinHandler(buf[0], buf.subarray(1)); // view, not a copy
    };
  }

  function startJpeg() {
    jpegMode = true;
    video.style.display = "none";
    canvas.style.display = "block";
    openWs(function (type, payload) {
      if (type === TYPE_JPEG) drawJpeg(payload);
    });
  }

  function startMse() {
    if (!MS) {
      err.textContent = "This iPhone/iPad needs Safari 17.1+ (Managed Media Source) to play live H.264. Chrome on Android works. Or use the LAN page with encoder set to MJPEG.";
      pill.textContent = "unsupported";
      startJpeg();
      return;
    }
    var gen = ++playerGen;
    wsGen += 1; // invalidate the old socket's handlers before closing it
    if (ws) {
      try { ws.onclose = null; ws.onmessage = null; } catch (e) {}
      try { if (ws._ping) clearInterval(ws._ping); } catch (e) {}
      try { ws.close(); } catch (e) {}
      ws = null;
    }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
    pending = []; pendingBytes = 0; liveSeeked = false;
    haveInit = false; lastInitKey = ""; quotaRetried = false;
    try { video.playbackRate = 1; } catch (e) {}
    ms = new MS();
    jpegMode = false;
    video.style.display = "block";
    canvas.style.display = "none";
    if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch (e) {} objectUrl = null; }
    if (window.ManagedMediaSource && ms instanceof window.ManagedMediaSource) {
      video.srcObject = ms;
    } else {
      objectUrl = URL.createObjectURL(ms);
      video.src = objectUrl;
    }
    watchdog = setInterval(function () { watchdogTick(gen); }, 250);
    video.play().catch(function () { showTap(); });
    function onOpen() {
      var types = audioOn
        ? [
            'video/mp4; codecs="avc1.640033,mp4a.40.2"',
            'video/mp4; codecs="avc1.640028,mp4a.40.2"',
            'video/mp4; codecs="avc1.64001F,mp4a.40.2"',
            "video/mp4"
          ]
        : [
            'video/mp4; codecs="avc1.640033"',
            'video/mp4; codecs="avc1.640028"',
            'video/mp4; codecs="avc1.64001F"',
            'video/mp4; codecs="avc1.4D401F"',
            'video/mp4; codecs="avc1.42E01E"',
            "video/mp4"
          ];
      var type = types.find(function (t) { return isTypeSupported(MS, t); }) || (isTypeSupported(MS, "video/mp4") ? "video/mp4" : null);
      if (!type) {
        err.textContent = "H.264 not playable here. Try Safari 17.1+ or Chrome on Android.";
        startJpeg();
        return;
      }
      try {
        sb = ms.addSourceBuffer(type);
        try { sb.mode = "sequence"; } catch (e) {}
      } catch (e) {
        err.textContent = "SourceBuffer: " + e.message;
        startJpeg();
        return;
      }
      try { ms.duration = Infinity; } catch (e) {}
      sb.addEventListener("updateend", pump);
      sb.addEventListener("error", function () { if (gen === playerGen) startMse(); });
      openWs(onBinary);
    }
    ms.addEventListener("sourceopen", onOpen);
    ms.addEventListener("sourceended", function () {});
  }

  function apiPath(p) {
    return new URL(p, location.href).toString(); // cookie auth, no token in URL
  }
  function fmtTs(ts) {
    return String(ts || "").replace("T", " ").slice(0, 19);
  }
  function renderAnalysis(a) {
    if (!a) return;
    document.getElementById("summary").textContent = a.error
      ? ("error: " + a.error)
      : (a.summary || "No analysis yet.");
    var wrap = document.getElementById("qs");
    wrap.innerHTML = "";
    (a.questions || []).forEach(function (q) {
      var d = document.createElement("div");
      d.className = "qa";
      var qe = document.createElement("div"); qe.className = "q"; qe.textContent = q.question || "";
      var ae = document.createElement("div"); ae.className = "a"; ae.textContent = q.answer || "";
      var me = document.createElement("div"); me.className = "meta";
      me.textContent = (q.confidence != null ? q.confidence + "% · " : "") + (q.reasoning || "");
      d.append(qe, ae, me);
      wrap.appendChild(d);
    });
  }
  function renderHistory(items) {
    var hist = document.getElementById("history");
    hist.innerHTML = "";
    (items || []).slice(0, 12).forEach(function (a) {
      var li = document.createElement("li");
      li.textContent = fmtTs(a.ts) + " — " + (a.summary || a.error || "");
      hist.appendChild(li);
    });
  }
  function refreshLlm() {
    fetch(apiPath("/api/analysis")).then(function (r) { return r.json(); }).then(function (body) {
      var note = document.getElementById("llm-note");
      var st = body.llm || {};
      if (!st.configured) note.textContent = "Attach a DeepSeek key later: npx wrangler secret put DEEPSEEK_API_KEY — then analysis and Ask start automatically.";
      else if (!st.has_snapshot) note.textContent = "Waiting for a screenshot from the origin (~8s)…";
      else note.textContent = "DeepSeek " + (st.model || "") + (st.analyzing ? " — analyzing" : " — ready");
      if (body.last) renderAnalysis(body.last);
      renderHistory(body.history);
      applyFlags(body.control || {});
    }).catch(function () {});
  }
  document.getElementById("ask-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var q = document.getElementById("ask-input").value.trim();
    if (!q) return;
    var out = document.getElementById("ask-out");
    out.textContent = "asking…";
    fetch(apiPath("/api/ask"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: q }),
    }).then(function (r) { return r.json(); }).then(function (body) {
      if (body.error) {
        out.textContent = "error: " + body.error;
        return;
      }
      out.textContent = (body.answer || "") + " (" + (body.confidence || 0) + "%)";
      if (body.reasoning) out.textContent += " — " + body.reasoning;
    }).catch(function (err) { out.textContent = String(err); });
  });
  document.getElementById("analyze").addEventListener("click", function () {
    document.getElementById("llm-note").textContent = "analyzing…";
    fetch(apiPath("/api/analyze-now"), { method: "POST" }).then(function (r) { return r.json(); }).then(function (body) {
      if (body.error && !body.summary) document.getElementById("llm-note").textContent = body.error;
      else renderAnalysis(body);
      refreshLlm();
    }).catch(function () {});
  });
  document.getElementById("cu-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var task = document.getElementById("cu-task").value.trim();
    if (!task) return;
    var out = document.getElementById("cu-out");
    out.textContent = "running…";
    fetch(apiPath("/api/computer-use"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: task }),
    }).then(function (r) { return r.json().then(function (b) { return { status: r.status, b: b }; }); }).then(function (x) {
      if (x.status === 403) out.textContent = "host has AI control off";
      else if (x.b.error) out.textContent = "error: " + x.b.error;
      else out.textContent = "accepted";
    }).catch(function (err) { out.textContent = String(err); });
  });

  var unlocked = false;
  function unlockPlayer(sess, expires) {
    if (unlocked) return;
    unlocked = true;
    session = "";
    if (expires) pill.title = "session ~" + Math.round(expires / 3600) + "h";
    document.getElementById("gate").style.display = "none";
    pill.textContent = "connecting…";
    startMse();
    refreshLlm();
    setInterval(refreshLlm, 15000);
    (function loopMapThumbs() {
      paintMapThumbs();
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(loopMapThumbs);
      else setTimeout(loopMapThumbs, 33);
    })();
  }

  document.getElementById("pin-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var pin = (document.getElementById("pin").value || "").trim();
    err.textContent = "";
    fetch("/api/otp/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: pin }),
    }).then(function (r) { return r.json().then(function (b) { return { status: r.status, b: b }; }); }).then(function (x) {
      if (x.status !== 200 || !x.b.ok) {
        err.textContent = x.b.error || "bad PIN or password";
        pill.textContent = "bad PIN or password";
        return;
      }
      unlockPlayer("", x.b.expires_in_s);
    }).catch(function (ex) { err.textContent = String(ex); });
  });

  document.addEventListener("visibilitychange", function () {
    if (!unlocked) return;
    if (document.hidden) {
      pending = []; pendingBytes = 0; // never accumulate a stale backlog
    } else {
      haveInit = false; lastInitKey = ""; liveSeeked = false;
      openWs(onBinHandler); // fresh init + GOP at the live edge
      video.play().catch(function () {});
    }
  });
  window.addEventListener("online", function () {
    if (unlocked && (!ws || ws.readyState !== 1)) openWs(onBinHandler);
  });

  fetch("/api/analysis", { credentials: "include" }).then(function (r) {
    if (!r.ok) return;
    unlockPlayer("", 14400);
  }).catch(function () {});
})();
</script>
</body>
</html>
`;
