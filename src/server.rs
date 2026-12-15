//! HTTP + WebSocket origin.

use crate::capture::{enumerate_devices, Capture, Device};
use crate::chat;
use crate::computer_use::{self, ActionModel};
use crate::config::{self, Config};
use crate::files::{FolderZip, Inbox};
use crate::headers::stream_header_map;
use crate::hub::{Hub, KIND_MEDIA};
use crate::input::{self, FakeInjector, Injector};
use crate::otp::{hex_encode, Clock, OtpGate, RealClock, RedeemError, SESSION_TTL};
use crate::power::{self, FakePower, PowerGuard};
use crate::protocol::{TYPE_FRAG, TYPE_INIT, TYPE_JPEG};
use crate::publisher::Publisher;
use crate::record::Recorder;
use crate::voice::{self, FakeDuck, FakeVoice, MicDuck, VoiceSink};
use crate::ws::{
    accept_key, decode_client_frame, encode_frame, frame_header, FrameError, OP_BIN, OP_CLOSE,
    OP_PING, OP_PONG, OP_TEXT,
};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive};
use axum::response::{IntoResponse, Response, Sse};
use axum::routing::{get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::convert::Infallible;
use std::future::Future;
use std::io::Write;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn chat_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
use subtle::ConstantTimeEq;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio_stream::wrappers::{BroadcastStream, ReceiverStream};

struct ChanWrite {
    tx: mpsc::Sender<Result<Bytes, std::io::Error>>,
    buf: Vec<u8>,
}

impl ChanWrite {
    fn flush_buf(&mut self) -> std::io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let bytes = Bytes::from(std::mem::take(&mut self.buf));
        self.tx
            .blocking_send(Ok(bytes))
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed"))
    }
}

impl Write for ChanWrite {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(data);
        if self.buf.len() >= 64 * 1024 {
            self.flush_buf()?;
        }
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.flush_buf()
    }
}

fn zip_download_response(zip: FolderZip) -> Response {
    let disp = format!(
        "attachment; filename=\"{}\"",
        zip.download_name.replace('"', "")
    );
    let len = zip.size;
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(4);
    tokio::task::spawn_blocking(move || {
        let mut w = ChanWrite {
            tx: tx.clone(),
            buf: Vec::with_capacity(64 * 1024),
        };
        if let Err(err) = zip.write_to(&mut w) {
            let _ = tx.blocking_send(Err(std::io::Error::other(err)));
            return;
        }
        let _ = w.flush();
    });
    let mut res = Response::new(Body::from_stream(ReceiverStream::new(rx)));
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/zip"),
    );
    if let Ok(v) = HeaderValue::from_str(&disp) {
        res.headers_mut().insert(header::CONTENT_DISPOSITION, v);
    }
    if let Ok(v) = HeaderValue::from_str(&len.to_string()) {
        res.headers_mut().insert(header::CONTENT_LENGTH, v);
    }
    res
}

fn zip_err_response(e: String) -> Response {
    if e == "file not found" || e == "not a folder" {
        json_err(StatusCode::NOT_FOUND, "file not found")
    } else if e == "folder too large" {
        json_err(StatusCode::CONFLICT, "folder too large")
    } else if e == "file too large" {
        json_err(StatusCode::PAYLOAD_TOO_LARGE, "file too large")
    } else {
        json_err(StatusCode::BAD_REQUEST, &e)
    }
}

const INDEX: &str = include_str!("../web/index.html");
const APP_JS: &str = include_str!("../web/app.js");
const STYLE: &str = include_str!("../web/style.css");

pub struct App {
    pub cfg: Mutex<Config>,
    pub cfg_path: PathBuf,
    pub hub: Hub,
    pub capture: Capture,
    pub publisher: Publisher,
    pub started: Instant,
    pub events: tokio::sync::broadcast::Sender<String>,
    pub otp: OtpGate,
    pub injector: Arc<dyn Injector>,
    pub fake: FakeInjector,
    pub model: Mutex<Arc<dyn ActionModel>>,
    pub controller: Mutex<Option<String>>,
    pub ai_cancel: Arc<AtomicBool>,
    pub clip_tx: tokio::sync::broadcast::Sender<String>,
    pub files: Inbox,
    pub displays: Mutex<Vec<Device>>,
    pub last_clip: Mutex<String>,
    incoming_png: Mutex<Option<(usize, Vec<u8>)>>,
    pub chat_log: Mutex<Vec<String>>,
    pub recorder: Recorder,
    pub voice: Arc<dyn VoiceSink>,
    pub fake_voice: FakeVoice,
    pub duck: Arc<dyn MicDuck>,
    pub fake_duck: FakeDuck,
    last_voice: Mutex<Option<Instant>>,
    login_fails: Mutex<(u32, Option<Instant>)>,
    pub power: Arc<dyn PowerGuard>,
    pub fake_power: FakePower,
}

struct DisplaySwitchInjector {
    inner: Arc<dyn Injector>,
    app: Arc<App>,
    listing: Arc<Mutex<String>>,
}

struct FilesAwareModel {
    inner: Arc<dyn ActionModel>,
    listing: Arc<Mutex<String>>,
}

impl FilesAwareModel {
    fn with_files(&self, task: &str) -> String {
        let listing = self.listing.lock().clone();
        if listing.is_empty() {
            task.to_string()
        } else {
            format!("{task}\n[files]={listing}")
        }
    }
}

impl ActionModel for FilesAwareModel {
    fn kind(&self) -> &'static str {
        self.inner.kind()
    }
    fn plan(&self, task: &str, step: u32, jpeg: &[u8]) -> Vec<input::Action> {
        self.inner.plan(&self.with_files(task), step, jpeg)
    }
    fn plan_async<'a>(
        &'a self,
        task: &'a str,
        step: u32,
        jpeg: &'a [u8],
    ) -> Pin<Box<dyn Future<Output = Vec<input::Action>> + Send + 'a>> {
        let task = self.with_files(task);
        let inner = self.inner.clone();
        Box::pin(async move { inner.plan_async(&task, step, jpeg).await })
    }
}

impl Injector for DisplaySwitchInjector {
    fn apply(&self, action: &input::Action) {
        if let input::Action::Display { id } = action {
            self.app.select_display(id);
        }
        if let input::Action::File { name, data } = action {
            if let Ok(ent) = self.app.files.put_bytes(name, data) {
                self.app.offer_incoming_file(&ent.name);
            }
            return;
        }
        if let input::Action::FileManage { .. } = action {
            self.app.apply_ai_files(action, &self.listing);
            self.inner.apply(action);
            return;
        }
        self.inner.apply(action);
    }
    fn set_screen_size(&self, w: u32, h: u32) {
        self.inner.set_screen_size(w, h);
    }
    fn screen_size(&self) -> (u32, u32) {
        self.inner.screen_size()
    }
    fn set_display_rect(&self, x: i32, y: i32, w: u32, h: u32) {
        self.inner.set_display_rect(x, y, w, h);
    }
    fn display_rect(&self) -> (i32, i32, u32, u32) {
        self.inner.display_rect()
    }
    fn clipboard_set(&self, text: &str) {
        self.inner.clipboard_set(text);
    }
    fn clipboard_get(&self) -> Option<String> {
        self.inner.clipboard_get()
    }
    fn clipboard_set_png(&self, png: &[u8]) {
        self.inner.clipboard_set_png(png);
    }
    fn clipboard_get_png(&self) -> Option<Vec<u8>> {
        self.inner.clipboard_get_png()
    }
    fn clipboard_get_files(&self) -> Vec<std::path::PathBuf> {
        self.inner.clipboard_get_files()
    }
    fn clipboard_set_files(&self, paths: &[std::path::PathBuf]) {
        self.inner.clipboard_set_files(paths);
    }
    fn set_block_local(&self, on: bool) {
        self.inner.set_block_local(on);
    }
    fn set_blank_screen(&self, on: bool) {
        self.inner.set_blank_screen(on);
    }
    fn take_local_unlock(&self) -> bool {
        self.inner.take_local_unlock()
    }
}

impl App {
    pub fn new(cfg: Config, cfg_path: PathBuf) -> Arc<Self> {
        let model = computer_use::production_model(&cfg.llm);
        Self::build(
            cfg,
            cfg_path,
            Arc::new(RealClock),
            input::production_injector(),
            FakeInjector::new(),
            model,
            voice::production_voice(),
            FakeVoice::new(),
            voice::production_duck(),
            FakeDuck::new(),
            power::production_power(),
            FakePower::new(),
        )
    }

    pub fn new_for_test(
        cfg: Config,
        cfg_path: PathBuf,
        clock: Arc<dyn Clock>,
        fake: FakeInjector,
        model: Arc<dyn ActionModel>,
    ) -> Arc<Self> {
        let fv = FakeVoice::new();
        let fd = FakeDuck::new();
        let fp = FakePower::new();
        Self::build(
            cfg,
            cfg_path,
            clock,
            Arc::new(fake.clone()),
            fake,
            model,
            Arc::new(fv.clone()),
            fv,
            Arc::new(fd.clone()),
            fd,
            Arc::new(fp.clone()),
            fp,
        )
    }

    // Real and fake implementations for each subsystem; the shape is fixed
    // by `new`/`new_for_test`, and a parameter struct would add indirection
    // for a constructor called exactly twice.
    #[allow(clippy::too_many_arguments)]
    fn build(
        cfg: Config,
        cfg_path: PathBuf,
        clock: Arc<dyn Clock>,
        injector: Arc<dyn Injector>,
        fake: FakeInjector,
        model: Arc<dyn ActionModel>,
        voice: Arc<dyn VoiceSink>,
        fake_voice: FakeVoice,
        duck: Arc<dyn MicDuck>,
        fake_duck: FakeDuck,
        power: Arc<dyn PowerGuard>,
        fake_power: FakePower,
    ) -> Arc<Self> {
        let hub = Hub::new();
        let capture = Capture::new(hub.clone());
        let (inbound_tx, inbound_rx) = mpsc::channel::<String>(256);
        let publisher = Publisher::new(hub.clone(), cfg.clone(), inbound_tx);
        let (events, _) = tokio::sync::broadcast::channel(128);
        let (clip_tx, _) = tokio::sync::broadcast::channel(512);
        let inbox_dir = cfg_path
            .parent()
            .map(|p| p.join("inbox"))
            .unwrap_or_else(|| PathBuf::from("inbox"));
        let rec_dir = cfg_path
            .parent()
            .map(|p| p.join("recordings"))
            .unwrap_or_else(|| PathBuf::from("recordings"));
        let unattended = if cfg.access.unattended {
            cfg.access.password_hash.clone()
        } else {
            String::new()
        };
        let app = Arc::new(Self {
            cfg: Mutex::new(cfg),
            cfg_path,
            hub,
            capture,
            publisher,
            started: Instant::now(),
            events,
            otp: OtpGate::new(clock),
            injector,
            fake,
            model: Mutex::new(model),
            controller: Mutex::new(None),
            ai_cancel: Arc::new(AtomicBool::new(false)),
            clip_tx,
            files: Inbox::new(inbox_dir),
            displays: Mutex::new(enumerate_devices()),
            last_clip: Mutex::new(String::new()),
            incoming_png: Mutex::new(None),
            chat_log: Mutex::new(Vec::new()),
            recorder: Recorder::new(rec_dir),
            voice,
            fake_voice,
            duck,
            fake_duck,
            last_voice: Mutex::new(None),
            login_fails: Mutex::new((0, None)),
            power,
            fake_power,
        });
        app.otp.set_unattended(unattended);
        app.sync_session_privacy();
        let rec = app.recorder.clone();
        let rec_hub = app.hub.clone();
        tokio::spawn(async move {
            let sub = rec_hub.subscribe_kinds(48, KIND_MEDIA);
            loop {
                let Some(m) = sub.recv().await else { break };
                rec.write_unit(m.kind, &m.data);
            }
        });
        let app2 = app.clone();
        tokio::spawn(async move {
            let mut rx = inbound_rx;
            while let Some(msg) = rx.recv().await {
                app2.handle_inbound_json(&msg);
            }
        });
        app
    }

    pub fn set_model(&self, model: Arc<dyn ActionModel>) {
        *self.model.lock() = model;
    }

    pub fn refresh_displays(&self) -> Vec<Device> {
        let devices = enumerate_devices();
        *self.displays.lock() = devices.clone();
        devices
    }

    pub fn apply_quality(self: &Arc<Self>, preset: &str) {
        let mut cfg = self.cfg.lock().clone();
        if !config::apply_quality_preset(&mut cfg, preset) {
            return;
        }
        *self.cfg.lock() = cfg.clone();
        self.capture.restart(cfg);
        self.push_otp_wire();
        self.bump_status();
    }

    pub fn apply_display(&self, input: &str) {
        let devices = self.refresh_displays();
        let infos: Vec<input::DisplayInfo> = devices.iter().map(Device::as_info).collect();
        if let Some(d) = input::pick_display(input, &infos) {
            self.injector.set_display_rect(d.x, d.y, d.width, d.height);
        }
    }

    pub fn select_display(self: &Arc<Self>, id: &str) {
        let id = id.trim();
        if id.is_empty() {
            return;
        }
        let mut cfg = self.cfg.lock().clone();
        if cfg.capture.input == id {
            self.apply_display(id);
            self.push_otp_wire();
            return;
        }
        cfg.capture.input = id.to_string();
        let _ = config::save(&cfg, &self.cfg_path);
        *self.cfg.lock() = cfg.clone();
        self.apply_display(id);
        self.capture.restart(cfg);
        self.push_otp_wire();
    }

