# Stream audit: seamless, fast, secure without Tailscale

Date: 2026-12-15. Branch: `fm/stream-seamless`. Scope: Rust origin, local
web player, Cloudflare Worker + Durable Object + watch player, tests.

Verdict: the topology was already right. One outbound publisher WebSocket
from the origin to Cloudflare, Durable Object fan-out to viewers, no
Tailscale, no inbound ports. What broke seamlessness was fragment
granularity, drop policy, late-join correctness, queue sizing, and player
buffer management. What broke security was fail-open auth boundaries.
Both are fixed below; the topology did not change.

## The core playback bugs (all fixed)

1. Fragment equaled whole GOP. 0.5 s of structural latency before any
   byte could leave the origin, cross Cloudflare, or append to MSE.
   Fix: `-frag_duration 100000` (100 ms fragments), GOP stays 15 frames
   purely as the keyframe interval. Verified with real ffmpeg,
   audio + video: 30 fragments in 3 s, 6 keyframes, overhead ~0.14%.
2. Drop-oldest dropped dependent P-fragments and corrupted decode until
   the next keyframe, in the hub, the publisher, the Durable Object, and
   both players. Fix: keyframe detection by parsing fMP4 boxes
   (`moov/trak` video track IDs, `moof/traf/tfhd/trun` sample flags;
   audio sync samples cannot fake a video keyframe). Overflow clears
   the stale queue whole and resumes only at an IDR, resending init.
3. Late join was undecodable: init plus the latest (usually P) fragment.
   Fix: cache the current GOP (init + keyframe + every fragment since)
   in the hub and the Durable Object; subscribe-and-seed is atomic
   under one lock, so no fragment is lost, duplicated, or reordered.
   Cache clears on new init and on publisher close, so no stale or
   cross-generation pairing.
4. No backpressure in the Durable Object. Workers `send()` queues; it
   does not throw when a viewer is behind, and there is no
   `bufferedAmount` on server sockets. A slow viewer queued unbounded
   stale video. Fix: ack-based flow control. The player acks fragment
   count and bytes every 5 fragments; a viewer more than 40 fragments
   or 8 MB behind drops to the next keyframe; hopeless viewers are
   closed with 1013 and reconnect at the live edge. Viewer cap 16.
5. Queues counted in fragments equaled many seconds of stale video
   (publisher 32 = ~16 s). Fix: byte + count budgets everywhere
   (publisher 16, local WS 16, player pending 40 / 8 MB with resync
   instead of middle-drop).
6. Players never evicted the SourceBuffer (Cloudflare) or only on
   timeupdate (local), so long sessions hit MSE quota and rebuilt
   everything with a freeze. Fix: periodic eviction behind the
   playhead, quota evict-and-retry once before any rebuild.
7. No stall watchdog: recovery only ran when data arrived, so a silent
   stall froze forever. Fix: 250 ms watchdog in both players, tiered
   playbackRate, hard seek past 3 s lead or into a buffered gap,
   reconnect on 4 s of silence, visibility handling (drop backlog when
   hidden, resync at live edge when visible).
8. Socket races resurrected dead players and created duplicate sockets
   appending duplicate fragments. Fix: generation counters and socket
   identity guards on every handler, exponential backoff with jitter,
   stop-and-show-PIN-gate on auth close 4401.
9. Fragments could append before init; duplicate init wiped the buffer;
   codec level was guessed too low for 4K. Fix: init gating, duplicate
   init is a no-op, highest codec level first, ManagedMediaSource uses
   `srcObject` on iOS.
10. Publisher send-timeout skipped a fragment on a possibly half-written
    frame. Fix: timeout is fatal to the session; reconnect is fast
    (jittered backoff capped at 10 s, reset after a healthy session,
    5 s connect timeout, TCP_NODELAY) and resends init + GOP while
    viewers stay connected to the Durable Object.
11. Copy chain per fragment (framer, pack, frame encode, per viewer,
    player slice). Fix: packed envelope computed once at publish,
    refcount fan-out, vectored WS writes, `subarray` views in players,
    tagged sockets in the Durable Object (no attachment deserialize per
    peer per fragment), snapshot units only to subscribers that asked.
