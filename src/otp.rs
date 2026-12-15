//! Host-minted 6-digit PIN, hashed storage, short-lived viewer sessions.

use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

pub const PIN_TTL: Duration = Duration::from_secs(300);
/// 4 hours: long enough for a watch session, short enough that a leaked
/// session does not outlive the evening. Was 24 hours.
pub const SESSION_TTL: Duration = Duration::from_secs(4 * 3600);
pub const MAX_SESSIONS: usize = 64;
pub const FAIL_LIMIT: u32 = 5;
pub const LOCKOUT: Duration = Duration::from_secs(30);

pub trait Clock: Send + Sync {
    fn now(&self) -> Instant;
    fn unix_ms(&self) -> u64;
}

pub struct RealClock;

impl Clock for RealClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn unix_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }
}

pub struct FakeClock {
    now: Mutex<Instant>,
    unix_ms: Mutex<u64>,
}

impl FakeClock {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            now: Mutex::new(Instant::now()),
            unix_ms: Mutex::new(1_700_000_000_000),
        })
    }
    pub fn advance(&self, d: Duration) {
        *self.now.lock() += d;
        *self.unix_ms.lock() += d.as_millis() as u64;
    }
}

impl Clock for FakeClock {
    fn now(&self) -> Instant {
        *self.now.lock()
    }
    fn unix_ms(&self) -> u64 {
        *self.unix_ms.lock()
    }
}

#[derive(Clone, Debug)]
pub struct PinState {
    pub pin: String,
    pub hash: String,
    pub exp: Instant,
    pub exp_unix_ms: u64,
}

#[derive(Clone, Debug)]
pub struct Session {
    pub token: String,
    pub hash: String,
    pub exp: Instant,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RedeemError {
    Unauthorized,
    RateLimited,
}

pub fn sha256_hex(s: &str) -> String {
    hex_encode(&Sha256::digest(s.as_bytes()))
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(H[(b >> 4) as usize] as char);
        out.push(H[(b & 0xf) as usize] as char);
    }
    out
}

pub fn hash_eq(a: &str, b: &str) -> bool {
    let da = Sha256::digest(a.as_bytes());
    let db = Sha256::digest(b.as_bytes());
    da.ct_eq(&db).into()
}

fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    // An RNG failure must never silently mint PIN 000000 or a zero token.
    getrandom::getrandom(&mut buf).expect("system RNG unavailable");
    buf
}

pub fn random_pin() -> String {
    let mut b = [0u8; 4];
    getrandom::getrandom(&mut b).expect("system RNG unavailable");
    // Rejection sampling: modulo bias over 1e6 values is tiny but free to avoid.
    let n = u32::from_le_bytes(b);
    if n >= 4_294_000_000 {
        return random_pin();
    }
    format!("{:06}", n % 1_000_000)
}

/// HMAC-SHA256 hex. The PIN verifier sent to the Worker is HMAC keyed by
/// STREAM_TOKEN, so a leaked verifier cannot be brute-forced offline
/// over the 1e6 PIN space without the stream key.
pub fn hmac_sha256_hex(key: &str, msg: &str) -> String {
    let mut k = key.as_bytes().to_vec();
    if k.len() > 64 {
        k = Sha256::digest(&k).to_vec();
    }
    k.resize(64, 0);
    let ipad: Vec<u8> = k.iter().map(|b| b ^ 0x36).collect();
    let opad: Vec<u8> = k.iter().map(|b| b ^ 0x5c).collect();
    let mut inner = Sha256::new();
    inner.update(&ipad);
    inner.update(msg.as_bytes());
    let mut outer = Sha256::new();
    outer.update(&opad);
    outer.update(inner.finalize());
    hex_encode(&outer.finalize())
}

fn random_session_token() -> String {
    hex_encode(&random_bytes(32))
}

struct Inner {
    pin: Option<PinState>,
    sessions: HashMap<String, Instant>,
    fails: u32,
    lock_until: Option<Instant>,
    unattended_hash: String,
}

pub struct OtpGate {
    clock: Arc<dyn Clock>,
    inner: Mutex<Inner>,
}