    pub fn push_otp_wire(&self) {
        let unattended = self.otp.unattended_hash();
        // Verifiers sent to the Worker are HMACs keyed by STREAM_TOKEN so
        // a leaked verifier cannot be brute-forced over the PIN space.
        // Deploy the Worker first: it accepts both, then prefers HMAC.
        let key = {
            let cfg = self.cfg.lock();
            let from_url = config::url_token(&cfg.cloudflare.publish_url);
            if !from_url.is_empty() {
                from_url
            } else {
                cfg.token.clone()
            }
        };
        let (hash, exp) = self.otp.wire_payload().unwrap_or_default();
        if !hash.is_empty() || !unattended.is_empty() {
            let wire = if key.is_empty() {
                json!({"type": "otp", "hash": hash, "exp": exp, "unattended": unattended})
            } else {
                json!({
                    "type": "otp",
                    "hash": "",
                    "exp": exp,
                    "unattended": "",
                    "pin_hmac": if hash.is_empty() { String::new() } else { crate::otp::hmac_sha256_hex(&key, &hash) },
                    "unattended_hmac": if unattended.is_empty() { String::new() } else { crate::otp::hmac_sha256_hex(&key, &unattended) },
                })
            };
            self.publisher.push_wire(wire.to_string());
        }
        let cfg = self.cfg.lock().clone();
        let audio = crate::encoder::capture_wants_audio(&cfg, crate::encoder::sysname());
        let devices = self.displays.lock().clone();
        self.publisher.push_wire(
            json!({
                "type": "flags",
                "control": cfg.control.enabled,
                "ai": cfg.control.ai_enabled,
                "audio": audio,
                "voice": cfg.control.voice,
                "display": cfg.capture.input,
                "displays": devices,
                "preset": config::quality_preset(&cfg),
                "bitrate_kbps": cfg.encoder.bitrate_kbps,
                "scale": cfg.capture.scale,
                "macs": crate::wol::list_macs(),
            })
            .to_string(),
        );
    }

    pub fn handle_inbound_json(self: &Arc<Self>, msg: &str) {
        let v: Value = match serde_json::from_str(msg) {
            Ok(v) => v,
            Err(_) => return,
        };
        let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match ty {
            "control" => {
                if !self.cfg.lock().control.enabled {
                    return;
                }
                let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
                if !self.take_controller(sess) {
                    return;
                }
                if let Some(maybe) = self.ingest_clip_png(&v) {
                    if let Some(png) = maybe {
                        let a = input::Action::ClipboardPng { png };
                        self.injector.apply(&a);
                        self.fanout_clipboard_action(&a);
                    }
                    return;
                }
                if let Some(a) = input::parse_control_json(&v) {
                    self.injector.apply(&a);
                    self.fanout_clipboard_action(&a);
                    if a.requests_clipboard_read() {
                        self.spawn_clipboard_push();
                    }
                }
            }
            "computer-use" => {
                if !self.cfg.lock().control.ai_enabled {
                    return;
                }
                let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
                if !self.controller_ok(sess) {
                    return;
                }
                let task: String = v
                    .get("task")
                    .and_then(|t| t.as_str())
                    .unwrap_or("")
                    .chars()
                    .take(8000)
                    .collect();
                let app = self.clone();
                tokio::spawn(async move {
                    let _ = app.run_computer_use(&task).await;
                });
            }
            "file" => {
                if !self.cfg.lock().control.enabled {
                    return;
                }
                let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
                if !self.controller_ok(sess) {
                    return;
                }
                let action = v.get("action").and_then(|a| a.as_str()).unwrap_or("");
                if action == "get" {
                    let names = crate::files::names_from_value(&v);
                    let root = v.get("root").and_then(|n| n.as_str()).unwrap_or("inbox");
                    let path = v.get("path").and_then(|n| n.as_str()).unwrap_or("");
                    if let Err(e) = self.files.emit_blob_names_at(root, path, &names, |msg| {
                        self.publisher.push_wire(msg.clone());
                        let _ = self.clip_tx.send(msg);
                    }) {
                        let err = json!({"type":"file","action":"error","error":e}).to_string();
                        self.publisher.push_wire(err.clone());
                        let _ = self.clip_tx.send(err);
                    }
                    return;
                }
                for msg in self.files.handle_message(&v) {
                    self.fanout_file_ok(&msg);
                    self.publisher.push_wire(msg.clone());
                    let _ = self.clip_tx.send(msg);
                }
            }
            "display" => {
                if !self.cfg.lock().control.enabled {
                    return;
                }
                let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
                if !self.controller_ok(sess) {
                    return;
                }
                let id = v
                    .get("id")
                    .and_then(|s| s.as_str())
                    .or_else(|| v.get("input").and_then(|s| s.as_str()))
                    .unwrap_or("");
                self.select_display(id);
            }
            "revoke" => {
                let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
                if self.controller_ok(sess) {
                    self.end_remote_session();
                }
            }
            "quality" => {
                // Retuning the encoder restarts capture for everyone:
                // host, or the current controller with control enabled.
                let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
                if !sess.is_empty() && !self.cfg.lock().control.enabled {
                    return;
                }
                if !self.controller_ok(sess) {
                    return;
                }
                let preset = v.get("preset").and_then(|s| s.as_str()).unwrap_or("");
                self.apply_quality(preset);
            }
            "voice" => {
                if !self.cfg.lock().control.voice {
                    return;
                }
                let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
                if !self.controller_ok(sess) {
                    return;
                }
                let b64 = v
                    .get("pcm")
                    .or_else(|| v.get("data"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let Ok(raw) = crate::files::decode_b64(b64) else {
                    return;
                };
                let Some(pcm) = voice::accept_pcm(raw) else {
                    return;
                };
                let rate = v.get("rate").and_then(|r| r.as_u64()).unwrap_or(0) as u32;
                if voice::should_duck_mic(self.cfg.lock().capture.audio) {
                    self.duck.set_ducked(true);
                    *self.last_voice.lock() = Some(Instant::now());
                }
                self.voice.play_pcm(&pcm, voice::clamp_rate(rate));
            }
            "chat" => {
                self.handle_chat(&v);
            }
            _ => {}
        }
    }

    fn handle_chat(&self, v: &Value) {
        let text = chat::clamp_chat(v.get("text").and_then(|t| t.as_str()).unwrap_or(""));
        if text.is_empty() {
            return;
        }
        let claimed = v.get("from").and_then(|s| s.as_str());
        let sess = v.get("session").and_then(|s| s.as_str()).unwrap_or("");
        let from = chat::chat_from(claimed, sess);
        let relay = !chat::already_attributed(claimed);
        let ts = v
            .get("ts")
            .and_then(|t| t.as_u64())
            .unwrap_or_else(chat_now_ms);
        let msg = chat::chat_json(&text, from, ts);
        {
            let mut log = self.chat_log.lock();
            chat::push_history(&mut log, msg.clone());
        }
        let _ = self.clip_tx.send(msg.clone());
        if relay {
            self.publisher.push_wire(msg);
        }
    }

    /// Phased PNG clipboard (`phase` begin/chunk/end). `None` = not this protocol;
    /// `Some(None)` = consumed but incomplete; `Some(Some(png))` = ready.
    fn ingest_clip_png(&self, v: &Value) -> Option<Option<Vec<u8>>> {
        if v.get("action").and_then(|a| a.as_str()) != Some("clipboard") {
            return None;
        }
        let mime = v.get("mime").and_then(|m| m.as_str()).unwrap_or("");
        if !mime.contains("png") {
            return None;
        }
        let phase = v.get("phase").and_then(|p| p.as_str()).unwrap_or("");
        if phase.is_empty() {
            return None;
        }
        match phase {
            "begin" => {
                let size = v.get("size").and_then(|n| n.as_u64()).unwrap_or(0) as usize;
                if !input::png_fits(size) {
                    *self.incoming_png.lock() = None;
                } else {
                    *self.incoming_png.lock() =
                        Some((size, Vec::with_capacity(size.min(1024 * 1024))));
                }
                Some(None)
            }
            "chunk" => {
                let data = v.get("data").and_then(|d| d.as_str()).unwrap_or("");
                let bytes = crate::files::decode_b64(data).ok();
                let mut g = self.incoming_png.lock();
                match (bytes, g.as_mut()) {
                    (Some(b), Some((size, buf))) => {
                        if buf.len().saturating_add(b.len()) > *size
                            || !input::png_fits(buf.len().saturating_add(b.len()))
                        {
                            *g = None;
                        } else {
                            buf.extend_from_slice(&b);
                        }
                    }
                    _ => *g = None,
                }
                Some(None)
            }
            "end" => {
                let ready = self.incoming_png.lock().take().and_then(|(size, buf)| {
                    if buf.len() == size {
                        input::accept_png(buf)
                    } else {
                        None
                    }
                });
                Some(ready)
            }
            _ => Some(None),
        }
    }

    fn fanout_clipboard_action(&self, action: &input::Action) {
        match action {
            input::Action::Clipboard { text } | input::Action::Paste { text } => {
                self.push_clipboard_text(text);
            }
            input::Action::ClipboardPng { png } => {
                self.push_clipboard_png(png);
            }
            _ => {}
        }
    }

    fn push_clipboard_text(&self, text: &str) -> bool {
        if text.is_empty() {
            return false;
        }
        {
            let mut last = self.last_clip.lock();
            if *last == text {
                return false;
            }
            *last = text.to_string();
        }
        let msg = json!({"type": "clipboard", "text": text}).to_string();
        self.publisher.push_wire(msg.clone());
        let _ = self.clip_tx.send(msg);
        true
    }

    fn push_clipboard_png(&self, png: &[u8]) -> bool {
        if !input::is_png(png) || !input::png_fits(png.len()) {
            return false;
        }
        let key = format!("png:{}", hex_encode(&Sha256::digest(png)));
        {
            let mut last = self.last_clip.lock();
            if *last == key {
                return false;
            }
            *last = key;
        }
        if png.len() <= crate::files::MAX_CHUNK {
            let msg = json!({
                "type": "clipboard",
                "mime": "image/png",
                "data": crate::files::encode_b64(png)
            })
            .to_string();
            self.publisher.push_wire(msg.clone());
            let _ = self.clip_tx.send(msg);
            return true;
        }
        let begin = json!({
            "type": "clipboard",
            "mime": "image/png",
            "action": "begin",
            "size": png.len()
        })
        .to_string();
        self.publisher.push_wire(begin.clone());
        let _ = self.clip_tx.send(begin);
        for part in png.chunks(crate::files::MAX_CHUNK) {
            let msg = json!({
                "type": "clipboard",
                "mime": "image/png",
                "action": "chunk",
                "data": crate::files::encode_b64(part)
            })
            .to_string();
            self.publisher.push_wire(msg.clone());
            let _ = self.clip_tx.send(msg);
        }
        let end = json!({
            "type": "clipboard",
            "mime": "image/png",
            "action": "end"
        })
        .to_string();
        self.publisher.push_wire(end.clone());
        let _ = self.clip_tx.send(end);
        true
    }

    /// Push host pasteboard to watchers when it changes. No-op if control is off.
    pub fn poll_clipboard(&self) -> bool {
        if !self.cfg.lock().control.enabled || self.controller.lock().is_none() {
            // No remote session: do not read the host clipboard at all.
            return false;
        }
        let files = self.injector.clipboard_get_files();
        if !files.is_empty() && self.push_clipboard_files(&files) {
            return true;
        }
        if let Some(png) = self.injector.clipboard_get_png() {
            if self.push_clipboard_png(&png) {
                return true;
            }
        }
        match self.injector.clipboard_get() {
            Some(text) => self.push_clipboard_text(&text),
            None => false,
        }
    }

    fn push_clipboard_files(&self, paths: &[std::path::PathBuf]) -> bool {
        let key = input::file_clip_key(paths);
        if key == "files:" {
            return false;
        }
        {
            let mut last = self.last_clip.lock();
            if *last == key {
                return false;
            }
            *last = key;
        }
        let mut any = false;
        for p in paths.iter().take(input::CLIP_FILES_MAX) {
            if let Ok(ent) = self.files.import_path(p) {
                any = true;
                let msg = json!({
                    "type": "file",
                    "action": "ok",
                    "name": ent.name,
                    "size": ent.size,
                    "offer": true
                })
                .to_string();
                self.publisher.push_wire(msg.clone());
                let _ = self.clip_tx.send(msg);
            }
        }
        if any {
            let list = self.files.list_json();
            self.publisher.push_wire(list.clone());
            let _ = self.clip_tx.send(list);
        }
        any
    }

    /// Put a just-received inbox file on the Desktop (when not a temp path)
    /// and on the host pasteboard as a Finder file so Cmd-V still works.
    pub fn offer_incoming_file(&self, name: &str) {
        self.offer_incoming_file_at("inbox", "", name);
    }

    pub fn offer_incoming_file_at(&self, root: &str, rel: &str, name: &str) {
        let Ok((path, _)) = self.files.readable_path_at(root, rel, name) else {
            return;
        };
        let inbox_root = crate::files::normalize_root(root) == Some("inbox")
            && crate::files::sanitize_rel(rel)
                .unwrap_or_default()
                .is_empty();
        let dest = if inbox_root {
            crate::files::deliver_to_desktop(&path).unwrap_or(path)
        } else {
            path
        };
        let paths = vec![dest];
        *self.last_clip.lock() = input::file_clip_key(&paths);
        self.injector.clipboard_set_files(&paths);
    }

    fn apply_ai_files(&self, action: &input::Action, listing: &Mutex<String>) {
        let input::Action::FileManage {
            op,
            name,
            names,
            root,
            path,
            to,
            to_root,
            to_path,
        } = action
        else {
            return;
        };
        let mut v = json!({
            "action": op,
            "name": name,
            "root": root,
            "path": path,
        });
        if !names.is_empty() {
            v["names"] = json!(names);
        }
        if !to.is_empty() {
            v["to"] = json!(to);
        }
        if !to_root.is_empty() {
            v["toRoot"] = json!(to_root);
        }
        if !to_path.is_empty() {
            v["toPath"] = json!(to_path);
        }
        let replies = self.files.handle_message(&v);
        // Same JSON the Files panel sees: action result, listing, or error.
        if !replies.is_empty() {
            *listing.lock() = if replies.len() == 1 {
                replies[0].clone()
            } else {
                format!("[{}]", replies.join(","))
            };
        }
        for msg in replies {
            self.fanout_file_ok(&msg);
            self.publisher.push_wire(msg.clone());
            let _ = self.clip_tx.send(msg);
        }
    }

    fn fanout_file_ok(&self, msg: &str) {
        if let Ok(v) = serde_json::from_str::<Value>(msg) {
            if v.get("type").and_then(|t| t.as_str()) == Some("file")
                && v.get("action").and_then(|a| a.as_str()) == Some("ok")
            {
                if let Some(name) = v.get("name").and_then(|n| n.as_str()) {
                    let root = v.get("root").and_then(|n| n.as_str()).unwrap_or("inbox");
                    let path = v.get("path").and_then(|n| n.as_str()).unwrap_or("");
                    self.offer_incoming_file_at(root, path, name);
                }
            }
        }
    }

    fn spawn_clipboard_push(self: &Arc<Self>) {
        let app = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let _ = app.poll_clipboard();
        });
    }

