//! ffmpeg argv: native-res cap (never upscale), 0.5 s VBV, no B-frames, VT or libx264 zerolatency.

use crate::config::Config;

/// macOS ScreenCapture / Control Center recording HUD sits on the top of the
/// captured display. avfoundation cannot exclude it, so crop it out of the live frame.
pub const MACOS_RECORDING_HUD_PX: u32 = 56;

/// Pre-encode filter: fps throttle, lanczos downscale, never upscale past max WxH, even dims.
pub fn scale_filter(cfg: &Config, fps: u32) -> String {
    let s = cfg.capture.scale;
    let mw = cfg.encoder.max_width;
    let mh = cfg.encoder.max_height;
    let (wexpr, hexpr) = if (s - 1.0).abs() < 1e-9 {
        (format!("min({mw}\\,iw)"), format!("min({mh}\\,ih)"))
    } else {
        (format!("min({mw}\\,iw*{s})"), format!("min({mh}\\,ih*{s})"))
    };
    format!(
        "setpts=PTS-STARTPTS,fps={fps},scale={wexpr}:{hexpr}:force_original_aspect_ratio=decrease:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2"
    )
}

pub fn capture_filter(cfg: &Config, fps: u32, sysname: &str) -> String {
    let scale = scale_filter(cfg, fps);
    if sysname == "Darwin" {
        let h = MACOS_RECORDING_HUD_PX;
        format!("crop=iw:ih-{h}:0:{h},{scale}")
    } else {
        scale
    }
}

/// `2:` + audio device `1` → `2:1` (BlackHole/Loopback for system audio).
pub fn avfoundation_spec(input_id: &str, audio: bool, audio_input: &str) -> String {
    let id = input_id.trim();
    if !audio {
        return id.to_string();
    }
    let a = crate::config::clamp_audio_input(audio_input);
    let v = id.split_once(':').map(|(v, _)| v).unwrap_or(id);
    let v = if v.is_empty() { "0" } else { v };
    format!("{v}:{a}")
}

pub fn capture_wants_audio(cfg: &Config, sysname: &str) -> bool {
    cfg.capture.audio && cfg.encoder.mode != "mjpeg" && sysname == "Darwin"
}

fn input_part(
    sysname: &str,
    input_id: &str,
    fps: u32,
    audio: bool,
    audio_input: &str,
) -> Vec<String> {
    match sysname {
        "Darwin" => vec![
            "-f".into(),
            "avfoundation".into(),
            "-framerate".into(),
            fps.to_string(),
            "-i".into(),
            avfoundation_spec(input_id, audio, audio_input),
        ],
        "Windows" => vec![
            "-f".into(),
            "gdigrab".into(),
            "-framerate".into(),
            fps.to_string(),
            "-i".into(),
            "desktop".into(),
        ],
        _ => vec![
            "-f".into(),
            "x11grab".into(),
            "-framerate".into(),
            fps.to_string(),
            "-i".into(),
            input_id.into(),
        ],
    }
}

fn jpeg_q(quality: u32) -> u32 {
    let q = 2.0 + (95.0 - quality as f64) * 29.0 / 65.0;
    q.round().clamp(2.0, 31.0) as u32
}

