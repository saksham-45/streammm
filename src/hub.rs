//! One encode, N subscribers.
//!
//! Seamless rules:
//! - The hub caches the current GOP (keyframe fragment plus every fragment
//!   since) so a late joiner or a reconnecting publisher starts decoding
//!   immediately instead of appending an undecodable P-fragment.
//! - A subscriber that falls behind is resynced at the next keyframe.
//!   Dropping an arbitrary middle fragment would corrupt every dependent
//!   fragment after it, so overflow clears the queue and waits for IDR.
//! - Queues are budgeted in bytes as well as count, so a slow consumer
//!   holds a bounded slice of time, not many seconds of stale video.
//! - Media carries its packed wire envelope (`packed`) computed once at
//!   publish; fan-out to N viewers is refcount clones only.

use crate::frame::{is_keyframe_fragment, video_track_ids};
use crate::protocol::{pack_media, TYPE_FRAG, TYPE_INIT, TYPE_JPEG, TYPE_SNAP};
use bytes::Bytes;
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Notify;

/// GOP cache ceiling. At 50 Mbps a 0.5 s GOP is about 3 MB; this leaves
/// headroom for longer GOP settings while bounding late-join replay.
const GOP_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
const GOP_CACHE_MAX_FRAGS: usize = 120;

#[derive(Clone, Debug)]
pub struct Media {
    pub kind: u8,
    pub data: Bytes,
    /// Wire envelope: 1 type byte plus `data`, packed once at publish.
    pub packed: Bytes,
    pub width: u32,
    pub height: u32,
    pub keyframe: bool,
}

impl Media {
    fn new(kind: u8, data: Bytes, width: u32, height: u32, keyframe: bool) -> Self {
        let packed = Bytes::from(pack_media(kind, &data));
        Self {
            kind,
            data,
            packed,
            width,
            height,
            keyframe,
        }
    }
}

struct Client {
    q: VecDeque<Media>,
    cap: usize,
    byte_cap: usize,
    bytes: usize,
    notify: Arc<Notify>,
    /// Overflowed or joined mid-GOP: drop fragments until the next IDR.
    need_keyframe: bool,
    has_init: bool,
    /// Kind mask: bit `1 << kind`. Snapshots only go to subscribers that
    /// asked for them (the publisher), never to local viewers/recorder.
    kinds: u16,
}

impl Client {
    fn push(&mut self, media: Media) {
        self.bytes += media.data.len();
        self.q.push_back(media);
        self.notify.notify_one();
    }
    fn clear_queue(&mut self) {
        self.q.clear();
        self.bytes = 0;
    }
    fn full(&self, incoming: usize) -> bool {
        self.q.len() >= self.cap || self.bytes + incoming > self.byte_cap
    }
}

struct Inner {
    latest: Option<Media>,
    snap: Option<Media>,
    init: Option<Media>,
    gop: VecDeque<Media>,
    gop_bytes: usize,
    video_tracks: Vec<u32>,
    awaiting_first_frag: bool,
    width: u32,
    height: u32,
    subs: HashMap<u64, Arc<Mutex<Client>>>,
    next_id: u64,
    gen: u64,
    ts: VecDeque<Instant>,
    last_at: Option<Instant>,
}

#[derive(Clone)]
pub struct Hub {
    inner: Arc<Mutex<Inner>>,
}

pub struct Subscriber {
    hub: Hub,
    id: u64,
    notify: Arc<Notify>,
    q: Arc<Mutex<Client>>,
}

pub const KIND_MEDIA: u16 = (1 << TYPE_INIT) | (1 << TYPE_FRAG) | (1 << TYPE_JPEG);
pub const KIND_ALL: u16 = KIND_MEDIA | (1 << TYPE_SNAP);