    /// Empty session is the host/local UI. A remote session may only drive
    /// file/display/voice/quality when it is (or there is no) controller.
    fn controller_ok(&self, session: &str) -> bool {
        if session.is_empty() {
            return true;
        }
        match self.controller.lock().as_deref() {
            None => true,
            Some(cur) => cur == session,
        }
    }

    fn take_controller(&self, session: &str) -> bool {
        let mut g = self.controller.lock();
        let was_none = g.is_none();
        let ok = match g.as_deref() {
            None => {
                *g = Some(if session.is_empty() {
                    "anon".into()
                } else {
                    session.to_string()
                });
                true
            }
            Some(cur) if cur == session || (session.is_empty() && cur == "anon") => true,
            Some(_) => false,
        };
        drop(g);
        if ok && was_none {
            self.sync_session_privacy();
            self.maybe_start_recording();
            self.bump_status();
        }
        ok
    }

    fn maybe_start_recording(&self) {
        if !self.cfg.lock().control.record_sessions {
            return;
        }
        let init = self.hub.init_segment();
        if let Err(e) = self.recorder.start(init.as_deref()) {
            tracing::warn!("session record: {e}");
        }
    }

    fn sync_session_privacy(&self) {
        let (block, blank, driving) = {
            let cfg = self.cfg.lock();
            let driving = self.controller.lock().is_some();
            (
                cfg.control.block_local && driving,
                cfg.control.blank_screen && driving,
                driving,
            )
        };
        self.injector.set_block_local(block);
        self.injector.set_blank_screen(blank);
        let keep = {
            let cfg = self.cfg.lock();
            power::should_keep_awake(
                cfg.control.keep_awake,
                cfg.control.enabled,
                cfg.access.unattended,
                driving,
            )
        };
        self.power.set_keep_awake(keep);
    }

    fn bump_status(&self) {
        let _ = self.events.send(sse_pack("status", &self.status_json()));
    }

    pub fn release_controller(&self) {
        self.end_session(false);
    }

    /// Watcher hung up or host pressed End — optionally lock the Mac.
    pub fn end_remote_session(&self) {
        self.end_session(true);
    }

    fn end_session(&self, lock: bool) {
        let had = {
            let mut g = self.controller.lock();
            let had = g.is_some();
            *g = None;
            had
        };
        if had {
            self.recorder.stop();
        }
        self.sync_session_privacy();
        self.bump_status();
        if lock && had && self.cfg.lock().control.lock_on_end {
            self.lock_screen();
        }
    }

    fn lock_screen(&self) {
        self.injector.apply(&input::Action::Key {
            key: "q".into(),
            down: None,
            modifiers: vec!["Control".into(), "Meta".into()],
        });
    }

    fn release_if_controller(&self, session: &str) {
        let cur = self.controller.lock().clone();
        let mine = match (cur.as_deref(), session) {
            (Some("anon"), "") => true,
            (Some(c), s) => c == s,
            (None, _) => false,
        };
        if mine {
            self.end_remote_session();
        }
    }

    pub async fn run_computer_use(self: &Arc<Self>, task: &str) -> Vec<input::Action> {
        if !self.cfg.lock().control.ai_enabled {
            return Vec::new();
        }
        self.ai_cancel.store(false, Ordering::SeqCst);
        let model = self.model.lock().clone();
        let hub = self.hub.clone();
        let injector = self.injector.clone();
        let catalog = serde_json::to_string(&*self.displays.lock()).unwrap_or_else(|_| "[]".into());
        let task = format!("{task}\n[displays]={catalog}");
        let listing = Arc::new(Mutex::new(String::new()));
        let hook = DisplaySwitchInjector {
            inner: injector,
            app: self.clone(),
            listing: listing.clone(),
        };
        let model = Arc::new(FilesAwareModel {
            inner: model,
            listing,
        });
        computer_use::run_task_async(
            &task,
            model.as_ref(),
            &hook,
            || computer_use::grab_jpeg(&hub),
            computer_use::MAX_STEPS,
            &self.ai_cancel,
        )
        .await
    }

    pub fn cancel_computer_use(&self) {
        self.ai_cancel.store(true, Ordering::SeqCst);
        self.release_controller();
    }

    fn maybe_unduck_mic(&self) {
        let stale = matches!(
            *self.last_voice.lock(),
            Some(t) if t.elapsed() >= voice::MIC_DUCK_HOLD
        );
        if stale {
            *self.last_voice.lock() = None;
            self.duck.set_ducked(false);
        }
    }

    /// Lid-open / wake: recapture and republish immediately instead of waiting for a stall.
    fn handle_system_wake(&self) {
        let age = self.hub.last_media_age_s().unwrap_or(99.0);
        if age < 3.0 {
            return;
        }
        tracing::info!("system wake: restarting capture and publisher");
        let cfg = self.cfg.lock().clone();
        self.capture.restart(cfg.clone());
        self.publisher.set_config(cfg);
        self.publisher.start();
        self.bump_status();
    }

    pub fn start_background(self: &Arc<Self>) {
        let cfg = self.cfg.lock().clone();
        self.capture.start(cfg.clone());
        self.apply_display(&cfg.capture.input);
        let _ = self.otp.ensure_current();
        self.push_otp_wire();
        self.publisher.start();
        crate::snapshot::spawn(self.hub.clone());
        let app = self.clone();
        crate::thumbs::spawn_live(
            move || crate::capture::resolve_input(&app.cfg.lock().capture.input),
            {
                let app = self.clone();
                move |msg: String| {
                    app.publisher.push_wire(msg.clone());
                    let _ = app.clip_tx.send(msg);
                }
            },
        );
        let app = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                if app.events.receiver_count() > 0 {
                    let _ = app.events.send(sse_pack("status", &app.status_json()));
                }
            }
        });
        let app = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                let before = app.otp.current_pin().map(|p| p.hash);
                let st = app.otp.ensure_current();
                if before.as_ref() != Some(&st.hash) {
                    app.push_otp_wire();
                }
            }
        });
        let app = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(400)).await;
                if app.injector.take_local_unlock() {
                    app.release_controller();
                }
                if app.power.take_wake() {
                    app.handle_system_wake();
                }
                app.maybe_unduck_mic();
                let _ = app.poll_clipboard();
            }
        });
    }

    pub fn router(self: Arc<Self>) -> Router {
        Router::new()
            .route("/", get(ui_index))
            .route("/app.js", get(ui_js))
            .route("/style.css", get(ui_css))
            .route("/stream.ws", get(stream_ws))
            .route("/stream.mp4", get(stream_mp4))
            .route("/stream.mjpeg", get(stream_mjpeg))
            .route("/api/status", get(api_status))
            .route("/api/config", get(api_config_get).post(api_config_post))
            .route("/api/events", get(api_events))
            .route("/api/capture-devices", get(api_devices))
            .route("/api/analysis", get(api_analysis))
            .route("/api/ask", post(api_ask))
            .route("/api/analyze-now", post(api_analyze))
            .route("/api/quality", get(api_quality))
            .route("/api/quality-check", post(api_quality_check))
            .route("/api/otp", get(api_otp_get).post(api_otp_mint))
            .route("/api/otp/redeem", post(api_otp_redeem))
            .route("/api/login", post(api_login))
            .route("/api/computer-use", post(api_computer_use))
            .route("/api/computer-use/cancel", post(api_computer_use_cancel))
            .route("/api/control/release", post(api_control_release))
            .route("/api/files/mkdir", post(api_files_mkdir))
            .route("/api/files/rename", post(api_files_rename))
            .route("/api/files/copy", post(api_files_copy))
            .route("/api/files/move", post(api_files_move))
            .route(
                "/api/files",
                get(api_files_list)
                    .post(api_files_put)
                    .delete(api_files_delete),
            )
            .route("/api/files/download", get(api_files_download))
            .route("/api/recordings", get(api_recordings_list))
            .route("/api/recordings/download", get(api_recordings_download))
            .route("/api/permissions/open", post(api_permissions_open))
            .route("/api/wol", post(api_wol))
            .with_state(self)
    }

    pub fn status_json(&self) -> Value {
        let cfg = self.cfg.lock().clone();
        let cap = self.capture.status();
        let (w, h) = self.hub.size();
        let width = if cap.width > 0 { cap.width } else { w };
        let height = if cap.height > 0 { cap.height } else { h };
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "uptime_s": self.started.elapsed().as_secs_f64(),
            "capture": {
                "input": if cap.input.is_empty() { cfg.capture.input.clone() } else { cap.input },
                "displays": self.displays.lock().clone(),
                "width": width,
                "height": height,
                "audio": crate::encoder::capture_wants_audio(&cfg, crate::encoder::sysname()),
                "fps_target": cfg.capture.fps,
                "fps_actual": self.hub.fps() * cap.frames_per_fragment as f64,
                "running": cap.running,
                "error": cap.error,
                "last_media_age_s": self.hub.last_media_age_s(),
            },
            "stream": {
                "mode": cfg.encoder.mode,
                "clients": self.hub.clients(),
                "bitrate_kbps": cfg.encoder.bitrate_kbps,
                "preset": config::quality_preset(&cfg),
                "jpeg_quality": cfg.capture.jpeg_quality,
                "scale": cfg.capture.scale,
                "gop_frames": cfg.encoder.gop_frames,
                "transport": "websocket",
            },
            "llm": {
                "enabled": cfg.llm.enabled,
                "model": cfg.llm.model,
                "interval_sec": cfg.llm.interval_sec,
                "last_run_at": "",
                "last_error": "",
                "active": false,
            },
            "quality": {
                "last_check_at": "",
                "score": 0,
                "sharpness": 0,
                "readability": 0,
                "ocr_confidence": null,
                "ocr_words": 0,
                "ok": false,
                "error": "",
            },
            "control": {
                "enabled": cfg.control.enabled,
                "ai_enabled": cfg.control.ai_enabled,
                "controller": self.controller.lock().is_some(),
                "block_local": cfg.control.block_local,
                "blank_screen": cfg.control.blank_screen,
                "lock_on_end": cfg.control.lock_on_end,
                "record_sessions": cfg.control.record_sessions,
                "recording": self.recorder.is_active(),
                "voice": cfg.control.voice,
                "ducking_mic": self.duck.is_ducked(),
                "keep_awake": cfg.control.keep_awake,
                "keeping_awake": self.power.is_awake(),
                "blocking": cfg.control.block_local && self.controller.lock().is_some(),
                "blanking": cfg.control.blank_screen && self.controller.lock().is_some(),
                "files": self.files.list().len(),
            },
            "otp": {
                "has_pin": self.otp.current_pin().is_some(),
            },
            "access": {
                "unattended": cfg.access.unattended,
                "password_set": cfg.access.password_hash.len() == 64,
            },
            "permissions": {
                "screen": crate::perm::screen_ok() || cap.width > 0,
                "accessibility": crate::perm::accessibility_ok(),
                "input": crate::perm::input_ok(),
            },
            "wol": {
                "macs": crate::wol::list_macs(),
            }
        })
    }
}

fn sse_pack(name: &str, data: &Value) -> String {
    format!("event: {name}\ndata: {data}\n\n")
}

pub fn token_ok(given: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return true;
    }
    let a = Sha256::digest(given.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    a.ct_eq(&b).into()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode_cookie(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn cookie_named(headers: &HeaderMap, name: &str) -> String {
    let Some(c) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) else {
        return String::new();
    };
    let prefix = format!("{name}=");
    for part in c.split(';') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix(&prefix) {
            return percent_decode(v);
        }
    }
    String::new()
}

fn request_token(headers: &HeaderMap, query: &str) -> String {
    if let Some(a) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(rest) = a.strip_prefix("Bearer ") {
            let rest = rest.trim();
            if !rest.is_empty() {
                return rest.to_string();
            }
        }
    }
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if k == "token" && !v.is_empty() {
            return v.into_owned();
        }
    }
    cookie_named(headers, "streamaid_token")
}

fn is_public(path: &str) -> bool {
    matches!(
        path,
        "/" | "/app.js" | "/style.css" | "/api/otp/redeem" | "/api/login"
    )
}

/// DNS-rebinding defense: a web page the host visits can resolve its own
/// domain to 127.0.0.1 and POST to this origin. Browsers send that domain
/// as Host, so only IP literals, localhost, the configured bind host, and
/// the configured Cloudflare watch/publish hostnames are accepted.
fn host_header_ok(app: &App, headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return true; // non-browser clients may omit Host
    };
    let name = host
        .rsplit_once(':')
        .filter(|(_, port)| port.chars().all(|c| c.is_ascii_digit()))
        .map(|(h, _)| h)
        .unwrap_or(host)
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if name == "localhost" || name.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    let cfg = app.cfg.lock();
    if name == cfg.host.to_ascii_lowercase() {
        return true;
    }
    for raw in [&cfg.cloudflare.watch_url, &cfg.cloudflare.publish_url] {
        if let Ok(u) = url::Url::parse(raw) {
            if u.host_str().is_some_and(|h| h.eq_ignore_ascii_case(&name)) {
                return true;
            }
        }
    }
    false
}

fn authorize(app: &App, headers: &HeaderMap, uri: &axum::http::Uri) -> bool {
    host_header_ok(app, headers) && host_ok(app, headers, uri)
}

fn host_ok(app: &App, headers: &HeaderMap, uri: &axum::http::Uri) -> bool {
    let expected = app.cfg.lock().token.clone();
    let query = uri.query().unwrap_or("");
    token_ok(&request_token(headers, query), &expected)
}

fn request_session(headers: &HeaderMap, query: &str) -> String {
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if k == "session" && !v.is_empty() {
            return v.into_owned();
        }
    }
    let from_cookie = cookie_named(headers, "streamaid_session");
    if !from_cookie.is_empty() {
        return from_cookie;
    }
    if let Some(a) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(rest) = a.strip_prefix("Bearer ") {
            return rest.to_string();
        }
    }
    String::new()
}