12. Bulk traffic (thumbs, clipboard, files) shared the video path with
    no caps. Fix: size caps, thumbs skipped for lagging viewers,
    per-connection rate limits by message type, quality changes are
    controller-only and debounced (they restart capture for everyone).

## Security fixes

- Config GET leaked the host token, LLM API key, and the publish URL
  with the stream key. Now redacted (`token_set` / `api_key_set` flags;
  empty values on POST preserve stored secrets). Config file writes are
  atomic with mode 0600.
- Non-loopback bind with an empty host token now refuses to start.
  Host-header allowlist blocks DNS rebinding against the loopback UI.
- Local WS overwrites any client-supplied `session` field with the
  authenticated session (was spoofable). Control, file, display, voice,
  computer-use, quality, and revoke are controller-gated at the origin.
- PIN and unattended verifiers sent to the Worker are HMAC-SHA256 keyed
  by `STREAM_TOKEN`, not unsalted SHA-256 of a 6-digit PIN (trivially
  brute-forced offline if leaked). Legacy hash accepted only when no
  HMAC verifier is present, for deploy transition.
- Publisher auth is `Authorization: Bearer` header only; the key never
  travels in a URL. Legacy `?token=` in the configured publish URL is
  stripped and used as the header value. Publish URL must be `wss://`
  (loopback `ws://` excepted).
- Sessions: 4 hours (was 24), capped at 64 with expiry pruning, revoked
  on password change and control disable. Cookie-only: the token is
  never in a response body or URL. Worker cookie is
  `Secure; HttpOnly; SameSite=Strict`. Attachments store the session
  hash, not the raw token. Auth validated once at connect and checked
  synchronously per message, so input ordering is preserved.
- OTP lockout is per-IP (a global lockout let any attacker keep the
  real viewer out forever), plus a high global cap. Host login is
  rate-limited. RNG failure is loud instead of minting PIN `000000`.
- `?room=` no longer mints Durable Objects in production (cost/quota
  DoS, rate-limit reset by rotation). Tests opt in with
  `ALLOW_TEST_ROOMS=on`.
- CORS `*` removed everywhere; the player is same-origin. Player HTML
  and static assets get ETag revalidation, nosniff, referrer-policy,
  frame denial. API responses are `no-store`.
- Message and body size caps on every path (viewer WS 256 KB,
  publisher 2 MB, snapshot 2 MB, JSON bodies 1-16 KB by route, local WS
  frames 1 MiB with RFC mask/fragmentation enforcement).
- LLM ask/analyze: per-session rate limits, single-flight, 20 s abort
  timeout, 500-char question cap, generic 502 to viewers, analysis only
  armed while a viewer is connected.
- Host clipboard is not read when no remote controller session exists.

## Deploy order (matters)

1. Origin first. It sends the publisher token as a header, which the
   current Worker already accepts, and sends HMAC PIN verifiers, which
   the current Worker does not understand yet. So: deploy the Worker
   and origin together if you can; if you must sequence, expect PIN
   redeem to fail between an origin-only deploy and the Worker deploy.
   Safest sequence: deploy Worker first (it accepts both legacy hash
   and HMAC, and header auth; the old origin's query-token publish will
   be rejected, so the stream is down until step 2), then restart the
   origin. Downtime is one origin restart either way.
2. Set `EDGE_PUBLIC=on` in `cloudflare/wrangler.jsonc` vars (or the
   dashboard) when ready; default `off` is the kill switch.
3. Rotate `STREAM_TOKEN` if it ever sat in a URL in logs, and rotate
   the PIN/password verifiers by regenerating the PIN: old unsalted
   hashes may exist in Durable Object storage from before this change.

## Residual risks and deliberate non-goals

- Single encode, no ABR. A viewer on a weak connection now resyncs at
  keyframes instead of corrupting, but still receives the full bitrate
  when caught up. Two encodes (high/low) with per-viewer selection in
  the Durable Object is the correct next step. Balanced (8 Mbps) is the
  safer default for the Cloudflare path; Quality stays opt-in.
- Bulk file/clipboard transfer still shares the publisher socket.
  Caps and rate limits bound the damage; a separate bulk channel is
  the full fix.