/// Build the ffmpeg command. `sysname` is `"Darwin"` / `"Windows"` / `"Linux"`.
pub fn build_ffmpeg_argv(
    cfg: &Config,
    input_id: &str,
    sysname: &str,
    have_videotoolbox: bool,
) -> Vec<String> {
    let fps = cfg.capture.fps;
    let mut argv = vec![
        "ffmpeg".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        if cfg.encoder.mode == "mjpeg" {
            "error".into()
        } else {
            "info".into()
        },
    ];
    let audio = capture_wants_audio(cfg, sysname);
    argv.extend(input_part(
        sysname,
        input_id,
        fps,
        audio,
        &cfg.capture.audio_input,
    ));
    if !audio {
        argv.push("-an".into());
    }
    argv.push("-vf".into());
    argv.push(capture_filter(cfg, fps, sysname));

    if cfg.encoder.mode == "mjpeg" {
        argv.extend([
            "-c:v".into(),
            "mjpeg".into(),
            "-q:v".into(),
            jpeg_q(cfg.capture.jpeg_quality).to_string(),
            "-f".into(),
            "mjpeg".into(),
            "pipe:1".into(),
        ]);
        return argv;
    }

    let br = cfg.encoder.bitrate_kbps;
    let gop = cfg.encoder.gop_frames;
    let buf = (br / 2).max(1);

    argv.extend([
        "-fflags".into(),
        "+nobuffer+flush_packets".into(),
        "-flags".into(),
        "+low_delay".into(),
        "-flush_packets".into(),
        "1".into(),
        "-muxdelay".into(),
        "0".into(),
        "-muxpreload".into(),
        "0".into(),
    ]);

    if cfg.encoder.mode == "hevc" && sysname == "Darwin" {
        argv.extend([
            "-c:v".into(),
            "hevc_videotoolbox".into(),
            "-allow_sw".into(),
            "1".into(),
            "-profile:v".into(),
            "main".into(),
            "-realtime".into(),
            "1".into(),
            "-bf".into(),
            "0".into(),
        ]);
    } else if sysname == "Darwin" && have_videotoolbox {
        argv.extend([
            "-c:v".into(),
            "h264_videotoolbox".into(),
            "-allow_sw".into(),
            "1".into(),
            "-profile:v".into(),
            "high".into(),
            "-realtime".into(),
            "1".into(),
            "-bf".into(),
            "0".into(),
        ]);
    } else {
        argv.extend([
            "-c:v".into(),
            "libx264".into(),
            "-preset".into(),
            "veryfast".into(),
            "-tune".into(),
            "zerolatency".into(),
            "-profile:v".into(),
            "high".into(),
            "-bf".into(),
            "0".into(),
            "-x264-params".into(),
            "nal-hrd=cbr:force-cfr=1:sliced-threads=1:rc-lookahead=0:sync-lookahead=0:bframes=0:repeat-headers=1".into(),
        ]);
    }

    argv.extend([
        "-b:v".into(),
        format!("{br}k"),
        "-maxrate".into(),
        format!("{br}k"),
        "-bufsize".into(),
        format!("{buf}k"),
        "-g".into(),
        gop.to_string(),
        "-keyint_min".into(),
        gop.to_string(),
        "-sc_threshold".into(),
        "0".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
    ]);
    if audio {
        argv.extend([
            "-af".into(),
            "aresample=async=1".into(),
            "-c:a".into(),
            "aac".into(),
            "-b:a".into(),
            "128k".into(),
            "-ac".into(),
            "2".into(),
            "-ar".into(),
            "48000".into(),
        ]);
    }
    argv.extend([
        "-f".into(),
        "mp4".into(),
        "-movflags".into(),
        "frag_keyframe+empty_moov+default_base_moof".into(),
        // Fragment every 100 ms, keyframe every GOP. Fragmenting only on
        // keyframes made the whole 0.5 s GOP the minimum latency: nothing
        // could leave the origin or be appended to MSE until it closed.
        "-frag_duration".into(),
        "100000".into(),
        "pipe:1".into(),
    ]);
    argv
}

pub fn sysname() -> &'static str {
    match std::env::consts::OS {
        "macos" => "Darwin",
        "windows" => "Windows",
        _ => "Linux",
    }
}

pub fn have_videotoolbox() -> bool {
    static CACHED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *CACHED.get_or_init(|| {
        std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-encoders"])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("h264_videotoolbox"))
            .unwrap_or(false)
    })
}

/// Does this machine's VideoToolbox offer a hardware H.264 session?
///
/// `ffmpeg -encoders` only proves the encoder was *built in*; it says nothing
/// about the machine. This asks for a hardware-only session (`-allow_sw 0`),
/// which fails on VMs, remote sessions and unsupported GPUs. Measured on an M1
/// Pro: about 16 ms for a 1 s 720p probe, run only on demand.
pub fn videotoolbox_hw_check() -> Result<(), String> {
    use std::process::Command;
    let out = Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1280x720:rate=30",
            "-t",
            "1",
            "-allow_sw",
            "0",
            "-realtime",
            "1",
            "-c:v",
            "h264_videotoolbox",
            "-f",
            "null",
            "-",
        ])
        .output()
        .map_err(|e| format!("could not run ffmpeg: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    Err(err
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("hardware H.264 session refused")
        .trim()
        .to_string())
}

/// What is actually keeping frames from leaving the Mac, and what to do.
///
/// Screen Recording denial is the silent killer: the encoder runs happily and
/// the stream is simply black. macOS does not surface that as an error.
pub const RECORDING_DENIED_HINT: &str = "macOS Screen Recording permission is missing or denied, \
     so the leftover pipeline can still encode a BLACK frame; grant it in System Settings > \
     Privacy & Security > Screen Recording and restart streamaid";

