//! Regression tests verifying `MpvEngine` lifecycle never corrupts a Windows STA OLE apartment.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use nsh_platform_windows::windows::Win32::System::{
    Com::{
        APTTYPE, APTTYPE_MAINSTA, APTTYPE_STA, APTTYPEQUALIFIER, APTTYPEQUALIFIER_NONE,
        CoGetApartmentType,
    },
    Ole::{OleInitialize, OleUninitialize},
};

use crate::mpv::{
    engine::MpvEngine,
    ffi::{self, WINDOWS_LIBMPV_ENV},
    host::{LoadRequest, PlayerHost},
    state::WINDOWS_AUTO_HWDEC,
};

const REGRESSION_CYCLES: usize = 3;

/// RAII guard balancing `OleInitialize(None)` with `OleUninitialize()` even on panic.
struct OleApartmentGuard;

impl OleApartmentGuard {
    fn init_sta() -> Self {
        // SAFETY: Called once on a freshly spawned OS thread with no prior COM apartment.
        unsafe {
            OleInitialize(None).expect("OleInitialize(None) should succeed on fresh thread");
        }
        Self
    }
}

impl Drop for OleApartmentGuard {
    fn drop(&mut self) {
        // SAFETY: Pairs with the `OleInitialize(None)` executed on this same thread.
        unsafe {
            OleUninitialize();
        }
    }
}

/// RAII guard cleaning up temporary WAV and mpv cache directories even on panic.
struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn current_apartment_type() -> Result<(APTTYPE, APTTYPEQUALIFIER), String> {
    let mut apt_type = APTTYPE::default();
    let mut qualifier = APTTYPEQUALIFIER::default();
    // SAFETY: Valid mutable out-pointers to stack-allocated Win32 enums.
    unsafe { CoGetApartmentType(&mut apt_type, &mut qualifier) }
        .map_err(|err| format!("CoGetApartmentType failed: {err}"))?;
    Ok((apt_type, qualifier))
}

/// Verifies the calling thread is still in its original STA OLE apartment (`APTTYPE_STA` for
/// subsequent STAs or `APTTYPE_MAINSTA` for the process's first STA, always with qualifier
/// `APTTYPEQUALIFIER_NONE`).
fn assert_sta_apartment(stage: &str, expected_apt: Option<APTTYPE>) -> APTTYPE {
    let (apt_type, qualifier) = current_apartment_type()
        .unwrap_or_else(|err| panic!("STA apartment lost at {stage}: {err}"));
    assert!(
        apt_type == APTTYPE_STA || apt_type == APTTYPE_MAINSTA,
        "expected APTTYPE_STA (0) or APTTYPE_MAINSTA (3) at {stage}, got {:?} (qualifier {:?})",
        apt_type,
        qualifier
    );
    if let Some(expected) = expected_apt {
        assert_eq!(
            apt_type, expected,
            "STA apartment type drifted at {stage}: expected {:?}, got {:?} (qualifier {:?})",
            expected, apt_type, qualifier
        );
    }
    assert_eq!(
        qualifier, APTTYPEQUALIFIER_NONE,
        "expected APTTYPEQUALIFIER_NONE (0) at {stage}, got {:?}",
        qualifier
    );
    apt_type
}

#[derive(Default)]
struct PlaybackSignals {
    loaded: bool,
    ended: bool,
    error: Option<String>,
}

/// Minimal `PlayerHost` mirroring `WindowsPlayerHost`'s `ao=wasapi` + D3D11 composition options
/// so `MpvEngine` exercises real Windows audio/video initialization and teardown without a window.
struct TestWindowsHost {
    signals: Mutex<PlaybackSignals>,
    cvar: Condvar,
}

impl TestWindowsHost {
    fn new() -> Self {
        Self {
            signals: Mutex::new(PlaybackSignals::default()),
            cvar: Condvar::new(),
        }
    }

    fn wait_for_playback_active(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut guard = self.signals.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.loaded && !guard.ended && guard.error.is_none() {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (next, wait_res) = self
                .cvar
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
            if wait_res.timed_out() {
                break;
            }
        }
        assert!(
            guard.error.is_none(),
            "mpv reported playback error: {:?}",
            guard.error
        );
        assert!(
            guard.loaded || guard.ended,
            "timed out waiting for libmpv to load synthetic WAV"
        );
    }

    fn wait_for_end_or(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut guard = self.signals.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.ended && guard.error.is_none() {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (next, wait_res) = self
                .cvar
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
            if wait_res.timed_out() {
                break;
            }
        }
        assert!(
            guard.error.is_none(),
            "mpv reported playback error during WAV playback: {:?}",
            guard.error
        );
    }
}

impl PlayerHost for TestWindowsHost {
    fn initial_options(&self) -> Vec<(&'static str, String)> {
        vec![
            ("config", "no".to_owned()),
            ("vo", "gpu-next,gpu".to_owned()),
            ("gpu-context", "d3d11".to_owned()),
            ("d3d11-output-mode", "composition".to_owned()),
            ("d3d11-composition-size", "320x180".to_owned()),
            ("ao", "wasapi".to_owned()),
            ("mute", "yes".to_owned()),
            ("force-window", "yes".to_owned()),
            ("input-default-bindings", "no".to_owned()),
            ("input-vo-keyboard", "no".to_owned()),
        ]
    }

