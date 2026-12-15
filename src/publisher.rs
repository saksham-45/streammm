//! Outbound WebSocket publisher: bitstream plus JSON wire (PIN hash, flags, inbound control).

use crate::config::Config;
use crate::hub::{Hub, KIND_ALL};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{broadcast, mpsc};
use tokio::time::sleep;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const SEND_TIMEOUT: Duration = Duration::from_secs(2);
const PING_EVERY: Duration = Duration::from_secs(10);
/// 16 units at 100 ms fragments is 1.6 s; the hub byte budget binds sooner
/// at high bitrates. A deeper queue only ships stale video late.
const PUBLISH_QUEUE: usize = 16;

/// A send timeout means the socket is stuck. The session must reconnect
/// (init plus cached GOP resyncs viewers in well under a second) rather
/// than skip a fragment and continue on a possibly half-written frame.
pub fn is_send_timeout(err: &anyhow::Error) -> bool {
    err.to_string().contains("publisher send timeout")
}

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn send_bin(ws: &mut Ws, payload: bytes::Bytes) -> anyhow::Result<()> {
    tokio::time::timeout(SEND_TIMEOUT, ws.send(Message::Binary(payload)))
        .await
        .map_err(|_| anyhow::anyhow!("publisher send timeout"))??;
    Ok(())
}

async fn send_text(ws: &mut Ws, payload: String) -> anyhow::Result<()> {
    tokio::time::timeout(SEND_TIMEOUT, ws.send(Message::Text(payload.into())))
        .await
        .map_err(|_| anyhow::anyhow!("publisher send timeout"))??;
    Ok(())
}

async fn send_ping(ws: &mut Ws, msg: Message) -> anyhow::Result<()> {
    tokio::time::timeout(SEND_TIMEOUT, ws.send(msg))
        .await
        .map_err(|_| anyhow::anyhow!("publisher send timeout"))??;
    Ok(())
}

pub fn next_backoff(prev: Duration) -> Duration {
    let doubled = prev.saturating_mul(2);
    doubled.clamp(Duration::from_millis(500), Duration::from_secs(10))
}

/// Full jitter in [base/2, base] so reconnect storms do not synchronize.
pub fn jittered(base: Duration) -> Duration {
    let mut b = [0u8; 2];
    let frac = if getrandom::getrandom(&mut b).is_ok() {
        u16::from_le_bytes(b) as f64 / u16::MAX as f64
    } else {
        0.5
    };
    base.mul_f64(0.5 + 0.5 * frac)
}