/// Origin watch/stream: host STREAM_TOKEN (this machine's UI) or PIN session.
/// Empty host token keeps the historical open-dev mode (existing tests).
/// The public Worker watch URL still rejects STREAM_TOKEN (session only).
fn viewer_ok(app: &App, headers: &HeaderMap, uri: &axum::http::Uri) -> bool {
    if !host_header_ok(app, headers) {
        return false;
    }
    let expected = app.cfg.lock().token.clone();
    if expected.is_empty() {
        return true;
    }
    if host_ok(app, headers, uri) {
        return true;
    }
    let query = uri.query().unwrap_or("");
    app.otp.session_ok(&request_session(headers, query))
}

fn session_cookie(token: &str) -> HeaderValue {
    let v = format!(
        "streamaid_session={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}",
        percent_encode_cookie(token),
        SESSION_TTL.as_secs()
    );
    HeaderValue::from_str(&v).unwrap_or_else(|_| HeaderValue::from_static("streamaid_session="))
}

fn token_auth_cookie(token: &str) -> HeaderValue {
    let v = format!(
        "streamaid_token={}; Path=/; SameSite=Lax; Max-Age=86400",
        percent_encode_cookie(token)
    );
    HeaderValue::from_str(&v).unwrap_or_else(|_| HeaderValue::from_static("streamaid_token="))
}

fn viewer_flag_cookie() -> HeaderValue {
    let v = format!(
        "streamaid_viewer=1; Path=/; SameSite=Strict; Max-Age={}",
        SESSION_TTL.as_secs()
    );
    HeaderValue::from_str(&v).unwrap_or_else(|_| {
        HeaderValue::from_static("streamaid_viewer=1; Path=/; SameSite=Strict; Max-Age=14400")
    })
}

fn json_err(code: StatusCode, msg: &str) -> Response {
    (code, Json(json!({"error": msg}))).into_response()
}

fn asset_response(req: &Request, ctype: &'static str, body: &'static str) -> Response {
    // ETag revalidation: repeat loads cost a 304 instead of re-shipping
    // ~150 KB of JS, and a rebuilt origin is picked up immediately.
    let etag = format!(
        "\"{:x}\"",
        Sha256::digest(body.as_bytes())[..8]
            .iter()
            .fold(0u64, |a, b| (a << 8) | *b as u64)
    );
    let not_modified = req
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        == Some(etag.as_str());
    let mut res = if not_modified {
        let mut r = Response::new(Body::empty());
        *r.status_mut() = StatusCode::NOT_MODIFIED;
        r
    } else {
        Response::new(Body::from(body))
    };
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(ctype));
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, must-revalidate"),
    );
    if let Ok(v) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, v);
    }
    h.insert(
        "X-Content-Type-Options",
        HeaderValue::from_static("nosniff"),
    );
    h.insert("Referrer-Policy", HeaderValue::from_static("no-referrer"));
    h.insert("X-Frame-Options", HeaderValue::from_static("SAMEORIGIN"));
    res
}

async fn ui_index(req: Request) -> impl IntoResponse {
    asset_response(&req, "text/html; charset=utf-8", INDEX)
}
async fn ui_js(req: Request) -> impl IntoResponse {
    asset_response(&req, "application/javascript", APP_JS)
}
async fn ui_css(req: Request) -> impl IntoResponse {
    asset_response(&req, "text/css", STYLE)
}

async fn api_status(State(app): State<Arc<App>>, req: Request) -> Response {
    if !is_public(req.uri().path()) && !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    Json(app.status_json()).into_response()
}

async fn api_config_get(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let cfg = app.cfg.lock().clone();
    Json(config::redact_access(&cfg)).into_response()
}

async fn api_config_post(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let body = axum::body::to_bytes(req.into_body(), 1_000_000)
        .await
        .unwrap_or_default();
    let patch: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    if !patch.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "expected JSON object");
    }
    let mut patch = patch;
    let password = config::take_access_password(&mut patch);
    let old = app.cfg.lock().clone();
    let mut new_cfg = old.merge_patch(patch);
    // GET /api/config redacts secrets; an empty secret in the patch means
    // "keep the stored value", not "clear it".
    if new_cfg.token.is_empty() {
        new_cfg.token = old.token.clone();
    }
    if new_cfg.llm.api_key.is_empty() {
        new_cfg.llm.api_key = old.llm.api_key.clone();
    }
    if !new_cfg.cloudflare.publish_url.is_empty()
        && config::url_token(&new_cfg.cloudflare.publish_url).is_empty()
    {
        let old_token = config::url_token(&old.cloudflare.publish_url);
        let same_endpoint = config::strip_url_token(&old.cloudflare.publish_url)
            == config::strip_url_token(&new_cfg.cloudflare.publish_url);
        if same_endpoint && !old_token.is_empty() {
            let sep = if new_cfg.cloudflare.publish_url.contains('?') {
                "&"
            } else {
                "?"
            };
            new_cfg.cloudflare.publish_url =
                format!("{}{sep}token={old_token}", new_cfg.cloudflare.publish_url);
        }
    }
    if let Err(e) = config::validate_publish_url(&new_cfg.cloudflare.publish_url) {
        return json_err(StatusCode::BAD_REQUEST, &e);
    }
    if let Err(e) = config::apply_unattended_password(&mut new_cfg, password) {
        return json_err(StatusCode::BAD_REQUEST, e);
    }
    let restart_bind =
        old.host != new_cfg.host || old.port != new_cfg.port || old.token != new_cfg.token;
    let recapture = old.capture != new_cfg.capture || old.encoder != new_cfg.encoder;
    if let Err(e) = config::save(&new_cfg, &app.cfg_path) {
        return json_err(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string());
    }
    *app.cfg.lock() = new_cfg.clone();
    app.publisher.set_config(new_cfg.clone());
    if config::cloudflare_endpoint_changed(&old, &new_cfg) {
        app.publisher.start();
    }
    app.apply_display(&new_cfg.capture.input);
    app.sync_session_privacy();
    if !new_cfg.capture.audio || !new_cfg.control.voice {
        *app.last_voice.lock() = None;
        app.duck.set_ducked(false);
    }
    let unattended = if new_cfg.access.unattended {
        new_cfg.access.password_hash.clone()
    } else {
        String::new()
    };
    if old.access.password_hash != new_cfg.access.password_hash
        || (old.control.enabled && !new_cfg.control.enabled)
    {
        app.otp.revoke_all_sessions();
    }
    app.otp.set_unattended(unattended);
    if !new_cfg.control.record_sessions {
        app.recorder.stop();
    } else if app.controller.lock().is_some() {
        app.maybe_start_recording();
    }
    app.push_otp_wire();
    if recapture {
        app.capture.restart(new_cfg);
    }
    let result = json!({
        "applied": true,
        "restart_required": restart_bind,
        "note": if restart_bind { "host/port/token changes take effect on restart" } else { "" }
    });
    let _ = app.events.send(sse_pack("config-applied", &result));
    Json(result).into_response()
}

async fn api_events(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let rx = app.events.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|msg| async move {
        let Ok(s) = msg else {
            return None;
        };
        let rest = s.strip_prefix("event: ")?;
        let mut parts = rest.splitn(2, "\ndata: ");
        let name = parts.next()?.trim().to_string();
        let data = parts.next().unwrap_or("{}").trim().to_string();
        Some(Ok::<Event, Infallible>(
            Event::default().event(name).data(data),
        ))
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn api_devices(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    Json(json!({
        "displays": app.refresh_displays(),
        "audio": crate::capture::enumerate_audio_devices(),
    }))
    .into_response()
}

async fn api_analysis(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    Json(json!({
        "last": null,
        "history": [],
        "llm": {
            "configured": false,
            "has_snapshot": false,
            "analyzing": false,
            "note": "Screen analysis and Q&A run on the Cloudflare Worker watch page. Set wrangler secret DEEPSEEK_API_KEY."
        }
    }))
    .into_response()
}

async fn api_ask(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    json_err(
        StatusCode::SERVICE_UNAVAILABLE,
        "Ask the screen on the Cloudflare watch page after DEEPSEEK_API_KEY is set",
    )
}

async fn api_analyze(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    json_err(
        StatusCode::SERVICE_UNAVAILABLE,
        "Analyze-now lives on the Cloudflare Worker",
    )
}

async fn api_quality(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    Json(json!({"last": app.status_json()["quality"], "history": []})).into_response()
}

async fn api_quality_check(State(app): State<Arc<App>>, req: Request) -> Response {
    if !authorize(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    json_err(StatusCode::BAD_GATEWAY, "quality monitor not enabled")
}

fn otp_json(app: &App, st: &crate::otp::PinState) -> Value {
    let ttl = st.exp_unix_ms.saturating_sub(app.otp.unix_ms()) / 1000;
    json!({
        "pin": st.pin,
        "exp": st.exp_unix_ms,
        "expires_in_s": ttl,
    })
}

async fn api_otp_get(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let st = match app.otp.current_pin() {
        Some(s) => s,
        None => {
            let s = app.otp.mint();
            app.push_otp_wire();
            s
        }
    };
    Json(otp_json(&app, &st)).into_response()
}

async fn api_otp_mint(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let st = app.otp.mint();
    app.push_otp_wire();
    Json(otp_json(&app, &st)).into_response()
}

async fn api_otp_redeem(State(app): State<Arc<App>>, req: Request) -> Response {
    let body = axum::body::to_bytes(req.into_body(), 64_000)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    if !v.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "expected JSON object");
    }
    let pin = match v.get("pin") {
        None => return json_err(StatusCode::BAD_REQUEST, "missing pin"),
        Some(p) => match p.as_str() {
            None => return json_err(StatusCode::BAD_REQUEST, "pin must be a string"),
            Some(s) => s.trim(),
        },
    };
    if pin.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing pin");
    }
    match app.otp.redeem(pin) {
        Ok(sess) => {
            // Cookie-only session: never return the token in the body,
            // where page JS (and any XSS) could read and exfiltrate it.
            let mut res = Json(json!({
                "ok": true,
                "expires_in_s": SESSION_TTL.as_secs()
            }))
            .into_response();
            res.headers_mut()
                .append(header::SET_COOKIE, session_cookie(&sess.token));
            res.headers_mut()
                .append(header::SET_COOKIE, viewer_flag_cookie());
            res
        }
        Err(RedeemError::RateLimited) => json_err(StatusCode::TOO_MANY_REQUESTS, "rate limited"),
        Err(RedeemError::Unauthorized) => json_err(StatusCode::UNAUTHORIZED, "unauthorized"),
    }
}

async fn api_login(State(app): State<Arc<App>>, req: Request) -> Response {
    let body = axum::body::to_bytes(req.into_body(), 64_000)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    if !v.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "expected JSON object");
    }
    let token = match v.get("token") {
        None => return json_err(StatusCode::BAD_REQUEST, "missing token"),
        Some(p) => match p.as_str() {
            None => return json_err(StatusCode::BAD_REQUEST, "token must be a string"),
            Some(s) => s.trim(),
        },
    };
    if token.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing token");
    }
    {
        let fails = app.login_fails.lock();
        if let Some(until) = fails.1 {
            if Instant::now() < until {
                return json_err(StatusCode::TOO_MANY_REQUESTS, "rate limited");
            }
        }
    }
    let expected = app.cfg.lock().token.clone();
    if !token_ok(token, &expected) {
        let mut fails = app.login_fails.lock();
        fails.0 += 1;
        if fails.0 >= 5 {
            fails.1 = Some(Instant::now() + Duration::from_secs(30));
            fails.0 = 0;
        }
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    *app.login_fails.lock() = (0, None);
    let mut res = Json(json!({ "ok": true })).into_response();
    res.headers_mut()
        .append(header::SET_COOKIE, token_auth_cookie(token));
    res
}

async fn api_computer_use(State(app): State<Arc<App>>, req: Request) -> Response {
    let headers = req.headers().clone();
    let uri = req.uri().clone();
    if !viewer_ok(&app, &headers, &uri) && !host_ok(&app, &headers, &uri) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if !app.cfg.lock().control.ai_enabled {
        return json_err(StatusCode::FORBIDDEN, "ai control disabled");
    }
    let body = axum::body::to_bytes(req.into_body(), 64_000)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    let task = v.get("task").and_then(|t| t.as_str()).unwrap_or("").trim();
    if task.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing task");
    }
    let applied = app.run_computer_use(task).await;
    Json(json!({
        "ok": true,
        "steps": applied,
    }))
    .into_response()
}

async fn api_computer_use_cancel(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    app.cancel_computer_use();
    Json(json!({"ok": true, "cancelled": true})).into_response()
}

async fn api_control_release(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    app.end_remote_session();
    Json(json!({"ok": true, "released": true})).into_response()
}

async fn api_wol(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let body = axum::body::to_bytes(req.into_body(), 8_000)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    let raw = v.get("mac").and_then(|m| m.as_str()).unwrap_or("");
    let mac = match crate::wol::parse_mac(raw) {
        Ok(m) => m,
        Err(e) => return json_err(StatusCode::BAD_REQUEST, e),
    };
    match crate::wol::send_wol(mac) {
        Ok(()) => Json(json!({ "ok": true, "mac": crate::wol::format_mac(&mac) })).into_response(),
        Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "wake packet failed"),
    }
}