impl Hub {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                latest: None,
                snap: None,
                init: None,
                gop: VecDeque::new(),
                gop_bytes: 0,
                video_tracks: Vec::new(),
                awaiting_first_frag: false,
                width: 0,
                height: 0,
                subs: HashMap::new(),
                next_id: 1,
                gen: 0,
                ts: VecDeque::new(),
                last_at: None,
            })),
        }
    }

    pub fn publish_init(&self, data: Bytes, w: u32, h: u32) {
        let media = Media::new(TYPE_INIT, data, w, h, false);
        let mut g = self.inner.lock();
        g.video_tracks = video_track_ids(&media.data);
        g.init = Some(media.clone());
        // A new init invalidates every fragment from the previous encode.
        g.latest = None;
        g.gop.clear();
        g.gop_bytes = 0;
        g.awaiting_first_frag = true;
        g.gen += 1;
        if w > 0 {
            g.width = w;
            g.height = h;
        }
        g.last_at = Some(Instant::now());
        Self::fanout(&mut g, media);
    }

    pub fn publish_unit(&self, kind: u8, data: Bytes, w: u32, h: u32) {
        let mut g = self.inner.lock();
        let keyframe = if kind == TYPE_FRAG {
            // ffmpeg with frag_keyframe guarantees the first fragment after
            // an init starts with an IDR even when box parsing cannot tell.
            g.awaiting_first_frag || is_keyframe_fragment(&data, &g.video_tracks)
        } else {
            kind == TYPE_JPEG
        };
        if kind == TYPE_FRAG {
            g.awaiting_first_frag = false;
        }
        let media = Media::new(kind, data, w, h, keyframe);
        // TYPE_SNAP is for the Worker LLM only. Fan it out to subscribers
        // that asked for it, but never treat it as the live fragment.
        if kind == TYPE_SNAP {
            g.snap = Some(media.clone());
        }
        if kind != TYPE_INIT && kind != TYPE_SNAP {
            let now = Instant::now();
            g.last_at = Some(now);
            g.ts.push_back(now);
            while g
                .ts
                .front()
                .is_some_and(|t| now.duration_since(*t).as_secs_f64() > 2.0)
            {
                g.ts.pop_front();
            }
            if w > 0 {
                g.width = w;
                g.height = h;
            }
            g.latest = Some(media.clone());
            if kind == TYPE_FRAG {
                if keyframe {
                    g.gop.clear();
                    g.gop_bytes = 0;
                }
                if keyframe || !g.gop.is_empty() {
                    g.gop_bytes += media.data.len();
                    g.gop.push_back(media.clone());
                    if g.gop_bytes > GOP_CACHE_MAX_BYTES || g.gop.len() > GOP_CACHE_MAX_FRAGS {
                        // Too large to replay: late joiners wait for the
                        // next keyframe instead of getting a partial GOP.
                        g.gop.clear();
                        g.gop_bytes = 0;
                    }
                }
            } else {
                g.gop.clear();
                g.gop_bytes = 0;
            }
        }
        Self::fanout(&mut g, media);
    }

    fn fanout(g: &mut Inner, media: Media) {
        for c in g.subs.values() {
            let mut client = c.lock();
            if client.kinds & (1u16 << media.kind) == 0 {
                continue;
            }
            match media.kind {
                TYPE_INIT => {
                    client.clear_queue();
                    client.need_keyframe = false;
                    client.has_init = true;
                    client.push(media.clone());
                }
                TYPE_FRAG => {
                    if client.need_keyframe && !media.keyframe {
                        continue;
                    }
                    if client.full(media.data.len()) {
                        // Resync at the live edge. Keeping any queued
                        // fragment and dropping a later one would break
                        // the reference chain; a clean jump to IDR (now
                        // or at the next keyframe) decodes immediately.
                        client.clear_queue();
                        // The cleared queue may have held an unsent init;
                        // force a resend at the resync keyframe. A
                        // duplicate init is a no-op in the player.
                        client.has_init = false;
                        if !media.keyframe {
                            client.need_keyframe = true;
                            continue;
                        }
                    }
                    if client.need_keyframe && media.keyframe {
                        client.need_keyframe = false;
                        if !client.has_init {
                            if let Some(init) = &g.init {
                                let init = init.clone();
                                client.has_init = true;
                                client.push(init);
                            }
                        }
                    }
                    client.push(media.clone());
                }
                _ => {
                    // JPEG and snapshot units are self-contained: dropping
                    // the oldest is safe and keeps the newest frame.
                    while client.full(media.data.len()) {
                        match client.q.pop_front() {
                            Some(old) => client.bytes -= old.data.len(),
                            None => break,
                        }
                    }
                    client.push(media.clone());
                }
            }
        }
    }

    fn subscribe_inner(&self, cap: usize, kinds: u16, seed_snapshot: bool) -> Subscriber {
        let notify = Arc::new(Notify::new());
        let cap = cap.max(1);
        let client = Arc::new(Mutex::new(Client {
            q: VecDeque::new(),
            cap,
            // About 1 MB per queued unit, at least 4 MB: at 100 ms
            // fragments and 20 Mbps a unit is about 250 KB, so the count
            // cap binds first; the byte cap catches 50 Mbps bursts.
            byte_cap: (cap * 1024 * 1024).max(4 * 1024 * 1024),
            bytes: 0,
            notify: notify.clone(),
            need_keyframe: false,
            has_init: false,
            kinds,
        }));
        let mut g = self.inner.lock();
        if seed_snapshot {
            let mut c = client.lock();
            if let Some(init) = &g.init {
                c.has_init = true;
                let init = init.clone();
                c.push(init);
                if g.gop.is_empty() {
                    // Mid-GOP with no replayable cache: wait for IDR rather
                    // than appending fragments that cannot decode.
                    c.need_keyframe = true;
                } else {
                    // Replay must fit even if it exceeds the live cap.
                    c.cap = c.cap.max(g.gop.len() + 4);
                    c.byte_cap = c.byte_cap.max(g.gop_bytes + 1024 * 1024);
                    for frag in g.gop.iter() {
                        let frag = frag.clone();
                        c.push(frag);
                    }
                }
            } else if let Some(lat) = &g.latest {
                if lat.kind == TYPE_JPEG {
                    let lat = lat.clone();
                    c.push(lat);
                }
            }
        }
        if !seed_snapshot {
            // Joining live without a snapshot: fragments before the next
            // keyframe cannot decode, and init is resent at that keyframe.
            client.lock().need_keyframe = true;
        }
        let id = g.next_id;
        g.next_id += 1;
        g.subs.insert(id, client.clone());
        Subscriber {
            hub: self.clone(),
            id,
            notify,
            q: client,
        }
    }

    /// Live units only, no snapshot. Recorder and tests.
    pub fn subscribe(&self, cap: usize) -> Subscriber {
        self.subscribe_inner(cap, KIND_ALL, false)
    }

    pub fn subscribe_kinds(&self, cap: usize, kinds: u16) -> Subscriber {
        self.subscribe_inner(cap, kinds, false)
    }

    /// Atomically subscribe and seed init plus the cached GOP under the
    /// same lock, so no fragment can be lost or reordered between the
    /// snapshot and live fan-out. This is the late-join path.
    pub fn subscribe_snapshot(&self, cap: usize, kinds: u16) -> Subscriber {
        self.subscribe_inner(cap, kinds, true)
    }

    pub fn init_segment(&self) -> Option<Bytes> {
        self.inner.lock().init.as_ref().map(|m| m.data.clone())
    }

    /// Init plus cached GOP for snapshot decoding: init plus a lone
    /// P-fragment does not decode.
    pub fn snapshot_units(&self) -> Option<(Bytes, Vec<Media>)> {
        let g = self.inner.lock();
        let init = g.init.as_ref()?.data.clone();
        if g.gop.is_empty() {
            return None;
        }
        Some((init, g.gop.iter().cloned().collect()))
    }

    pub fn latest(&self) -> Option<Media> {
        self.inner.lock().latest.clone()
    }

    pub fn last_snap(&self) -> Option<Media> {
        self.inner.lock().snap.clone()
    }

    pub fn size(&self) -> (u32, u32) {
        let g = self.inner.lock();
        (g.width, g.height)
    }

    pub fn last_media_age_s(&self) -> Option<f64> {
        self.inner.lock().last_at.map(|t| t.elapsed().as_secs_f64())
    }

    pub fn fps(&self) -> f64 {
        let mut g = self.inner.lock();
        let now = Instant::now();
        while g
            .ts
            .front()
            .is_some_and(|t| now.duration_since(*t).as_secs_f64() > 2.0)
        {
            g.ts.pop_front();
        }
        g.ts.len() as f64 / 2.0
    }

    pub fn clients(&self) -> usize {
        self.inner.lock().subs.len()
    }

    pub fn generation(&self) -> u64 {
        self.inner.lock().gen
    }

    pub fn clear(&self) {
        let mut g = self.inner.lock();
        g.latest = None;
        g.snap = None;
        g.init = None;
        g.gop.clear();
        g.gop_bytes = 0;
        g.video_tracks.clear();
        g.awaiting_first_frag = false;
        g.ts.clear();
        g.last_at = None;
        g.gen += 1;
        for c in g.subs.values() {
            let mut client = c.lock();
            client.clear_queue();
            client.has_init = false;
            client.need_keyframe = true;
            client.notify.notify_one();
        }
    }

    fn unsubscribe(&self, id: u64) {
        self.inner.lock().subs.remove(&id);
    }
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