- Encoder filter chain still scales in software, and that is correct for
  this pipeline as measured on the M1 Pro capture Mac (ffmpeg 8.1.2,
  4K30 source, H.264 VideoToolbox, 6 s runs, best of 3):
  `fps` quoting is the fastest path at about 60.4 fps, against 49.8 fps
  with no scale/fps filter at all (4K passthrough) and 107.7 fps at
  720p. Decode plus software scale alone runs at about 224 fps, so the
  scaler is not the bottleneck; output area is. `scale_vt` cannot be
  used: a hardware frame reaches `h264_videotoolbox` as
  `videotoolbox_vld`, and the encoder rejects it with `-22` (verified),
  while `hwupload` needs an explicit device. The raw scale in the filter
  graph is therefore already the hardware scaler, and dropping the
  filter makes things slower. No change made; keep the filter.
- VideoToolbox fallback is no longer silent: a capture error now runs a
  hardware-only probe (`-allow_sw 0`) and reports whether this Mac has a
  hardware H.264 session or is encoding in software, so a VM or a
  degraded GPU is visible in `capture.error` instead of inferred.
  Verified on the M1 Pro: hardware session OK. ffmpeg itself logs nothing
  about the choice, so a probe is the only honest signal.
- Screen Recording refusal is explained, not guessed: ffmpeg often keeps
  emitting frames (black) or dies with a bare `Operation not permitted`.
  Capture errors now quote the last ffmpeg stderr line and name the
  privacy pane, and a missing input is distinguished from a TCC refusal
  (both real messages are pinned by tests).
- Worker-signed session assertions were considered and rejected: the
  stream key lives in the Worker, so a compromised Worker could forge
  assertions anyway. Cloudflare is transport plus first auth gate;
  origin-side controller gating is the second.
- Empty host token on loopback remains open local-dev mode, now behind
  the Host allowlist. Set a token if anything else on the machine is
  untrusted.
- `tsc` is now a real gate: `npm run check` in `cloudflare/` generates
  `worker-configuration.d.ts` and runs `tsc --noEmit`. The six
  "narrowing errors" were real drift, not cosmetic: the bare
  `DurableObjectNamespace` meant `DurableObjectNamespace<undefined>`.
  `test/support/env.ts` is deliberately excluded from `tsc`, so a local
  Env that drifts from the generated one fails the typecheck.
- clippy is clean (`--all-targets`, 0 warnings). Two lints are
  suppressed with reasons: `duplicated_attributes` (linking several
  frameworks repeats `#[link(kind = "framework")]`; clippy's fix would
  unlink them) and `too_many_arguments` on `App::build`.
  `new_without_default` had suggested deleting a live function. 56
  rustfmt diffs are pre-existing across the repo and were left alone to
  keep this diff reviewable.
- The WOL test passes on the Mac (LAN broadcast permitted). It only
  failed in a sandbox whose network blocks broadcast; it was never a
  real defect, so no change was made.

## Verification

- Rust lib: 161 passed, 0 failed (WOL included; the earlier single
  failure was a sandbox without LAN broadcast).
- Rust integration: http_api 23, player_contract 7, stress 7, all pass.
- clippy `--all-targets`: 0 warnings.
- Cloudflare: 43 passed (room + llm), including HMAC redeem,
  stale-cache, keyframe-parser, query-token-rejection tests.
  `tsc --noEmit` exits 0 from a clean checkout via `npm run check`, and
  fails if the local `Env` drifts from the generated one.
- Real ffmpeg (libx264 + AAC): 100 ms fragments, 0.5 s keyframes,
  keyframe-flag parsing matches the encoder output.
- Measured on the M1 Pro capture Mac (ffmpeg 8.1.2): encoder throughput
  and `scale_vt` rejection as described above; hardware-only
  VideoToolbox probe returns OK.

## Previously out of scope, still not verified here

- Live Cloudflare deploy and browser MSE playback end to end for this
  round of changes. Both were verified in the earlier session (iPhone
  Chrome unlock, live stream from the Mac), and none of these changes
  touch the player or the Durable Object fan-out; re-run `./deploy.sh`
  and load the watch page to confirm before relying on it.