async fn api_permissions_open(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let body = axum::body::to_bytes(req.into_body(), 8_000)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    let which = v.get("which").and_then(|w| w.as_str()).unwrap_or("");
    match crate::perm::open_privacy_pane(which) {
        Ok(()) => Json(json!({ "ok": true, "which": which })).into_response(),
        Err("unknown pane") => json_err(StatusCode::BAD_REQUEST, "unknown pane"),
        Err(e) => json_err(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

fn file_names_from_query(query: &str) -> (String, String, Vec<String>) {
    let mut names = Vec::new();
    let mut root = String::from("inbox");
    let mut path = String::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match &*k {
            "name" => {
                if let Some(n) = crate::files::sanitize_name(&v) {
                    if !names.contains(&n) && names.len() < crate::files::SEL_MAX {
                        names.push(n);
                    }
                }
            }
            "root" => root = v.into_owned(),
            "path" => path = v.into_owned(),
            _ => {}
        }
    }
    (root, path, names)
}

fn file_loc_from_query(query: &str) -> (String, String, String) {
    let (root, path, names) = file_names_from_query(query);
    (root, path, names.into_iter().next().unwrap_or_default())
}

fn files_ok(
    app: &App,
    headers: &HeaderMap,
    uri: &axum::http::Uri,
) -> Result<(), Box<Response>> {
    if host_ok(app, headers, uri) {
        return Ok(());
    }
    if !viewer_ok(app, headers, uri) {
        return Err(Box::new(json_err(StatusCode::UNAUTHORIZED, "unauthorized")));
    }
    if !app.cfg.lock().control.enabled {
        return Err(Box::new(json_err(StatusCode::FORBIDDEN, "remote control disabled")));
    }
    Ok(())
}

async fn api_files_list(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Err(e) = files_ok(&app, req.headers(), req.uri()) {
        return *e;
    }
    let query = req.uri().query().unwrap_or("");
    let (root, path, _) = file_loc_from_query(query);
    match app.files.list_at(&root, &path) {
        Ok((root, path, files)) => Json(json!({
            "files": files.iter().map(|e| e.to_json()).collect::<Vec<_>>(),
            "root": root,
            "path": path,
            "dir": app.files.dir.display().to_string()
        }))
        .into_response(),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

async fn api_files_put(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Err(e) = files_ok(&app, req.headers(), req.uri()) {
        return *e;
    }
    let body = axum::body::to_bytes(req.into_body(), crate::files::HTTP_PUT_MAX * 2)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    if !v.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "expected JSON object");
    }
    let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
    if name.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing name");
    }
    let data = match v.get("data").and_then(|d| d.as_str()) {
        Some(s) => match crate::files::decode_b64(s) {
            Ok(b) => b,
            Err(e) => return json_err(StatusCode::BAD_REQUEST, &e),
        },
        None => return json_err(StatusCode::BAD_REQUEST, "missing data"),
    };
    if data.len() > crate::files::HTTP_PUT_MAX {
        return json_err(
            StatusCode::BAD_REQUEST,
            "file too large for HTTP; drop it on the live session instead",
        );
    }
    let root = v.get("root").and_then(|n| n.as_str()).unwrap_or("inbox");
    let path = v.get("path").and_then(|n| n.as_str()).unwrap_or("");
    match app.files.put_bytes_at(root, path, name, &data) {
        Ok(ent) => {
            app.offer_incoming_file_at(root, path, &ent.name);
            Json(json!({
                "ok": true,
                "name": ent.name,
                "size": ent.size,
                "root": crate::files::normalize_root(root).unwrap_or("inbox"),
                "path": crate::files::sanitize_rel(path).unwrap_or_default()
            }))
            .into_response()
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

async fn api_files_mkdir(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Err(e) = files_ok(&app, req.headers(), req.uri()) {
        return *e;
    }
    let body = axum::body::to_bytes(req.into_body(), 4096)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    if !v.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "expected JSON object");
    }
    let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
    if name.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing name");
    }
    let root = v.get("root").and_then(|n| n.as_str()).unwrap_or("inbox");
    let path = v.get("path").and_then(|n| n.as_str()).unwrap_or("");
    match app.files.mkdir_at(root, path, name) {
        Ok(ent) => Json(json!({
            "ok": true,
            "mkdir": true,
            "name": ent.name,
            "dir": true,
            "root": crate::files::normalize_root(root).unwrap_or("inbox"),
            "path": crate::files::sanitize_rel(path).unwrap_or_default()
        }))
        .into_response(),
        Err(e) if e == "already exists" => json_err(StatusCode::CONFLICT, "already exists"),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

async fn api_files_rename(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Err(e) = files_ok(&app, req.headers(), req.uri()) {
        return *e;
    }
    let body = axum::body::to_bytes(req.into_body(), 4096)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    if !v.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "expected JSON object");
    }
    let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
    let to = v.get("to").and_then(|n| n.as_str()).unwrap_or("").trim();
    if name.is_empty() || to.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing name");
    }
    let root = v.get("root").and_then(|n| n.as_str()).unwrap_or("inbox");
    let path = v.get("path").and_then(|n| n.as_str()).unwrap_or("");
    match app.files.rename_at(root, path, name, to) {
        Ok(ent) => Json(json!({
            "ok": true,
            "renamed": true,
            "name": ent.name,
            "from": name,
            "dir": ent.dir,
            "root": crate::files::normalize_root(root).unwrap_or("inbox"),
            "path": crate::files::sanitize_rel(path).unwrap_or_default()
        }))
        .into_response(),
        Err(e) if e == "file not found" => json_err(StatusCode::NOT_FOUND, "file not found"),
        Err(e) if e == "already exists" => json_err(StatusCode::CONFLICT, "already exists"),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

async fn api_files_transfer(app: Arc<App>, req: Request, moving: bool) -> Response {
    if let Err(e) = files_ok(&app, req.headers(), req.uri()) {
        return *e;
    }
    let body = axum::body::to_bytes(req.into_body(), 4096)
        .await
        .unwrap_or_default();
    let v: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_err(StatusCode::BAD_REQUEST, "invalid JSON body"),
    };
    if !v.is_object() {
        return json_err(StatusCode::BAD_REQUEST, "expected JSON object");
    }
    let names = crate::files::names_from_value(&v);
    if names.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing name");
    }
    let root = v.get("root").and_then(|n| n.as_str()).unwrap_or("inbox");
    let path = v.get("path").and_then(|n| n.as_str()).unwrap_or("");
    let to_root = v.get("toRoot").and_then(|n| n.as_str()).unwrap_or(root);
    let to_path = v.get("toPath").and_then(|n| n.as_str()).unwrap_or("");
    let result = app
        .files
        .transfer_names_at(root, path, &names, to_root, to_path, moving);
    match result {
        Ok(ent) => Json(json!({
            "ok": true,
            "copied": !moving,
            "moved": moving,
            "name": ent.name,
            "dir": ent.dir,
            "root": crate::files::normalize_root(to_root).unwrap_or("inbox"),
            "path": crate::files::sanitize_rel(to_path).unwrap_or_default()
        }))
        .into_response(),
        Err(e) if e == "file not found" => json_err(StatusCode::NOT_FOUND, "file not found"),
        Err(e) if e == "already exists" => json_err(StatusCode::CONFLICT, "already exists"),
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

async fn api_files_copy(State(app): State<Arc<App>>, req: Request) -> Response {
    api_files_transfer(app, req, false).await
}

async fn api_files_move(State(app): State<Arc<App>>, req: Request) -> Response {
    api_files_transfer(app, req, true).await
}

async fn api_files_delete(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Err(e) = files_ok(&app, req.headers(), req.uri()) {
        return *e;
    }
    let query = req.uri().query().unwrap_or("");
    let (root, path, names) = file_names_from_query(query);
    if names.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing name");
    }
    match app.files.remove_names_at(&root, &path, &names) {
        Ok(ent) => Json(json!({
            "ok": true,
            "deleted": true,
            "name": ent.name,
            "size": ent.size,
            "dir": ent.dir
        }))
        .into_response(),
        Err(e) if e == "file not found" => json_err(StatusCode::NOT_FOUND, "file not found"),
        Err(e) if e == "folder too large" => json_err(StatusCode::CONFLICT, "folder too large"),
        Err(e) if e == "invalid file name" => {
            json_err(StatusCode::BAD_REQUEST, "invalid file name")
        }
        Err(e) => json_err(StatusCode::BAD_REQUEST, &e),
    }
}

async fn api_files_download(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Err(e) = files_ok(&app, req.headers(), req.uri()) {
        return *e;
    }
    let query = req.uri().query().unwrap_or("");
    let (root, path, names) = file_names_from_query(query);
    if names.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing name");
    }
    if names.len() > 1 {
        return match app.files.folder_zip_names_at(&root, &path, &names) {
            Ok(zip) => zip_download_response(zip),
            Err(e) => zip_err_response(e),
        };
    }
    let name = names[0].clone();
    match app.files.readable_path_at(&root, &path, &name) {
        Ok((path, len)) => {
            let mut file = match tokio::fs::File::open(&path).await {
                Ok(f) => f,
                Err(_) => return json_err(StatusCode::NOT_FOUND, "file not found"),
            };
            let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(4);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match file.read(&mut buf).await {
                        Ok(0) => break,
                        Ok(n) => {
                            if tx
                                .send(Ok(Bytes::copy_from_slice(&buf[..n])))
                                .await
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e)).await;
                            break;
                        }
                    }
                }
            });
            let disp = format!("attachment; filename=\"{}\"", name.replace('"', ""));
            let mut res = Response::new(Body::from_stream(ReceiverStream::new(rx)));
            res.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
            if let Ok(v) = HeaderValue::from_str(&disp) {
                res.headers_mut().insert(header::CONTENT_DISPOSITION, v);
            }
            if let Ok(v) = HeaderValue::from_str(&len.to_string()) {
                res.headers_mut().insert(header::CONTENT_LENGTH, v);
            }
            res
        }
        Err(e) if e == "not a file" => match app.files.folder_zip_at(&root, &path, &name) {
            Ok(zip) => zip_download_response(zip),
            Err(e) => zip_err_response(e),
        },
        Err(e) => json_err(StatusCode::NOT_FOUND, &e),
    }
}

async fn api_recordings_list(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let files: Vec<Value> = app.recorder.list().iter().map(|e| e.to_json()).collect();
    Json(json!({
        "files": files,
        "recording": app.recorder.is_active(),
        "name": app.recorder.active_name(),
        "dir": app.recorder.dir().display().to_string()
    }))
    .into_response()
}

async fn api_recordings_download(State(app): State<Arc<App>>, req: Request) -> Response {
    if !host_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let query = req.uri().query().unwrap_or("");
    let mut name = String::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if k == "name" {
            name = v.into_owned();
        }
    }
    if name.is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "missing name");
    }
    match app.recorder.readable_path(&name) {
        Ok((path, len)) => {
            let mut file = match tokio::fs::File::open(&path).await {
                Ok(f) => f,
                Err(_) => return json_err(StatusCode::NOT_FOUND, "file not found"),
            };
            let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(4);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match file.read(&mut buf).await {
                        Ok(0) => break,
                        Ok(n) => {
                            if tx
                                .send(Ok(Bytes::copy_from_slice(&buf[..n])))
                                .await
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e)).await;
                            break;
                        }
                    }
                }
            });
            let disp = format!("attachment; filename=\"{}\"", name.replace('"', ""));
            let mut res = Response::new(Body::from_stream(ReceiverStream::new(rx)));
            res.headers_mut()
                .insert(header::CONTENT_TYPE, HeaderValue::from_static("video/mp4"));
            if let Ok(v) = HeaderValue::from_str(&disp) {
                res.headers_mut().insert(header::CONTENT_DISPOSITION, v);
            }
            if let Ok(v) = HeaderValue::from_str(&len.to_string()) {
                res.headers_mut().insert(header::CONTENT_LENGTH, v);
            }
            res
        }
        Err(e) => json_err(StatusCode::NOT_FOUND, &e),
    }
}

fn media_response(ctype: &str, rx: mpsc::Receiver<Result<Bytes, std::io::Error>>) -> Response {
    let mut b = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ctype);
    for (k, v) in stream_header_map() {
        b = b.header(k, v);
    }
    let stream = ReceiverStream::new(rx);
    b.body(Body::from_stream(stream)).unwrap()
}

async fn stream_mp4(State(app): State<Arc<App>>, req: Request) -> Response {
    if !viewer_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if app.cfg.lock().encoder.mode == "mjpeg" {
        return json_err(
            StatusCode::CONFLICT,
            "encoder mode is mjpeg; use /stream.mjpeg",
        );
    }
    // Small channel: backpressure reaches the hub queue, which resyncs
    // this viewer at the next keyframe instead of buffering stale video.
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    let hub = app.hub.clone();
    tokio::spawn(async move {
        let sub = hub.subscribe_snapshot(16, KIND_MEDIA);
        let mut last_media = std::time::Instant::now();
        loop {
            tokio::select! {
                m = sub.recv() => {
                    let Some(m) = m else { break; };
                    if m.kind == TYPE_INIT || m.kind == TYPE_FRAG {
                        last_media = std::time::Instant::now();
                        if tx.send(Ok(m.data)).await.is_err() {
                            break;
                        }
                    }
                }
                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {
                    // Survive encoder restarts (new init flows through);
                    // only give up when the origin is truly silent.
                    if last_media.elapsed() > std::time::Duration::from_secs(15) {
                        break;
                    }
                }
            }
        }
    });
    media_response("video/mp4", rx)
}

fn mjpeg_part(jpeg: &[u8]) -> Bytes {
    let mut v = format!(
        "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
        jpeg.len()
    )
    .into_bytes();
    v.extend_from_slice(jpeg);
    v.extend_from_slice(b"\r\n");
    Bytes::from(v)
}

async fn stream_mjpeg(State(app): State<Arc<App>>, req: Request) -> Response {
    if !viewer_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    if app.cfg.lock().encoder.mode != "mjpeg" {
        return json_err(
            StatusCode::CONFLICT,
            "encoder mode is not mjpeg; use /stream.mp4",
        );
    }
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(2);
    let hub = app.hub.clone();
    let capture = app.capture.clone();
    tokio::spawn(async move {
        let sub = hub.subscribe_snapshot(2, KIND_MEDIA);
        loop {
            tokio::select! {
                m = sub.recv() => {
                    let Some(m) = m else { break; };
                    if m.kind == TYPE_JPEG && tx.send(Ok(mjpeg_part(&m.data))).await.is_err() {
                        break;
                    }
                }
                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {
                    if !capture.status().running { break; }
                }
            }
        }
    });
    media_response("multipart/x-mixed-replace; boundary=frame", rx)
}