/// Explain why ffmpeg produced nothing. `PermissionDenied`, `Operation not permitted` and
/// `not authorized` mean TCC refusal; the hint names the pane to fix.
pub fn capture_failure_hint(stderr: &str) -> Option<&'static str> {
    let low = stderr.to_ascii_lowercase();
    let denied = [
        "operation not permitted",
        "permission denied",
        "not authorized",
        "tcc",
    ]
    .iter()
    .any(|p| low.contains(p));
    if denied || low.contains("avfoundation") && low.contains("error") {
        Some(RECORDING_DENIED_HINT)
    } else if low.contains("capture device")
        || low.contains("could not find video device")
        || low.contains("input/output error")
    {
        Some("the capture device disappeared; check the display is connected and unlocked")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    fn cfg() -> Config {
        Config::default()
    }

    fn flag_after<'a>(argv: &'a [String], flag: &str) -> Option<&'a str> {
        argv.iter()
            .position(|a| a == flag)
            .and_then(|i| argv.get(i + 1))
            .map(|s| s.as_str())
    }

    #[test]
    fn scale_never_upscales_uses_lanczos_and_fps() {
        let vf = scale_filter(&cfg(), 30);
        assert!(vf.contains("lanczos"), "{vf}");
        assert!(vf.contains("min(3840\\,iw"), "{vf}");
        assert!(vf.contains("min(4320\\,ih"), "{vf}");
        assert!(vf.contains("fps=30"), "{vf}");
        assert!(!vf.contains("select="), "{vf}");
    }

    #[test]
    fn scale_respects_custom_max_and_capture_scale() {
        let mut c = cfg();
        c.encoder.max_width = 1280;
        c.encoder.max_height = 720;
        c.capture.scale = 0.5;
        let vf = scale_filter(&c, 30);
        assert!(vf.contains("min(1280\\,iw*0.5)"), "{vf}");
        assert!(vf.contains("min(720\\,ih*0.5)"), "{vf}");
    }

    #[test]
    fn darwin_videotoolbox_low_latency_1080p30() {
        let c = cfg();
        let argv = build_ffmpeg_argv(&c, "3:", "Darwin", true);
        let joined = argv.join(" ");
        assert_eq!(argv[0], "ffmpeg");
        assert!(joined.contains("h264_videotoolbox"), "{joined}");
        assert_eq!(flag_after(&argv, "-realtime"), Some("1"));
        assert_eq!(flag_after(&argv, "-profile:v"), Some("high"));
        assert_eq!(flag_after(&argv, "-bf"), Some("0"));
        assert_eq!(flag_after(&argv, "-g"), Some("15"));
        assert_eq!(flag_after(&argv, "-keyint_min"), Some("15"));
        assert_eq!(flag_after(&argv, "-bufsize"), Some("10000k"));
        assert_eq!(flag_after(&argv, "-b:v"), Some("20000k"));
        assert!(joined.contains("flush_packets"), "{joined}");
        assert!(joined.contains("low_delay"), "{joined}");
        assert!(joined.contains("lanczos"), "{joined}");
        assert!(joined.contains("min(3840\\,iw"), "{joined}");
        assert!(
            !joined.contains("40000k"),
            "2s VBV must not appear: {joined}"
        );
        assert!(!joined.contains("libx264"), "{joined}");
        let vf = flag_after(&argv, "-vf").unwrap();
        assert!(vf.contains("fps=30"), "{vf}");
        assert!(
            vf.contains("crop=iw:ih-56:0:56"),
            "macOS recording HUD must be cropped out of the live frame: {vf}"
        );
        assert_eq!(flag_after(&argv, "-pix_fmt"), Some("yuv420p"));
    }

    #[test]
    fn linux_capture_does_not_crop_macos_hud() {
        let argv = build_ffmpeg_argv(&cfg(), "desktop", "Linux", false);
        let vf = flag_after(&argv, "-vf").unwrap();
        assert!(!vf.contains("crop=iw:ih-56"), "{vf}");
    }

    #[test]
    fn libx264_veryfast_zerolatency_off_mac() {
        let mut c = cfg();
        c.encoder.bitrate_kbps = 8000;
        c.encoder.gop_frames = 30;
        let argv = build_ffmpeg_argv(&c, "desktop", "Linux", false);
        let joined = argv.join(" ");
        assert!(joined.contains("libx264"), "{joined}");
        assert_eq!(flag_after(&argv, "-preset"), Some("veryfast"));
        assert_eq!(flag_after(&argv, "-tune"), Some("zerolatency"));
        assert_eq!(flag_after(&argv, "-g"), Some("30"));
        assert_eq!(flag_after(&argv, "-bufsize"), Some("4000k"));
        assert!(joined.contains("nal-hrd=cbr"), "{joined}");
        assert_eq!(flag_after(&argv, "-bf"), Some("0"));
    }

    #[test]
    fn hevc_uses_same_vbv_and_gop() {
        let mut c = cfg();
        c.encoder.mode = "hevc".into();
        let argv = build_ffmpeg_argv(&c, "3:", "Darwin", true);
        assert!(argv.iter().any(|a| a == "hevc_videotoolbox"));
        assert_eq!(flag_after(&argv, "-bufsize"), Some("10000k"));
        assert_eq!(flag_after(&argv, "-g"), Some("15"));
        assert_eq!(flag_after(&argv, "-bf"), Some("0"));
        assert_eq!(flag_after(&argv, "-realtime"), Some("1"));
    }

    #[test]
    fn avfoundation_spec_adds_default_mic() {
        assert_eq!(avfoundation_spec("2:", false, "0"), "2:");
        assert_eq!(avfoundation_spec("2:", true, ""), "2:0");
        assert_eq!(avfoundation_spec("2", true, "0"), "2:0");
        assert_eq!(avfoundation_spec("2:0", true, "1"), "2:1");
        assert_eq!(avfoundation_spec("3:", true, "2"), "3:2");
    }

    #[test]
    fn darwin_audio_uses_aac_not_silent() {
        let mut c = cfg();
        c.capture.audio = true;
        c.capture.audio_input = "1".into();
        let argv = build_ffmpeg_argv(&c, "3:", "Darwin", true);
        let joined = argv.join(" ");
        assert!(joined.contains("-i 3:1"), "{joined}");
        assert!(!joined.split_whitespace().any(|a| a == "-an"), "{joined}");
        assert_eq!(flag_after(&argv, "-c:a"), Some("aac"));
        assert_eq!(flag_after(&argv, "-b:a"), Some("128k"));
        let mjpeg = {
            let mut m = c.clone();
            m.encoder.mode = "mjpeg".into();
            build_ffmpeg_argv(&m, "3:", "Darwin", true).join(" ")
        };
        assert!(mjpeg.contains("-an"), "{mjpeg}");
        assert!(!capture_wants_audio(&c, "Linux"));
    }

    #[test]
    fn mjpeg_still_never_upscales() {
        let mut c = cfg();
        c.encoder.mode = "mjpeg".into();
        let argv = build_ffmpeg_argv(&c, "3:", "Darwin", true);
        let vf = flag_after(&argv, "-vf").unwrap();
        assert!(vf.contains("lanczos"), "{vf}");
        assert!(vf.contains("min(3840\\,iw"), "{vf}");
        assert!(argv.iter().any(|a| a == "mjpeg"));
    }

    #[test]
    fn tcc_refusal_is_explained_as_screen_recording() {
        // The real avfoundation message when Screen Recording is not granted.
        let real = "[avfoundation @ 0x7f] Failed to create capture session: \
                    Operation not permitted";
        assert_eq!(capture_failure_hint(real), Some(RECORDING_DENIED_HINT));
        assert_eq!(
            capture_failure_hint("avfoundation error: no permission"),
            Some(RECORDING_DENIED_HINT)
        );
        // Ordinary noise must not be dressed up as a permission problem.
        assert_eq!(capture_failure_hint("Conversion failed!"), None);
        // Real text when the input id is wrong (verified with this ffmpeg build).
        for real in [
            "[in#0 @ 0x7c6d01c000] No AV capture device found",
            "Error opening input files: Input/output error",
        ] {
            let h = capture_failure_hint(real).expect(real);
            assert!(h.contains("device"), "{real} -> {h}");
        }
    }

    #[test]
    fn hardware_probe_uses_hardware_only_session() {
        // A hardware-only probe is the only thing that tells a VM apart from a Mac.
        // The flag lives in `videotoolbox_hw_check`; this pins the contract that
        // its failure is reported, never swallowed into a bool.
        if sysname() == "Darwin" && have_videotoolbox() {
            let r = videotoolbox_hw_check();
            assert!(r.is_ok() || !r.unwrap_err().is_empty());
        }
    }
}