    fn auto_hwdec(&self) -> &'static str {
        WINDOWS_AUTO_HWDEC
    }

    fn has_video_output(&self) -> bool {
        false
    }

    fn emit_event(&self, name: &str, json: &str) {
        let mut guard = self.signals.lock().unwrap_or_else(|e| e.into_inner());
        match name {
            "load" => guard.loaded = true,
            "end" => guard.ended = true,
            "error" => guard.error = Some(json.to_owned()),
            _ => return,
        }
        self.cvar.notify_all();
    }

    fn emit_progress(&self, _current_time: f64, _duration: f64) {}

    fn fetch_subtitle(
        &self,
        _stream_id: i64,
        _url: &str,
        _headers_json: &str,
        _isolate_headers: bool,
        _max_bytes: i32,
    ) -> Result<(Option<String>, Vec<u8>), String> {
        Err("unused in COM regression test".to_owned())
    }

    fn finalize_captured_cover(&self, _tmp_path: &str, _key: &str) -> Result<(), String> {
        Ok(())
    }
}

/// Builds a valid uncompressed 16-bit mono PCM `.wav` file with `duration_ms` of silence.
fn build_silent_pcm_wav(sample_rate: u32, duration_ms: u32) -> Vec<u8> {
    let channels: u16 = 1;
    let bits_per_sample: u16 = 16;
    let bytes_per_sample = u32::from(bits_per_sample / 8);
    let num_samples = (sample_rate * duration_ms) / 1000;
    let data_bytes = num_samples * u32::from(channels) * bytes_per_sample;
    let byte_rate = sample_rate * u32::from(channels) * bytes_per_sample;
    let block_align = channels * (bits_per_sample / 8);
    let riff_chunk_size = 36 + data_bytes;

    let mut wav = Vec::with_capacity((44 + data_bytes) as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_chunk_size.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes()); // PCM fmt chunk size
    wav.extend_from_slice(&1_u16.to_le_bytes()); // AudioFormat = PCM
    wav.extend_from_slice(&channels.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&block_align.to_le_bytes());
    wav.extend_from_slice(&bits_per_sample.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    wav.resize(44 + data_bytes as usize, 0);
    wav
}

/// Reports whether a Windows `libmpv` DLL exists on disk at any expected search path.
fn has_windows_libmpv_on_disk() -> bool {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let env_override = std::env::var(WINDOWS_LIBMPV_ENV).ok();
    let cwd = std::env::current_dir().ok();
    let candidates = ffi::append_test_repo_dll_candidates(
        ffi::resolve_windows_dll_candidates(
            exe_dir.as_deref(),
            env_override.as_deref(),
            cwd.as_deref(),
            true,
        ),
        env_override.as_deref(),
    );
    candidates.iter().any(|c| c.path.is_file())
}

#[test]
fn mpv_wasapi_lifecycle_preserves_caller_sta_ole_apartment() {
    if !has_windows_libmpv_on_disk() {
        eprintln!("skipping STA regression test (libmpv-2.dll unavailable on disk)");
        return;
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let work_dir = TempDirGuard(
        std::env::temp_dir().join(format!("ntv-mpv-sta-test-{}-{stamp}", std::process::id())),
    );
    fs::create_dir_all(&work_dir.0).expect("create temp test directory");
    let wav_path = work_dir.0.join("tone.wav");
    fs::write(&wav_path, build_silent_pcm_wav(44_100, 350)).expect("write synthetic PCM WAV");
    let cache_dir = work_dir.0.join("cache");
    fs::create_dir_all(&cache_dir).expect("create temp cache directory");

    let wav_url = wav_path.to_string_lossy().into_owned();
    let test_thread = thread::Builder::new()
        .name("ntv-sta-regression".to_owned())
        .spawn(move || {
            let ole = OleApartmentGuard::init_sta();
            let initial_apt = assert_sta_apartment("initial OleInitialize", None);
            let mut completed_cycles = 0_usize;

            for cycle in 1..=REGRESSION_CYCLES {
                let host = Arc::new(TestWindowsHost::new());
                let engine = MpvEngine::create(
                    Arc::clone(&host) as Arc<dyn PlayerHost>,
                    &cache_dir,
                    Vec::new(),
                )
                .unwrap_or_else(|err| panic!("cycle {cycle}: MpvEngine::create failed: {err}"));

                assert_sta_apartment(
                    &format!("cycle {cycle} after MpvEngine::create"),
                    Some(initial_apt),
                );

                engine.load_media(LoadRequest {
                    playback_url: &wav_url,
                    stream_id: 0,
                    proxy_session: "",
                    subtitles_json: "[]",
                    headers_json: "",
                    live: false,
                });
                host.wait_for_playback_active(Duration::from_secs(10));
                // Allow ao_wasapi to open and render audio frames before tearing down.
                host.wait_for_end_or(Duration::from_millis(600));

                assert_sta_apartment(
                    &format!("cycle {cycle} before engine.shutdown"),
                    Some(initial_apt),
                );
                engine.shutdown();
                assert_sta_apartment(
                    &format!("cycle {cycle} after engine.shutdown"),
                    Some(initial_apt),
                );
                completed_cycles += 1;
            }

            assert_eq!(completed_cycles, REGRESSION_CYCLES);

            // Dropping the single paired `OleUninitialize()` must release the STA apartment,
            // proving libmpv neither decremented nor leaked extra COM refcounts on this thread.
            drop(ole);
            if let Ok((apt_after_uninit, _)) = current_apartment_type() {
                assert!(
                    apt_after_uninit != APTTYPE_STA && apt_after_uninit != APTTYPE_MAINSTA,
                    "expected STA apartment to be released after OleUninitialize, still got {:?}",
                    apt_after_uninit
                );
            }
            eprintln!(
                "Windows STA regression test passed: {completed_cycles}/{REGRESSION_CYCLES} cycles preserved {:?} with exact refcount balance",
                initial_apt
            );
        })
        .expect("spawn STA regression test thread");

    test_thread
        .join()
        .expect("STA regression test thread panicked");
}