async fn stream_ws(State(app): State<Arc<App>>, mut req: Request) -> Response {
    if !viewer_ok(&app, req.headers(), req.uri()) {
        return json_err(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let upgrade = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    if !upgrade {
        return json_err(StatusCode::UPGRADE_REQUIRED, "expected websocket");
    }
    let key = match req
        .headers()
        .get("Sec-WebSocket-Key")
        .and_then(|v| v.to_str().ok())
    {
        Some(k) => k.to_string(),
        None => return json_err(StatusCode::BAD_REQUEST, "missing Sec-WebSocket-Key"),
    };
    let accept = accept_key(&key);
    let session = request_session(req.headers(), req.uri().query().unwrap_or(""));
    let on_upgrade = req.extensions_mut().remove::<OnUpgrade>();
    let app2 = app.clone();
    if let Some(on_upgrade) = on_upgrade {
        tokio::spawn(async move {
            match on_upgrade.await {
                Ok(upgraded) => {
                    let io = TokioIo::new(upgraded);
                    if let Err(e) = ws_session(io, app2, session).await {
                        tracing::debug!("ws session: {e}");
                    }
                }
                Err(e) => tracing::warn!("websocket upgrade: {e}"),
            }
        });
    } else {
        return json_err(StatusCode::BAD_REQUEST, "upgrade not available");
    }
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let h = res.headers_mut();
    h.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    h.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
    h.insert(
        "Sec-WebSocket-Accept",
        HeaderValue::from_str(&accept).unwrap_or(HeaderValue::from_static("")),
    );
    res
}

struct SessionEnd {
    app: Arc<App>,
    session: String,
}

impl Drop for SessionEnd {
    fn drop(&mut self) {
        self.app.release_if_controller(&self.session);
    }
}

async fn ws_session<S>(mut stream: S, app: Arc<App>, session: String) -> anyhow::Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let _end = SessionEnd {
        app: app.clone(),
        session: session.clone(),
    };
    let mut read_buf = Vec::new();
    let mut tmp = [0u8; 8192];
    // Vectored write: header plus the hub's packed Bytes, no fragment copy.
    async fn send_packed<S: tokio::io::AsyncWrite + Unpin>(
        stream: &mut S,
        packed: &Bytes,
    ) -> std::io::Result<()> {
        let head = frame_header(packed.len(), OP_BIN);
        stream.write_all(&head).await?;
        stream.write_all(packed).await?;
        stream.flush().await
    }
    async fn send_txt<S: tokio::io::AsyncWrite + Unpin>(
        stream: &mut S,
        payload: &str,
    ) -> std::io::Result<()> {
        let frame = encode_frame(payload.as_bytes(), OP_TEXT, false);
        stream.write_all(&frame).await?;
        stream.flush().await
    }

    // Atomic init plus GOP snapshot, then live: no lost fragment between
    // snapshot and subscribe, no undecodable P-fragment for late joiners.
    let sub = app.hub.subscribe_snapshot(16, KIND_MEDIA);
    let mut clip_rx = app.clip_tx.subscribe();
    let history = app.chat_log.lock().clone();
    if !history.is_empty() {
        send_txt(&mut stream, &chat::history_json(&history)).await?;
    }
    loop {
        tokio::select! {
            biased;
            media = sub.recv() => {
                let Some(m) = media else { break; };
                // Write timeout: a dead viewer must not pin this task and
                // its queue forever. On timeout the socket is dropped;
                // the client reconnects at the live edge.
                match tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    send_packed(&mut stream, &m.packed),
                )
                .await
                {
                    Ok(Ok(())) => {}
                    _ => break,
                }
            }
            clip = clip_rx.recv() => {
                match clip {
                    Ok(msg) => {
                        if send_txt(&mut stream, &msg).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                }
            }
            n = stream.read(&mut tmp) => {
                let n = n?;
                if n == 0 { break; }
                read_buf.extend_from_slice(&tmp[..n]);
                if read_buf.len() > 2 * 1024 * 1024 {
                    break; // incomplete-frame memory DoS
                }
                loop {
                    match decode_client_frame(&read_buf) {
                        Err(FrameError::Incomplete) => break,
                        Err(_) => return Ok(()),
                        Ok((op, data, consumed)) => {
                            read_buf.drain(..consumed);
                            match op {
                                OP_PING => {
                                    let frame = encode_frame(&data, OP_PONG, false);
                                    stream.write_all(&frame).await?;
                                    stream.flush().await?;
                                }
                                OP_CLOSE => return Ok(()),
                                OP_TEXT | OP_BIN => {
                                    if let Ok(s) = std::str::from_utf8(&data) {
                                        if let Ok(mut v) = serde_json::from_str::<Value>(s) {
                                            // Overwrite unconditionally: a
                                            // client-supplied session field
                                            // must never spoof another viewer.
                                            if let Some(obj) = v.as_object_mut() {
                                                obj.insert(
                                                    "session".into(),
                                                    json!(session),
                                                );
                                            }
                                            app.handle_inbound_json(&v.to_string());
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_expected_token_allows_any() {
        assert!(token_ok("anything", ""));
        assert!(!token_ok("a", "b"));
        assert!(token_ok("secret", "secret"));
    }

    #[test]
    fn percent_decode_matches_js_encode_uri_component() {
        assert_eq!(percent_decode("s3cret"), "s3cret");
        assert_eq!(percent_decode("p%40ss%2Fw%20d%2B"), "p@ss/w d+");
        assert_eq!(percent_encode_cookie("p@ss/w d+"), "p%40ss%2Fw%20d%2B");
    }

    #[test]
    fn origin_does_not_push_encoder_hub_size_into_hid_mapping() {
        let src = include_str!("server.rs");
        let forbidden_fn = format!("fn refresh_{}", "injector_size");
        let forbidden_call = format!("injector.set_{}", "screen_size");
        assert!(
            !src.contains(&forbidden_fn),
            "hub.size() must not overwrite CGDisplayBounds before inject"
        );
        assert!(
            !src.contains(&forbidden_call),
            "production inject path must not set encoder/hub size on the injector"
        );
    }

    #[test]
    fn stream_headers_on_media_response() {
        let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(1);
        drop(tx);
        let res = media_response("video/mp4", rx);
        let h = res.headers();
        let cc = h.get("Cache-Control").unwrap().to_str().unwrap();
        assert!(cc.contains("no-store"));
        assert!(cc.contains("no-transform"));
        assert_eq!(h.get("Transfer-Encoding").unwrap(), "chunked");
        assert_eq!(h.get("Content-Type").unwrap(), "video/mp4");
    }

    #[tokio::test]
    async fn origin_serves_ui_config_and_status() {
        use crate::config::Config;
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let cfg = Config::default();
        crate::config::save(&cfg, &path).unwrap();
        let app = App::new(cfg, path);
        let router = app.router();

        let res = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let html = axum::body::to_bytes(res.into_body(), 200_000)
            .await
            .unwrap();
        let html = String::from_utf8_lossy(&html);
        assert!(html.contains("streamaid"));
        assert!(html.contains("app.js"));
        assert!(html.contains("pin-pill"));
        assert!(html.contains("cfg-control-enabled"));
        assert!(html.contains("cfg-ai-enabled"));
        assert!(html.contains("cfg-llm-enabled"));
        assert!(html.contains("id=\"llm-fields\""));
        assert!(html.contains("Have AI use this computer"));
        assert!(html.contains("cu-cancel"));
        assert!(html.contains("id=\"cfg-display\""));
        assert!(html.contains("id=\"display-pill\""));
        assert!(html.contains("id=\"display-map\""));
        assert!(html.contains("Copy on this Mac"));
        assert!(html.contains("id=\"login-overlay\""));
        assert!(html.contains("id=\"login-token\""));
        assert!(html.contains("id=\"login-error\""));

        let res = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = axum::body::to_bytes(res.into_body(), 200_000)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["encoder"]["mode"], "ffmpeg");
        assert_eq!(v["encoder"]["bitrate_kbps"], 20000);
        assert_eq!(v["encoder"]["gop_frames"], 15);
        assert_eq!(v["encoder"]["max_width"], 3840);
        assert_eq!(v["encoder"]["max_height"], 4320);

        let res = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/api/status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = axum::body::to_bytes(res.into_body(), 200_000)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert!(v.get("capture").is_some());
        assert!(v.get("stream").is_some());
        assert!(v["permissions"]["screen"].is_boolean());
        assert!(v["permissions"]["accessibility"].is_boolean());
        assert!(v["permissions"]["input"].is_boolean());
        assert!(v["wol"]["macs"].is_array());

        let res = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/app.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let js = axum::body::to_bytes(res.into_body(), 400_000)
            .await
            .unwrap();
        let js = String::from_utf8_lossy(&js);
        assert!(js.contains("WebSocket"));
        assert!(js.contains("/stream.ws"));
        assert!(js.contains("LIVE_EDGE_S"));
        assert!(js.contains("mousedown"));
        assert!(js.contains("contextmenu"));
        assert!(js.contains("paste"));
        assert!(!js.contains("ftyp"));
    }

    #[tokio::test]
    async fn websocket_delivers_typed_init_then_fragment() {
        use crate::protocol::{unpack_media, TYPE_FRAG, TYPE_INIT};
        use futures_util::StreamExt;
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let cfg = crate::config::Config::default();
        crate::config::save(&cfg, &path).unwrap();
        let app = App::new(cfg, path);
        app.hub
            .publish_init(Bytes::from_static(b"ftyp-init"), 1920, 1080);
        app.hub
            .publish_unit(TYPE_FRAG, Bytes::from_static(b"moof-frag"), 0, 0);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.router();
        tokio::spawn(async move {
            axum::serve(listener, router).await.ok();
        });

        let url = format!("ws://{addr}/stream.ws");
        let (mut ws, resp) = connect_async(&url).await.expect("websocket handshake");
        assert_eq!(resp.status(), axum::http::StatusCode::SWITCHING_PROTOCOLS);

        let mut kinds = Vec::new();
        for _ in 0..2 {
            let msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
                .await
                .expect("timed out waiting for media")
                .expect("socket closed")
                .expect("ws error");
            let bin = msg.into_data();
            let (k, rest) = unpack_media(&bin).expect("envelope");
            kinds.push(k);
            assert!(!rest.is_empty());
        }
        assert_eq!(kinds, vec![TYPE_INIT, TYPE_FRAG]);
    }

    #[tokio::test]
    async fn authorized_viewer_control_reaches_fake_injector() {
        use crate::computer_use::DoneModel;
        use crate::input::{FakeInjector, Injected};
        use crate::otp::FakeClock;
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;
        use tokio_tungstenite::tungstenite::Message;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config {
            token: "s3cret".into(),
            ..Default::default()
        };
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        app.hub
            .publish_init(Bytes::from_static(b"ftyp-init"), 1920, 1080);

        let pin = app.otp.mint().pin;
        let sess = app.otp.redeem(&pin).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.router();
        tokio::spawn(async move {
            axum::serve(listener, router).await.ok();
        });

        let url = format!("ws://{addr}/stream.ws?session={}", sess.token);
        let (mut ws, resp) = connect_async(&url).await.expect("ws");
        assert_eq!(resp.status(), axum::http::StatusCode::SWITCHING_PROTOCOLS);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next()).await;

        ws.send(Message::Text(
            r#"{"type":"control","action":"click","x":0.5,"y":0.25}"#.into(),
        ))
        .await
        .unwrap();
        ws.send(Message::Text(
            r#"{"type":"control","action":"type","text":"hi"}"#.into(),
        ))
        .await
        .unwrap();

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            if fake.recorded().len() >= 2 || tokio::time::Instant::now() > deadline {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(
            fake.recorded(),
            vec![
                Injected::click(0.5, 0.25),
                Injected::Type { text: "hi".into() }
            ]
        );
    }

    #[tokio::test]
    async fn viewer_right_click_drag_paste_and_clipboard_sync() {
        use crate::computer_use::DoneModel;
        use crate::input::{FakeInjector, Injected, MouseButton};
        use crate::otp::FakeClock;
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;
        use tokio_tungstenite::tungstenite::Message;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config {
            token: "s3cret".into(),
            ..Default::default()
        };
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        app.hub
            .publish_init(Bytes::from_static(b"ftyp-init"), 1920, 1080);
        let pin = app.otp.mint().pin;
        let sess = app.otp.redeem(&pin).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.router();
        tokio::spawn(async move {
            axum::serve(listener, router).await.ok();
        });
        let url = format!("ws://{addr}/stream.ws?session={}", sess.token);
        let (mut ws, _) = connect_async(&url).await.expect("ws");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next()).await;

        for payload in [
            r#"{"type":"control","action":"click","x":0.2,"y":0.3,"button":"right"}"#,
            r#"{"type":"control","action":"down","x":0.1,"y":0.1,"button":0}"#,
            r#"{"type":"control","action":"move","x":0.8,"y":0.8,"button":0}"#,
            r#"{"type":"control","action":"up","x":0.8,"y":0.8,"button":0}"#,
            r#"{"type":"control","action":"keydown","key":"c","modifiers":["Meta"]}"#,
            r#"{"type":"control","action":"paste","text":"from-viewer"}"#,
        ] {
            ws.send(Message::Text(payload.into())).await.unwrap();
        }

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            if fake.recorded().len() >= 6 || tokio::time::Instant::now() > deadline {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let rec = fake.recorded();
        assert!(
            rec.iter().any(|e| matches!(
                e,
                Injected::Click {
                    button: MouseButton::Right,
                    ..
                }
            )),
            "right-click must inject, got {rec:?}"
        );
        assert!(rec.iter().any(|e| matches!(e, Injected::Down { .. })));
        assert!(rec.iter().any(|e| matches!(e, Injected::Move { .. })));
        assert!(rec.iter().any(|e| matches!(e, Injected::Up { .. })));
        assert!(rec.iter().any(|e| matches!(
            e,
            Injected::Key { key, modifiers, .. }
                if key == "c" && modifiers.iter().any(|m| m == "Meta")
        )));
        assert!(rec.iter().any(|e| matches!(
            e,
            Injected::Paste { text } if text == "from-viewer"
        )));
        assert_eq!(fake.clipboard_get().as_deref(), Some("from-viewer"));

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut got_clip = false;
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(Ok(Message::Text(t)))) = tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await {
                if t.contains("from-viewer") && t.contains("clipboard") {
                    got_clip = true;
                    break;
                }
            }
        }
        assert!(
            got_clip,
            "origin must fan clipboard JSON back to the watcher"
        );
    }

    #[tokio::test]
    async fn viewer_file_put_lists_and_gets_over_websocket() {
        use crate::computer_use::DoneModel;
        use crate::files::encode_b64;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;
        use tokio_tungstenite::tungstenite::Message;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config {
            token: "s3cret".into(),
            ..Default::default()
        };
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        app.hub
            .publish_init(Bytes::from_static(b"ftyp-init"), 1920, 1080);
        let pin = app.otp.mint().pin;
        let sess = app.otp.redeem(&pin).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.router();
        tokio::spawn(async move {
            axum::serve(listener, router).await.ok();
        });
        let url = format!("ws://{addr}/stream.ws?session={}", sess.token);
        let (mut ws, _) = connect_async(&url).await.expect("ws");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next()).await;
        let payload = encode_b64(b"inbox-bytes");
        ws.send(Message::Text(
            format!(r#"{{"type":"file","action":"put","name":"note.txt","data":"{payload}"}}"#)
                .into(),
        ))
        .await
        .unwrap();
        let mut saw_ok = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(Ok(Message::Text(t)))) = tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await {
                if t.contains("note.txt") && t.contains("\"ok\"") {
                    saw_ok = true;
                    break;
                }
            }
        }
        assert!(saw_ok, "put must ack over the watch socket");
        assert!(
            fake.clipboard_get_files()
                .iter()
                .any(|p| p.ends_with("note.txt")),
            "incoming file must land on the host pasteboard as a Finder file"
        );
        ws.send(Message::Text(r#"{"type":"file","action":"list"}"#.into()))
            .await
            .unwrap();
        ws.send(Message::Text(
            r#"{"type":"file","action":"get","name":"note.txt"}"#.into(),
        ))
        .await
        .unwrap();
        let mut saw_list = false;
        let mut saw_blob = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline && !(saw_list && saw_blob) {
            if let Ok(Some(Ok(Message::Text(t)))) = tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await {
                if t.contains("note.txt") && t.contains("list") {
                    saw_list = true;
                }
                if t.contains("blob") && t.contains(&payload) {
                    saw_blob = true;
                }
            }
        }
        assert!(saw_list, "list must include the uploaded file");
        assert!(saw_blob, "get must return the file bytes");
    }

    #[tokio::test]
    async fn viewer_chunked_file_put_over_websocket() {
        use crate::computer_use::DoneModel;
        use crate::files::encode_b64;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;
        use tokio_tungstenite::tungstenite::Message;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config {
            token: "s3cret".into(),
            ..Default::default()
        };
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            FakeInjector::new(),
            Arc::new(DoneModel),
        );
        let pin = app.otp.mint().pin;
        let sess = app.otp.redeem(&pin).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.clone().router();
        tokio::spawn(async move {
            axum::serve(listener, router).await.ok();
        });
        let url = format!("ws://{addr}/stream.ws?session={}", sess.token);
        let (mut ws, _) = connect_async(&url).await.expect("ws");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next()).await;
        let a = encode_b64(b"AAAA");
        let b = encode_b64(b"BBBB");
        ws.send(Message::Text(
            r#"{"type":"file","action":"begin","id":"xfer1","name":"part.bin","size":8}"#.into(),
        ))
        .await
        .unwrap();
        ws.send(Message::Text(
            format!(r#"{{"type":"file","action":"chunk","id":"xfer1","data":"{a}"}}"#).into(),
        ))
        .await
        .unwrap();
        ws.send(Message::Text(
            format!(r#"{{"type":"file","action":"chunk","id":"xfer1","data":"{b}"}}"#).into(),
        ))
        .await
        .unwrap();
        ws.send(Message::Text(
            r#"{"type":"file","action":"end","id":"xfer1"}"#.into(),
        ))
        .await
        .unwrap();
        let mut saw_ok = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(Ok(Message::Text(t)))) = tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await {
                if t.contains("part.bin") && t.contains("\"ok\"") {
                    saw_ok = true;
                    break;
                }
            }
        }
        assert!(saw_ok, "chunked put must ack");
        assert_eq!(app.files.get_bytes("part.bin").unwrap(), b"AAAABBBB");
    }

    #[tokio::test]
    async fn disabled_control_does_not_inject() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;
        use tokio_tungstenite::tungstenite::Message;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let cfg = crate::config::Config {
            token: "s3cret".into(),
            ..Default::default()
        };
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let pin = app.otp.mint().pin;
        let sess = app.otp.redeem(&pin).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.router();
        tokio::spawn(async move {
            axum::serve(listener, router).await.ok();
        });
        let url = format!("ws://{addr}/stream.ws?session={}", sess.token);
        let (mut ws, _) = connect_async(&url).await.expect("ws");
        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), ws.next()).await;
        ws.send(Message::Text(
            r#"{"type":"control","action":"click","x":0.5,"y":0.5}"#.into(),
        ))
        .await
        .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(fake.recorded().is_empty());
    }

    #[tokio::test]
    async fn viewer_display_switch_updates_injector_rect() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::connect_async;
        use tokio_tungstenite::tungstenite::Message;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config {
            token: "s3cret".into(),
            ..Default::default()
        };
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let pin = app.otp.mint().pin;
        let sess = app.otp.redeem(&pin).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = app.clone().router();
        tokio::spawn(async move {
            axum::serve(listener, router).await.ok();
        });
        let url = format!("ws://{addr}/stream.ws?session={}", sess.token);
        let (mut ws, _) = connect_async(&url).await.expect("ws");
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next()).await;
        ws.send(Message::Text(r#"{"type":"display","id":"9:"}"#.into()))
            .await
            .unwrap();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            if app.cfg.lock().capture.input == "9:" || tokio::time::Instant::now() > deadline {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(app.cfg.lock().capture.input, "9:");
    }

    #[tokio::test]
    async fn poll_clipboard_fans_host_copy_when_control_on() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let cfg = crate::config::Config {
            token: "s3cret".into(),
            ..Default::default()
        };
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let mut rx = app.clip_tx.subscribe();
        fake.clipboard_set("host-copied");
        assert!(
            !app.poll_clipboard(),
            "kill switch off must not leak the pasteboard"
        );
        app.cfg.lock().control.enabled = true;
        assert!(
            !app.poll_clipboard(),
            "control on but no remote session must not leak the pasteboard"
        );
        assert!(app.take_controller("viewer-session"));
        assert!(app.poll_clipboard(), "first host copy must fan out");
        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("clipboard fan-out")
            .expect("clip channel");
        assert!(msg.contains("host-copied"), "{msg}");
        assert!(msg.contains("clipboard"), "{msg}");
        assert!(
            !app.poll_clipboard(),
            "unchanged pasteboard must not resend"
        );
        fake.clipboard_set("second-copy");
        assert!(app.poll_clipboard());
        let msg2 = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("second clipboard")
            .expect("clip channel");
        assert!(msg2.contains("second-copy"), "{msg2}");
    }

    #[tokio::test]
    async fn poll_clipboard_fans_host_png() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        const TINY_PNG: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
            0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xFE,
            0xD4, 0xEF, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let mut rx = app.clip_tx.subscribe();
        fake.clipboard_set_png(TINY_PNG);
        assert!(app.take_controller("viewer-session"));
        assert!(app.poll_clipboard());
        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("png fan-out")
            .expect("clip channel");
        assert!(msg.contains("image/png"), "{msg}");
        assert!(msg.contains(&crate::files::encode_b64(TINY_PNG)), "{msg}");
        assert!(!app.poll_clipboard(), "same png must not resend");
    }

    #[tokio::test]
    async fn poll_clipboard_fans_large_png_in_chunks() {
        use crate::computer_use::DoneModel;
        use crate::files::MAX_CHUNK;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        const TINY_PNG: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
            0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xFE,
            0xD4, 0xEF, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let mut rx = app.clip_tx.subscribe();
        let mut png = TINY_PNG.to_vec();
        png.resize(MAX_CHUNK + 16, 0);
        fake.clipboard_set_png(&png);
        assert!(app.take_controller("viewer-session"));
        assert!(app.poll_clipboard());
        let mut msgs = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        while tokio::time::Instant::now() < deadline && msgs.len() < 8 {
            match tokio::time::timeout(Duration::from_millis(50), rx.recv()).await {
                Ok(Ok(m)) => msgs.push(m),
                _ => break,
            }
        }
        let joined = msgs.join("\n");
        assert!(joined.contains("\"action\":\"begin\""), "{joined}");
        assert!(joined.contains("\"action\":\"chunk\""), "{joined}");
        assert!(joined.contains("\"action\":\"end\""), "{joined}");
    }

    #[tokio::test]
    async fn ingest_chunked_clipboard_png_from_viewer() {
        use crate::computer_use::DoneModel;
        use crate::files::encode_b64;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        const TINY_PNG: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
            0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xFE,
            0xD4, 0xEF, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let b64 = encode_b64(TINY_PNG);
        app.handle_inbound_json(&format!(
            r#"{{"type":"control","action":"clipboard","mime":"image/png","phase":"begin","size":{}}}"#,
            TINY_PNG.len()
        ));
        app.handle_inbound_json(&format!(
            r#"{{"type":"control","action":"clipboard","mime":"image/png","phase":"chunk","data":"{b64}"}}"#
        ));
        app.handle_inbound_json(
            r#"{"type":"control","action":"clipboard","mime":"image/png","phase":"end"}"#,
        );
        assert_eq!(fake.clipboard_get_png().as_deref(), Some(TINY_PNG));
    }

    #[tokio::test]
    async fn poll_clipboard_imports_host_finder_files() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("from-finder.txt");
        std::fs::write(&src, b"finder-bytes").unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        fake.clipboard_set_files(vec![src]);
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let mut rx = app.clip_tx.subscribe();
        assert!(app.take_controller("viewer-session"));
        assert!(app.poll_clipboard(), "first Finder copy must land in inbox");
        assert_eq!(
            app.files.get_bytes("from-finder.txt").unwrap(),
            b"finder-bytes"
        );
        let mut saw_ok = false;
        let mut saw_list = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        while tokio::time::Instant::now() < deadline && (!saw_ok || !saw_list) {
            match tokio::time::timeout(Duration::from_millis(50), rx.recv()).await {
                Ok(Ok(m)) => {
                    if m.contains("from-finder.txt")
                        && m.contains("\"ok\"")
                        && m.contains("\"offer\":true")
                    {
                        saw_ok = true;
                    }
                    if m.contains("\"list\"") && m.contains("from-finder.txt") {
                        saw_list = true;
                    }
                }
                _ => break,
            }
        }
        assert!(saw_ok, "origin must fan a Finder-file offer to the watcher");
        assert!(saw_list, "origin must refresh the inbox list");
        assert!(
            !app.poll_clipboard(),
            "unchanged Finder selection must not resend"
        );
    }

    #[tokio::test]
    async fn incoming_file_offer_does_not_echo_to_watcher() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        app.files.put_bytes("pasted.txt", b"hello").unwrap();
        app.offer_incoming_file("pasted.txt");
        assert!(fake
            .clipboard_get_files()
            .iter()
            .any(|p| p.ends_with("pasted.txt")));
        assert!(
            !app.poll_clipboard(),
            "offering a Finder paste must not echo the same file back to the watcher"
        );
    }

    #[tokio::test]
    async fn host_releases_remote_controller() {
        use crate::computer_use::DoneModel;
        use crate::input::{FakeInjector, Injected};
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        cfg.control.block_local = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        assert_eq!(app.status_json()["control"]["controller"], false);
        assert!(!fake.block_local.load(std::sync::atomic::Ordering::SeqCst));
        app.handle_inbound_json(
            r#"{"type":"control","session":"abc","action":"click","x":0.1,"y":0.2}"#,
        );
        assert_eq!(app.status_json()["control"]["controller"], true);
        assert_eq!(app.status_json()["control"]["blocking"], true);
        assert!(fake.block_local.load(std::sync::atomic::Ordering::SeqCst));
        fake.unlock.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(app.injector.take_local_unlock());
        app.release_controller();
        assert_eq!(app.status_json()["control"]["controller"], false);
        assert!(!fake.block_local.load(std::sync::atomic::Ordering::SeqCst));
        assert!(
            fake.recorded()
                .iter()
                .all(|e| !matches!(e, Injected::Key { key, .. } if key == "q")),
            "⌘⇧Esc reclaim must not lock the Mac"
        );
    }

    #[tokio::test]
    async fn ending_session_locks_when_configured() {
        use crate::computer_use::DoneModel;
        use crate::input::{FakeInjector, Injected};
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        cfg.control.lock_on_end = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        app.handle_inbound_json(
            r#"{"type":"control","session":"abc","action":"click","x":0.1,"y":0.2}"#,
        );
        assert_eq!(app.status_json()["control"]["controller"], true);
        app.end_remote_session();
        assert_eq!(app.status_json()["control"]["controller"], false);
        let rec = fake.recorded();
        assert!(
            rec.iter().any(|e| matches!(
                e,
                Injected::Key { key, modifiers, .. }
                    if key == "q"
                        && modifiers.iter().any(|m| m == "Control")
                        && modifiers.iter().any(|m| m == "Meta")
            )),
            "End with lock-on-end must inject Control+Command+Q, got {rec:?}"
        );
        app.end_remote_session();
        let n = fake
            .recorded()
            .iter()
            .filter(|e| matches!(e, Injected::Key { key, .. } if key == "q"))
            .count();
        assert_eq!(n, 1, "a second End with no controller must not lock again");
    }

    #[tokio::test]
    async fn blanks_host_screen_while_remote_session_active() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        cfg.control.blank_screen = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        assert!(!fake.blank_screen.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(app.status_json()["control"]["blanking"], false);
        app.handle_inbound_json(
            r#"{"type":"control","session":"abc","action":"click","x":0.1,"y":0.2}"#,
        );
        assert_eq!(app.status_json()["control"]["controller"], true);
        assert_eq!(app.status_json()["control"]["blanking"], true);
        assert!(fake.blank_screen.load(std::sync::atomic::Ordering::SeqCst));
        app.end_remote_session();
        assert_eq!(app.status_json()["control"]["blanking"], false);
        assert!(!fake.blank_screen.load(std::sync::atomic::Ordering::SeqCst));

        app.handle_inbound_json(
            r#"{"type":"control","session":"abc","action":"click","x":0.1,"y":0.2}"#,
        );
        assert!(fake.blank_screen.load(std::sync::atomic::Ordering::SeqCst));
        app.cfg.lock().control.blank_screen = false;
        app.sync_session_privacy();
        assert!(
            !fake.blank_screen.load(std::sync::atomic::Ordering::SeqCst),
            "turning the setting off mid-session must unblank"
        );
        assert_eq!(app.status_json()["control"]["controller"], true);
        fake.unlock.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(app.injector.take_local_unlock());
        app.release_controller();
        assert!(!fake.blank_screen.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn keeps_host_awake_during_session_and_when_configured() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            FakeInjector::new(),
            Arc::new(DoneModel),
        );
        assert!(!app.fake_power.is_awake());
        assert_eq!(app.status_json()["control"]["keeping_awake"], false);
        app.handle_inbound_json(
            r#"{"type":"control","session":"abc","action":"click","x":0.1,"y":0.2}"#,
        );
        assert!(
            app.fake_power.is_awake(),
            "a live remote session must prevent idle sleep"
        );
        assert_eq!(app.status_json()["control"]["keeping_awake"], true);
        app.end_remote_session();
        assert!(
            !app.fake_power.is_awake(),
            "ending the session without keep_awake must release the assertion"
        );

        app.cfg.lock().control.keep_awake = true;
        app.sync_session_privacy();
        assert!(
            app.fake_power.is_awake(),
            "keep_awake + remote control must hold while idle"
        );
        assert_eq!(app.status_json()["control"]["keep_awake"], true);
        app.fake_power
            .wake
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(app.power.take_wake());
        assert!(!app.power.take_wake());
    }

    #[tokio::test]
    async fn records_live_fmp4_during_remote_session() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;
        use crate::protocol::TYPE_FRAG;
        use bytes::Bytes;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        cfg.control.record_sessions = true;
        crate::config::save(&cfg, &path).unwrap();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            FakeInjector::new(),
            Arc::new(DoneModel),
        );
        app.hub
            .publish_init(Bytes::from_static(b"ftyp-init"), 64, 64);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(app.status_json()["control"]["recording"], false);
        app.handle_inbound_json(
            r#"{"type":"control","session":"rec","action":"click","x":0.1,"y":0.2}"#,
        );
        assert_eq!(app.status_json()["control"]["recording"], true);
        app.hub
            .publish_unit(TYPE_FRAG, Bytes::from_static(b"mdat-frag"), 64, 64);
        tokio::time::sleep(Duration::from_millis(50)).await;
        app.end_remote_session();
        assert_eq!(app.status_json()["control"]["recording"], false);
        let list = app.recorder.list();
        assert_eq!(list.len(), 1, "one session file, got {list:?}");
        let (path, _) = app.recorder.readable_path(&list[0].name).unwrap();
        let data = std::fs::read(path).unwrap();
        assert!(
            data.starts_with(b"ftyp-init"),
            "recording must start with the fMP4 init, got {} bytes",
            data.len()
        );
        assert!(
            data.windows(9).any(|w| w == b"mdat-frag"),
            "recording must append live fragments, got {data:?}"
        );
    }

    #[tokio::test]
    async fn watcher_quality_preset_retunes_encode() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let cfg = crate::config::Config::default();
        crate::config::save(&cfg, &path).unwrap();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            FakeInjector::new(),
            Arc::new(DoneModel),
        );
        assert_eq!(app.status_json()["stream"]["preset"], "quality");
        app.handle_inbound_json(r#"{"type":"quality","preset":"speed"}"#);
        assert_eq!(app.cfg.lock().encoder.bitrate_kbps, 4000);
        assert_eq!(app.cfg.lock().capture.scale, 0.5);
        assert_eq!(app.status_json()["stream"]["preset"], "speed");
        app.handle_inbound_json(r#"{"type":"quality","preset":"balanced"}"#);
        assert_eq!(app.cfg.lock().encoder.bitrate_kbps, 8000);
        assert_eq!(app.cfg.lock().capture.scale, 1.0);
        app.handle_inbound_json(r#"{"type":"quality","preset":"nope"}"#);
        assert_eq!(app.cfg.lock().encoder.bitrate_kbps, 8000);
    }

    #[tokio::test]
    async fn watcher_voice_plays_when_enabled_and_ignores_when_off() {
        use crate::computer_use::DoneModel;
        use crate::files::encode_b64;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let cfg = crate::config::Config::default();
        crate::config::save(&cfg, &path).unwrap();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            FakeInjector::new(),
            Arc::new(DoneModel),
        );
        let pcm = vec![1u8, 2, 3, 4];
        let msg = serde_json::json!({
            "type": "voice",
            "pcm": encode_b64(&pcm),
            "rate": 16000
        })
        .to_string();
        app.handle_inbound_json(&msg);
        assert!(
            app.fake_voice.recorded().is_empty(),
            "voice off must not play"
        );
        app.cfg.lock().control.voice = true;
        app.handle_inbound_json(&msg);
        let rec = app.fake_voice.recorded();
        assert_eq!(rec.len(), 1);
        assert_eq!(rec[0].0, 16000);
        assert_eq!(rec[0].1, pcm);
        app.handle_inbound_json(r#"{"type":"voice","pcm":"@@@","rate":16000}"#);
        assert_eq!(app.fake_voice.recorded().len(), 1, "bad pcm must not play");
        assert!(
            !app.fake_duck.is_ducked(),
            "capture audio off must not duck the host mic"
        );
        app.cfg.lock().capture.audio = true;
        app.handle_inbound_json(&msg);
        assert!(
            app.fake_duck.is_ducked(),
            "Talk + Capture audio must mute the host mic"
        );
        assert_eq!(app.status_json()["control"]["ducking_mic"], true);
        *app.last_voice.lock() = Some(Instant::now() - Duration::from_secs(2));
        app.maybe_unduck_mic();
        assert!(
            !app.fake_duck.is_ducked(),
            "mic must unmute after Talk goes idle"
        );
    }

    #[tokio::test]
    async fn session_chat_fans_and_ignores_empty() {
        use crate::computer_use::DoneModel;
        use crate::input::FakeInjector;
        use crate::otp::FakeClock;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let cfg = crate::config::Config::default();
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(cfg, path, FakeClock::new(), fake, Arc::new(DoneModel));
        let mut rx = app.clip_tx.subscribe();
        app.handle_inbound_json(r#"{"type":"chat","text":"  hello host  "}"#);
        let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("chat fan-out")
            .expect("chat channel");
        assert!(msg.contains("hello host"), "{msg}");
        assert!(msg.contains("\"from\":\"host\""), "{msg}");
        app.handle_inbound_json(r#"{"type":"chat","text":"hi","from":"viewer","session":"abc"}"#);
        let msg2 = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("viewer chat")
            .expect("chat channel");
        assert!(msg2.contains("\"from\":\"viewer\""), "{msg2}");
        assert!(msg2.contains("hi"), "{msg2}");
        app.handle_inbound_json(r#"{"type":"chat","text":"   "}"#);
        app.handle_inbound_json(r#"{"type":"chat"}"#);
        assert_eq!(
            app.chat_log.lock().len(),
            2,
            "empty chat must not land in history"
        );
    }

    #[tokio::test]
    async fn ingest_rejects_clipboard_png_over_cap() {
        use crate::computer_use::DoneModel;
        use crate::files::encode_b64;
        use crate::input::{FakeInjector, CLIP_PNG_MAX};
        use crate::otp::FakeClock;

        const TINY_PNG: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
            0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xFE,
            0xD4, 0xEF, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DoneModel),
        );
        let b64 = encode_b64(TINY_PNG);
        app.handle_inbound_json(&format!(
            r#"{{"type":"control","action":"clipboard","mime":"image/png","phase":"begin","size":{}}}"#,
            CLIP_PNG_MAX + 1
        ));
        app.handle_inbound_json(&format!(
            r#"{{"type":"control","action":"clipboard","mime":"image/png","phase":"chunk","data":"{b64}"}}"#
        ));
        app.handle_inbound_json(
            r#"{"type":"control","action":"clipboard","mime":"image/png","phase":"end"}"#,
        );
        assert!(
            fake.clipboard_get_png().is_none(),
            "oversize begin must drop the PNG instead of truncating it"
        );
    }

    #[tokio::test]
    async fn ai_display_action_switches_capture() {
        use crate::computer_use::ActionModel;
        use crate::input::{Action, FakeInjector};
        use crate::otp::FakeClock;

        struct SwitchThenDone;
        impl ActionModel for SwitchThenDone {
            fn plan(&self, _task: &str, step: u32, _jpeg: &[u8]) -> Vec<Action> {
                match step {
                    0 => vec![Action::Display { id: "9:".into() }, Action::Done],
                    _ => vec![Action::Done],
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.ai_enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(SwitchThenDone),
        );
        let applied = app.run_computer_use("look at the other monitor").await;
        assert!(
            applied
                .iter()
                .any(|a| matches!(a, Action::Display { id } if id == "9:")),
            "{applied:?}"
        );
        assert_eq!(app.cfg.lock().capture.input, "9:");
        assert!(fake
            .recorded()
            .iter()
            .any(|e| matches!(e, crate::input::Injected::Display { id } if id == "9:")));
    }

    #[tokio::test]
    async fn ai_file_action_lands_in_inbox() {
        use crate::computer_use::ActionModel;
        use crate::input::{Action, FakeInjector};
        use crate::otp::FakeClock;

        struct DropThenDone;
        impl ActionModel for DropThenDone {
            fn plan(&self, _task: &str, step: u32, _jpeg: &[u8]) -> Vec<Action> {
                match step {
                    0 => vec![
                        Action::File {
                            name: "from-ai.txt".into(),
                            data: b"dropped".to_vec(),
                        },
                        Action::Done,
                    ],
                    _ => vec![Action::Done],
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.ai_enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(DropThenDone),
        );
        let applied = app.run_computer_use("save a note").await;
        assert!(
            applied
                .iter()
                .any(|a| matches!(a, Action::File { name, .. } if name == "from-ai.txt")),
            "{applied:?}"
        );
        assert_eq!(app.files.get_bytes("from-ai.txt").unwrap(), b"dropped");
        assert!(
            fake.clipboard_get_files()
                .iter()
                .any(|p| p.ends_with("from-ai.txt")),
            "AI file drop must be a Finder paste on the host pasteboard"
        );
    }

    #[tokio::test]
    async fn ai_file_panel_list_mkdir_rename_copy_move_delete() {
        use crate::computer_use::ActionModel;
        use crate::input::{Action, FakeInjector};
        use crate::otp::FakeClock;

        fn fm(op: &str, name: &str, path: &str, to: &str, to_root: &str, to_path: &str) -> Action {
            Action::FileManage {
                op: op.into(),
                name: name.into(),
                names: if name.is_empty() {
                    vec![]
                } else {
                    vec![name.into()]
                },
                root: "inbox".into(),
                path: path.into(),
                to: to.into(),
                to_root: to_root.into(),
                to_path: to_path.into(),
            }
        }

        struct FilesPanelDrive;
        impl ActionModel for FilesPanelDrive {
            fn plan(&self, task: &str, step: u32, _jpeg: &[u8]) -> Vec<Action> {
                match step {
                    0 => vec![fm("list", "", "", "", "", "")],
                    1 => {
                        assert!(
                            task.contains("[files]") && task.contains("note.txt"),
                            "list result must feed the next AI step: {task}"
                        );
                        vec![fm("mkdir", "Work", "", "", "", "")]
                    }
                    2 => {
                        assert!(
                            task.contains("Work")
                                && (task.contains("mkdir") || task.contains("files")),
                            "mkdir result must feed the next step: {task}"
                        );
                        vec![fm("rename", "note.txt", "", "memo.txt", "", "")]
                    }
                    3 => {
                        assert!(
                            task.contains("memo.txt") || task.contains("renamed"),
                            "rename result must feed the next step: {task}"
                        );
                        vec![fm("copy", "memo.txt", "", "", "inbox", "Work")]
                    }
                    4 => {
                        assert!(
                            task.contains("copied") || task.contains("memo.txt"),
                            "copy result must feed the next step: {task}"
                        );
                        vec![fm("mkdir", "Other", "", "", "", "")]
                    }
                    5 => vec![fm("move", "memo.txt", "", "", "inbox", "Other")],
                    6 => {
                        assert!(
                            task.contains("moved") || task.contains("Other"),
                            "move result must feed the next step: {task}"
                        );
                        vec![fm("delete", "nope.txt", "", "", "", "")]
                    }
                    7 => {
                        assert!(
                            task.contains("error") || task.contains("not found"),
                            "delete miss must feed an error: {task}"
                        );
                        vec![fm("delete", "memo.txt", "Work", "", "", ""), Action::Done]
                    }
                    _ => vec![Action::Done],
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut cfg = crate::config::Config::default();
        cfg.control.ai_enabled = true;
        crate::config::save(&cfg, &path).unwrap();
        let fake = FakeInjector::new();
        let app = App::new_for_test(
            cfg,
            path,
            FakeClock::new(),
            fake.clone(),
            Arc::new(FilesPanelDrive),
        );
        app.files.put_bytes("note.txt", b"hello-ai").unwrap();
        let applied = app
            .run_computer_use("organize the note like the Files panel")
            .await;
        let ops: Vec<&str> = applied
            .iter()
            .filter_map(|a| match a {
                Action::FileManage { op, .. } => Some(op.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            ops,
            ["list", "mkdir", "rename", "copy", "mkdir", "move", "delete", "delete"],
            "{applied:?}"
        );
        assert_eq!(
            std::fs::read(app.files.join_under("inbox", "Other", "memo.txt").unwrap()).unwrap(),
            b"hello-ai"
        );
        assert!(!app
            .files
            .join_under("inbox", "", "note.txt")
            .unwrap()
            .exists());
        assert!(!app
            .files
            .join_under("inbox", "", "memo.txt")
            .unwrap()
            .exists());
        assert!(!app
            .files
            .join_under("inbox", "Work", "memo.txt")
            .unwrap()
            .exists());
        assert!(app.files.join_under("inbox", "", "Work").unwrap().is_dir());
        assert!(app.files.join_under("inbox", "", "Other").unwrap().is_dir());
        let recorded = fake.recorded();
        for op in ["list", "mkdir", "rename", "copy", "move", "delete"] {
            assert!(
                recorded.iter().any(
                    |e| matches!(e, crate::input::Injected::FileManage { op: o, .. } if o == op)
                ),
                "missing {op} in {recorded:?}"
            );
        }
    }
}