impl Subscriber {
    pub fn try_recv(&self) -> Option<Media> {
        let mut c = self.q.lock();
        let m = c.q.pop_front()?;
        c.bytes -= m.data.len();
        Some(m)
    }

    pub async fn recv(&self) -> Option<Media> {
        loop {
            if let Some(m) = self.try_recv() {
                return Some(m);
            }
            self.notify.notified().await;
            if self.q.lock().q.is_empty() && !self.hub.inner.lock().subs.contains_key(&self.id) {
                return None;
            }
        }
    }
}

impl Drop for Subscriber {
    fn drop(&mut self) {
        self.hub.unsubscribe(self.id);
        self.notify.notify_one();
    }
}

pub fn kind_for_mode(mode: &str, is_init: bool) -> u8 {
    if mode == "mjpeg" {
        TYPE_JPEG
    } else if is_init {
        TYPE_INIT
    } else {
        TYPE_FRAG
    }
}

static FRAME_SEQ: AtomicU64 = AtomicU64::new(0);

#[allow(dead_code)]
pub fn next_seq() -> u64 {
    FRAME_SEQ.fetch_add(1, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{TYPE_FRAG, TYPE_SNAP};

    #[test]
    fn overflow_resyncs_at_next_keyframe_not_mid_gop() {
        let hub = Hub::new();
        let sub = hub.subscribe(2);
        hub.publish_init(Bytes::from_static(b"init"), 1920, 1080);
        // First fragment after init is the keyframe; queue: init, k
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"k"), 0, 0);
        // Overflow on a dependent fragment: queue cleared, wait for IDR.
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"p1"), 0, 0);
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"p2"), 0, 0);
        assert!(
            sub.try_recv().is_none(),
            "stale queue must be dropped whole"
        );
        // A synthetic non-key fragment stays dropped.
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"p3"), 0, 0);
        assert!(sub.try_recv().is_none());
    }

    #[test]
    fn late_join_gets_init_plus_cached_gop_atomically() {
        let hub = Hub::new();
        hub.publish_init(Bytes::from_static(b"init"), 1920, 1080);
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"k"), 0, 0);
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"p1"), 0, 0);
        let sub = hub.subscribe_snapshot(8, KIND_MEDIA);
        let mut got = Vec::new();
        while let Some(m) = sub.try_recv() {
            got.push((m.kind, m.data.clone()));
        }
        assert_eq!(got.len(), 3);
        assert_eq!(got[0].0, TYPE_INIT);
        assert_eq!(&got[1].1[..], b"k");
        assert_eq!(&got[2].1[..], b"p1");
        // Live fragments continue after the snapshot with no gap.
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"p2"), 0, 0);
        assert_eq!(&sub.try_recv().unwrap().data[..], b"p2");
    }

    #[test]
    fn new_init_invalidates_stale_gop() {
        let hub = Hub::new();
        hub.publish_init(Bytes::from_static(b"init1"), 1920, 1080);
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"k1"), 0, 0);
        hub.publish_init(Bytes::from_static(b"init2"), 1280, 720);
        let sub = hub.subscribe_snapshot(8, KIND_MEDIA);
        let first = sub.try_recv().unwrap();
        assert_eq!(&first.data[..], b"init2");
        assert!(
            sub.try_recv().is_none(),
            "no fragment from the old encode may follow the new init"
        );
        assert!(hub.latest().is_none());
    }

    #[test]
    fn snap_only_reaches_subscribers_that_asked() {
        let hub = Hub::new();
        let viewer = hub.subscribe_kinds(8, KIND_MEDIA);
        let publisher = hub.subscribe_kinds(8, KIND_ALL);
        hub.publish_unit(TYPE_SNAP, Bytes::from_static(b"\xff\xd8"), 0, 0);
        assert!(viewer.try_recv().is_none());
        assert_eq!(publisher.try_recv().unwrap().kind, TYPE_SNAP);
    }

    #[test]
    fn empty_hub_has_no_media_age() {
        let hub = Hub::new();
        assert!(hub.last_media_age_s().is_none());
    }

    #[test]
    fn init_stored_and_latest_updated() {
        let hub = Hub::new();
        hub.publish_init(Bytes::from_static(b"init"), 1920, 1080);
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"f1"), 0, 0);
        assert_eq!(&hub.init_segment().unwrap()[..], b"init");
        assert_eq!(&hub.latest().unwrap().data[..], b"f1");
        assert_eq!(hub.size(), (1920, 1080));
        assert!(hub.last_media_age_s().unwrap() < 1.0);
    }

    #[test]
    fn snapshot_fans_out_but_does_not_replace_latest_fragment() {
        let hub = Hub::new();
        let sub = hub.subscribe(8);
        hub.publish_init(Bytes::from_static(b"init"), 1920, 1080);
        hub.publish_unit(TYPE_FRAG, Bytes::from_static(b"f1"), 0, 0);
        hub.publish_unit(TYPE_SNAP, Bytes::from_static(b"\xff\xd8"), 0, 0);
        assert_eq!(hub.latest().unwrap().kind, TYPE_FRAG);
        assert_eq!(&hub.latest().unwrap().data[..], b"f1");
        let mut kinds = Vec::new();
        while let Some(m) = sub.try_recv() {
            kinds.push(m.kind);
        }
        assert!(kinds.contains(&TYPE_SNAP));
        assert!(kinds.contains(&TYPE_FRAG));
    }
}