/// The stream key travels in the Authorization header, never the URL:
/// query strings land in Worker logs, proxy logs, and browser history.
/// Any legacy `?token=` in the configured URL is stripped here and used
/// as the header value when no explicit token is configured.
pub fn publish_target(base: &str, token: &str) -> anyhow::Result<(url::Url, String)> {
    let mut u = url::Url::parse(base)?;
    let mut effective = token.to_string();
    let kept: Vec<(String, String)> = u
        .query_pairs()
        .filter(|(k, v)| {
            if k == "token" {
                if effective.is_empty() {
                    effective = v.clone().into_owned();
                }
                false
            } else {
                true
            }
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    u.query_pairs_mut().clear().extend_pairs(kept.iter());
    if u.query().is_some_and(|q| q.is_empty()) {
        u.set_query(None);
    }
    let loopback = matches!(u.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
    match u.scheme() {
        "wss" => {}
        "ws" if loopback => {}
        other => anyhow::bail!(
            "publish_url scheme {other:?} refused: use wss:// (ws:// only for loopback)"
        ),
    }
    Ok((u, effective))
}

#[derive(Clone)]
pub struct Publisher {
    hub: Hub,
    cfg: Arc<Mutex<Config>>,
    task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    wire_out: broadcast::Sender<String>,
    latest_wire: Arc<Mutex<Vec<String>>>,
    inbound: mpsc::Sender<String>,
}

impl Publisher {
    pub fn new(hub: Hub, cfg: Config, inbound: mpsc::Sender<String>) -> Self {
        let (wire_out, _) = broadcast::channel(2048);
        Self {
            hub,
            cfg: Arc::new(Mutex::new(cfg)),
            task: Arc::new(Mutex::new(None)),
            wire_out,
            latest_wire: Arc::new(Mutex::new(Vec::new())),
            inbound,
        }
    }

    pub fn set_config(&self, cfg: Config) {
        *self.cfg.lock() = cfg;
    }

    pub fn push_wire(&self, msg: String) {
        {
            let mut latest = self.latest_wire.lock();
            // Keep last otp + last flags (replace same type).
            if msg.contains("\"otp\"") {
                latest.retain(|m| !m.contains("\"otp\""));
            }
            if msg.contains("\"flags\"") {
                latest.retain(|m| !m.contains("\"flags\""));
            }
            if msg.contains("\"clipboard\"") {
                latest.retain(|m| !m.contains("\"clipboard\""));
            }
            let chunked_clip = msg.contains("\"clipboard\"")
                && (msg.contains("\"action\":\"begin\"")
                    || msg.contains("\"action\":\"chunk\"")
                    || msg.contains("\"action\":\"end\""));
            if msg.contains("\"thumbs\"") && crate::thumbs::merge_thumbs_latest(&mut latest, &msg) {
                // Per-display live JPEGs union into one snapshot for joiners.
            } else if chunked_clip
                || !(msg.contains("\"otp\"")
                    || msg.contains("\"flags\"")
                    || msg.contains("\"thumbs\"")
                    || msg.contains("\"clipboard\""))
            {
                // Only state a reconnecting publisher must replay is kept:
                // otp, flags, thumbs, clipboard. File blobs, chat, voice
                // and anything unrecognized are transient. The old
                // append-everything-else Vec grew without bound and was
                // cloned whole on every reconnect.
            } else {
                latest.push(msg.clone());
            }
            // Hard cap: drop oldest non-auth state first.
            while latest.len() > 8 {
                match latest
                    .iter()
                    .position(|m| !m.contains("\"otp\"") && !m.contains("\"flags\""))
                {
                    Some(i) => {
                        latest.remove(i);
                    }
                    None => break,
                }
            }
        }
        let _ = self.wire_out.send(msg);
    }

    pub fn start(&self) {
        self.stop();
        let hub = self.hub.clone();
        let cfg = self.cfg.clone();
        let wire_out = self.wire_out.clone();
        let latest_wire = self.latest_wire.clone();
        let inbound = self.inbound.clone();
        let handle = tokio::spawn(async move {
            let mut backoff = Duration::from_millis(500);
            loop {
                let (url, token) = {
                    let c = cfg.lock();
                    (c.cloudflare.publish_url.clone(), c.token.clone())
                };
                if url.is_empty() {
                    sleep(Duration::from_secs(1)).await;
                    continue;
                }
                let started = std::time::Instant::now();
                match run_session(&hub, &url, &token, &wire_out, &latest_wire, &inbound).await {
                    Ok(()) => backoff = Duration::from_millis(500),
                    Err(e) => {
                        tracing::warn!("cloudflare publisher: {e}");
                        // A session that stayed up was healthy: do not
                        // punish its first drop with the old backoff.
                        if started.elapsed() >= Duration::from_secs(10) {
                            backoff = Duration::from_millis(500);
                        }
                        sleep(jittered(backoff)).await;
                        backoff = next_backoff(backoff);
                    }
                }
            }
        });
        *self.task.lock() = Some(handle);
    }

    pub fn stop(&self) {
        if let Some(h) = self.task.lock().take() {
            h.abort();
        }
    }
}

async fn run_session(
    hub: &Hub,
    url: &str,
    token: &str,
    wire_out: &broadcast::Sender<String>,
    latest_wire: &Arc<Mutex<Vec<String>>>,
    inbound: &mpsc::Sender<String>,
) -> anyhow::Result<()> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let (u, effective_token) = publish_target(url, token)?;
    tracing::info!("publishing to {}{}", u.host_str().unwrap_or("?"), u.path());
    let mut request = u.as_str().into_client_request()?;
    if !effective_token.is_empty() {
        request.headers_mut().insert(
            "Authorization",
            format!("Bearer {effective_token}").parse()?,
        );
    }
    let mut config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
    config.max_message_size = Some(8 * 1024 * 1024);
    config.max_frame_size = Some(8 * 1024 * 1024);
    // disable_nagle = true sets TCP_NODELAY: small control messages must
    // not wait behind Nagle on the publish socket.
    let connect = tokio_tungstenite::connect_async_with_config(request, Some(config), true);
    let (mut ws, _) = tokio::time::timeout(Duration::from_secs(5), connect)
        .await
        .map_err(|_| anyhow::anyhow!("publisher connect timeout"))??;
    // Atomic snapshot: init plus cached GOP, then live. No gap, no stale
    // P-fragment, viewers resync from the DO cache during reconnect.
    let sub = hub.subscribe_snapshot(PUBLISH_QUEUE, KIND_ALL);
    let pending = latest_wire.lock().clone();
    for msg in pending {
        send_text(&mut ws, msg).await?;
    }
    let mut json_rx = wire_out.subscribe();
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping.tick().await; // consume the immediate first tick
    loop {
        tokio::select! {
            biased;
            // Inbound control first: a mouse move must not wait behind a
            // 250 KB fragment already queued for send.
            incoming = ws.next() => {
                match incoming {
                    None => anyhow::bail!("publisher websocket closed"),
                    Some(Err(e)) => return Err(e.into()),
                    Some(Ok(Message::Close(_))) => anyhow::bail!("publisher websocket close"),
                    Some(Ok(Message::Ping(p))) => {
                        send_ping(&mut ws, Message::Pong(p)).await?;
                    }
                    Some(Ok(Message::Text(t))) => {
                        // Never stall video behind a full inbound queue.
                        if inbound.try_send(t.to_string()).is_err() {
                            tracing::warn!("cloudflare publisher: inbound queue full, dropping control message");
                        }
                    }
                    Some(Ok(Message::Binary(b))) => {
                        if let Ok(s) = std::str::from_utf8(&b) {
                            if s.starts_with('{') && inbound.try_send(s.to_string()).is_err() {
                                tracing::warn!("cloudflare publisher: inbound queue full, dropping control message");
                            }
                        }
                    }
                    _ => {}
                }
            }
            media = sub.recv() => {
                let Some(m) = media else {
                    anyhow::bail!("publisher hub closed");
                };
                // packed is computed once at publish; this is a refcount
                // clone into the socket, not a copy of the fragment.
                send_bin(&mut ws, m.packed.clone()).await?;
            }
            json = json_rx.recv() => {
                match json {
                    Ok(msg) => send_text(&mut ws, msg).await?,
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        // OTP/flags may have been lost: replay state.
                        tracing::warn!("cloudflare publisher: wire lagged {n}, replaying state");
                        let pending = latest_wire.lock().clone();
                        for msg in pending {
                            send_text(&mut ws, msg).await?;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        anyhow::bail!("publisher wire closed");
                    }
                }
            }
            _ = ping.tick() => {
                send_ping(&mut ws, Message::Ping(bytes::Bytes::new())).await?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_caps_at_10s() {
        let mut d = Duration::from_millis(500);
        d = next_backoff(d);
        assert_eq!(d, Duration::from_secs(1));
        for _ in 0..10 {
            d = next_backoff(d);
        }
        assert_eq!(d, Duration::from_secs(10));
        let j = jittered(Duration::from_secs(2));
        assert!(j >= Duration::from_secs(1) && j <= Duration::from_secs(2));
    }

    #[test]
    fn token_moves_from_url_to_header_value() {
        let (u, tok) = publish_target("wss://example.com/publish?token=secret", "").unwrap();
        assert_eq!(tok, "secret");
        assert!(
            !u.as_str().contains("secret"),
            "token must not stay in the URL: {u}"
        );
        let (u, tok) = publish_target("wss://example.com/publish?room=a&token=old", "new").unwrap();
        assert_eq!(tok, "new");
        assert!(u.as_str().contains("room=a"));
        assert!(!u.as_str().contains("old"));
        assert!(publish_target("ws://example.com/publish", "x").is_err());
        assert!(publish_target("ws://127.0.0.1:8787/publish", "x").is_ok());
    }

    #[test]
    fn thumbs_snapshot_unions_per_display_frames() {
        let jpeg = b"\xff\xd8\xff\xd9".to_vec();
        let mut latest = Vec::new();
        assert!(crate::thumbs::merge_thumbs_latest(
            &mut latest,
            &crate::thumbs::thumbs_json(&[("2:".into(), jpeg.clone())])
        ));
        assert!(crate::thumbs::merge_thumbs_latest(
            &mut latest,
            &crate::thumbs::thumbs_json(&[("3:".into(), jpeg)])
        ));
        assert_eq!(
            latest.len(),
            1,
            "joiners must get one thumbs snapshot, not a stack"
        );
        assert!(latest[0].contains("2:"));
        assert!(latest[0].contains("3:"));
    }

    #[test]
    fn send_timeout_is_fatal_to_the_session() {
        assert!(is_send_timeout(&anyhow::anyhow!("publisher send timeout")));
        assert!(!is_send_timeout(&anyhow::anyhow!(
            "publisher websocket closed"
        )));
    }
}