impl OtpGate {
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            inner: Mutex::new(Inner {
                pin: None,
                sessions: HashMap::new(),
                fails: 0,
                lock_until: None,
                unattended_hash: String::new(),
            }),
        }
    }

    pub fn mint(&self) -> PinState {
        let pin = random_pin();
        self.install(pin)
    }

    fn install(&self, pin: String) -> PinState {
        let now = self.clock.now();
        let st = PinState {
            hash: sha256_hex(&pin),
            exp: now + PIN_TTL,
            exp_unix_ms: self.clock.unix_ms() + PIN_TTL.as_millis() as u64,
            pin,
        };
        let mut g = self.inner.lock();
        g.pin = Some(st.clone());
        g.fails = 0;
        g.lock_until = None;
        st
    }

    pub fn current_pin(&self) -> Option<PinState> {
        let now = self.clock.now();
        let g = self.inner.lock();
        let st = g.pin.as_ref()?;
        if st.exp <= now {
            return None;
        }
        Some(st.clone())
    }

    /// Keep a live PIN on the wire so new watchers can join without the host clicking.
    pub fn ensure_current(&self) -> PinState {
        if let Some(st) = self.current_pin() {
            return st;
        }
        self.mint()
    }

    pub fn unix_ms(&self) -> u64 {
        self.clock.unix_ms()
    }

    pub fn wire_payload(&self) -> Option<(String, u64)> {
        let st = self.current_pin()?;
        Some((st.hash, st.exp_unix_ms))
    }

    pub fn set_unattended(&self, hash: String) {
        let h = hash.trim().to_ascii_lowercase();
        let mut g = self.inner.lock();
        g.unattended_hash = if h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit()) {
            h
        } else {
            String::new()
        };
    }

    pub fn unattended_hash(&self) -> String {
        self.inner.lock().unattended_hash.clone()
    }

    pub fn redeem(&self, pin: &str) -> Result<Session, RedeemError> {
        let now = self.clock.now();
        let pin = pin.trim();
        {
            let mut g = self.inner.lock();
            if let Some(until) = g.lock_until {
                if now < until {
                    return Err(RedeemError::RateLimited);
                }
                g.lock_until = None;
                g.fails = 0;
            }
            let secret_hash = sha256_hex(pin);
            let pin_ok = g
                .pin
                .as_ref()
                .map(|st| st.exp > now && hash_eq(&st.hash, &secret_hash))
                .unwrap_or(false);
            let unattended_ok =
                !g.unattended_hash.is_empty() && hash_eq(&g.unattended_hash, &secret_hash);
            if !pin_ok && !unattended_ok {
                g.fails += 1;
                if g.fails >= FAIL_LIMIT {
                    g.lock_until = Some(now + LOCKOUT);
                    g.fails = 0;
                }
                return Err(RedeemError::Unauthorized);
            }
            g.fails = 0;
        }
        let token = random_session_token();
        let hash = sha256_hex(&token);
        let exp = now + SESSION_TTL;
        {
            let mut g = self.inner.lock();
            g.sessions.retain(|_, e| *e > now);
            while g.sessions.len() >= MAX_SESSIONS {
                // Evict the session closest to expiry.
                let oldest = g
                    .sessions
                    .iter()
                    .min_by_key(|(_, e)| **e)
                    .map(|(h, _)| h.clone());
                match oldest {
                    Some(h) => {
                        g.sessions.remove(&h);
                    }
                    None => break,
                }
            }
            g.sessions.insert(hash.clone(), exp);
        }
        Ok(Session { token, hash, exp })
    }

    /// Revoke every viewer session (password change, control disabled).
    pub fn revoke_all_sessions(&self) {
        self.inner.lock().sessions.clear();
    }

    pub fn session_ok(&self, token: &str) -> bool {
        if token.is_empty() {
            return false;
        }
        let now = self.clock.now();
        let hash = sha256_hex(token);
        let mut g = self.inner.lock();
        match g.sessions.get(&hash).copied() {
            Some(exp) if exp > now => true,
            Some(_) => {
                g.sessions.remove(&hash);
                false
            }
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mint_is_six_digits() {
        let g = OtpGate::new(FakeClock::new());
        let st = g.mint();
        assert_eq!(st.pin.len(), 6);
        assert!(st.pin.chars().all(|c| c.is_ascii_digit()));
        assert_eq!(st.hash, sha256_hex(&st.pin));
        assert_eq!(g.current_pin().unwrap().pin, st.pin);
    }

    #[test]
    fn redeem_issues_session_and_rejects_wrong_pin() {
        let g = OtpGate::new(FakeClock::new());
        let st = g.mint();
        assert_eq!(g.redeem("00000x").unwrap_err(), RedeemError::Unauthorized);
        let sess = g.redeem(&st.pin).unwrap();
        assert!(g.session_ok(&sess.token));
        assert!(!g.session_ok("nope"));
        assert!(!g.session_ok(""));
    }

    #[test]
    fn regenerate_invalidates_previous_pin() {
        let g = OtpGate::new(FakeClock::new());
        let a = g.mint();
        let b = g.mint();
        assert_ne!(a.pin, b.pin);
        assert_eq!(g.redeem(&a.pin).unwrap_err(), RedeemError::Unauthorized);
        assert!(g.redeem(&b.pin).is_ok());
    }

    #[test]
    fn expire_after_five_minutes() {
        let clock = FakeClock::new();
        let g = OtpGate::new(clock.clone());
        let st = g.mint();
        clock.advance(PIN_TTL + Duration::from_secs(1));
        assert!(g.current_pin().is_none());
        assert_eq!(g.redeem(&st.pin).unwrap_err(), RedeemError::Unauthorized);
    }

    #[test]
    fn rate_limits_repeated_wrong_pin() {
        let clock = FakeClock::new();
        let g = OtpGate::new(clock.clone());
        let st = g.mint();
        let wrong = if st.pin.ends_with('0') {
            "000001"
        } else {
            "000000"
        };
        for _ in 0..FAIL_LIMIT {
            assert_eq!(g.redeem(wrong).unwrap_err(), RedeemError::Unauthorized);
        }
        assert_eq!(g.redeem(wrong).unwrap_err(), RedeemError::RateLimited);
        assert_eq!(g.redeem(&st.pin).unwrap_err(), RedeemError::RateLimited);
        clock.advance(LOCKOUT + Duration::from_secs(1));
        assert!(g.redeem(&st.pin).is_ok());
    }

    #[test]
    fn session_expires() {
        let clock = FakeClock::new();
        let g = OtpGate::new(clock.clone());
        let st = g.mint();
        let sess = g.redeem(&st.pin).unwrap();
        clock.advance(SESSION_TTL + Duration::from_secs(1));
        assert!(!g.session_ok(&sess.token));
    }

    #[test]
    fn ensure_current_remints_after_pin_expires() {
        let clock = FakeClock::new();
        let g = OtpGate::new(clock.clone());
        let a = g.mint();
        clock.advance(PIN_TTL + Duration::from_secs(1));
        assert!(g.current_pin().is_none());
        let b = g.ensure_current();
        assert_ne!(a.pin, b.pin);
        assert_eq!(g.current_pin().unwrap().pin, b.pin);
    }

    #[test]
    fn session_lasts_four_hours_after_redeem() {
        let clock = FakeClock::new();
        let g = OtpGate::new(clock.clone());
        let st = g.mint();
        let sess = g.redeem(&st.pin).unwrap();
        clock.advance(Duration::from_secs(3 * 3600));
        assert!(
            g.session_ok(&sess.token),
            "redeemed PIN session must still be valid 3h later"
        );
        clock.advance(Duration::from_secs(2 * 3600));
        assert!(!g.session_ok(&sess.token));
    }

    #[test]
    fn unattended_password_works_after_pin_expires() {
        let clock = FakeClock::new();
        let g = OtpGate::new(clock.clone());
        let st = g.mint();
        g.set_unattended(sha256_hex("s3cret!!"));
        clock.advance(PIN_TTL + Duration::from_secs(1));
        assert_eq!(g.redeem(&st.pin).unwrap_err(), RedeemError::Unauthorized);
        let sess = g.redeem("s3cret!!").unwrap();
        assert!(g.session_ok(&sess.token));
        g.set_unattended(String::new());
        assert_eq!(g.redeem("s3cret!!").unwrap_err(), RedeemError::Unauthorized);
    }
}
