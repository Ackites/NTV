//! Shared engine state, libmpv option/property helpers, call-drain gate, and host dispatch helpers.

use std::{
    ffi::CString,
    path::PathBuf,
    ptr,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use crate::mpv::{
    ffi::{
        MPV_ERROR_SUCCESS, MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG, MPV_FORMAT_INT64, MPV_FORMAT_NODE,
        MPV_FORMAT_NODE_ARRAY, MPV_FORMAT_STRING, MpvApi, mpv_handle, mpv_node, mpv_node_list,
        mpv_node_u,
    },
    host::{PlaybackSnapshot, PlayerHost},
    state::{
        self, AudioPassthroughPref, DecoderMode, ExternalSub, HostPassthroughSupport, QualityPref,
        ResizeMode, SubtitleStyle, TrackPrefs, subtitle_margin_y,
    },
    tracks::{AutoTrackState, Chapter, InfoEmitter, MpvTrack},
};

pub(super) const PROGRESS_INTERVAL: Duration = Duration::from_millis(500);
pub(super) const DROPPED_NOTIFY_INTERVAL: Duration = Duration::from_millis(1000);
pub(super) const MAX_TEXT_SUB_BYTES: i32 = 16 * 1024 * 1024;
pub(super) const MAX_BITMAP_SUB_BYTES: i32 = 64 * 1024 * 1024;

// Property observer reply_userdata tags.
pub(super) const OBS_DURATION: u64 = 1;
pub(super) const OBS_TIME_POS: u64 = 2;
pub(super) const OBS_PAUSED_FOR_CACHE: u64 = 3;
pub(super) const OBS_CORE_IDLE: u64 = 4;
pub(super) const OBS_PAUSE: u64 = 5;
pub(super) const OBS_EOF_REACHED: u64 = 6;
pub(super) const OBS_TRACK_LIST: u64 = 7;
pub(super) const OBS_VIDEO_PARAMS: u64 = 8;
pub(super) const OBS_AUDIO_PARAMS: u64 = 9;
pub(super) const OBS_HWDEC_CURRENT: u64 = 10;
pub(super) const OBS_VIDEO_CODEC: u64 = 11;
pub(super) const OBS_AUDIO_CODEC_NAME: u64 = 12;
pub(super) const OBS_AUDIO_CODEC: u64 = 13;
pub(super) const OBS_VIDEO_BITRATE: u64 = 14;
pub(super) const OBS_AUDIO_BITRATE: u64 = 15;
pub(super) const OBS_CONTAINER_FPS: u64 = 16;
pub(super) const OBS_ESTIMATED_VF_FPS: u64 = 17;
pub(super) const OBS_DECODER_DROPPED: u64 = 18;
pub(super) const OBS_VO_DROPPED: u64 = 19;
pub(super) const OBS_SPEED: u64 = 20;
pub(super) const OBS_SID: u64 = 21;
pub(super) const OBS_SECONDARY_SID: u64 = 22;
pub(super) const OBS_CHAPTER_LIST: u64 = 23;
pub(super) const OBS_DISPLAY_SWAPCHAIN: u64 = 24;
pub(super) const OBS_VO_CONFIGURED: u64 = 25;
pub(super) const OBS_AUDIO_OUT_PARAMS: u64 = 26;

// Async set_property reply_userdata tags (dispatched on MPV_EVENT_SET_PROPERTY_REPLY).
pub(super) const REPLY_SET_HWDEC: u64 = 101;
pub(super) const REPLY_RELOAD_VIDEO: u64 = 102;

/// Thread-safe handle wrapper (`mpv_handle` is thread-safe for all API calls except `mpv_terminate_destroy`).
#[derive(Clone, Copy)]
pub(super) struct SendHandle(pub(super) *mut mpv_handle);

// SAFETY: libmpv explicitly documents `mpv_handle` as thread-safe across all client API calls except destroy.
unsafe impl Send for SendHandle {}
unsafe impl Sync for SendHandle {}

pub(super) struct EngineState {
    pub(super) user_paused: bool,
    pub(super) transient_paused: bool,
    pub(super) volume: f64,
    pub(super) ducked: bool,
    pub(super) muted: bool,
    pub(super) rate: f64,
    pub(super) decoder_mode: DecoderMode,
    pub(super) resize_mode: ResizeMode,
    pub(super) quality: QualityPref,
    pub(super) subtitle_style: SubtitleStyle,
    pub(super) track_prefs: TrackPrefs,
    pub(super) audio_night_mode: bool,
    pub(super) audio_passthrough: AudioPassthroughPref,
    pub(super) host_passthrough_support: HostPassthroughSupport,
    pub(super) applied_audio_spdif: String,
    pub(super) subtitle_delay: f64,
    pub(super) audio_delay: f64,
    pub(super) subtitle_inset_px: f64,
    pub(super) view_height_px: i32,
    pub(super) last_sub_margin_y: i64,
    pub(super) has_media: bool,
    pub(super) load_reported: bool,
    pub(super) ended_reported: bool,
    pub(super) buffering: bool,
    pub(super) core_idle: bool,
    pub(super) mpv_paused: bool,
    pub(super) duration_sec: f64,
    pub(super) position_sec: f64,
    pub(super) active_stream_id: i64,
    pub(super) active_proxy_session: String,
    pub(super) last_error_log: Option<String>,
    /// Cached Blu-ray MPLS PID -> ISO 639-2 language map for `active_stream_id` (`None` until disc probe completes).
    pub(super) disc_track_languages: Option<std::collections::BTreeMap<i64, String>>,
    pub(super) tracks: Vec<MpvTrack>,
    pub(super) external_subs: Vec<ExternalSub>,
    pub(super) active_sid: Option<i64>,
    pub(super) active_secondary_sid: Option<i64>,
    pub(super) auto_track: AutoTrackState,
    pub(super) primary_sub_req_gen: u64,
    pub(super) secondary_sub_req_gen: u64,
    pub(super) chapters: Vec<Chapter>,
    pub(super) last_tracks_json: Option<String>,
    pub(super) last_chapters_json: Option<String>,
    pub(super) info: InfoEmitter,
    pub(super) decoder_dropped: i64,
    pub(super) vo_dropped: i64,
    pub(super) last_dropped_emit: Option<Instant>,
    pub(super) last_progress_emit: Option<Instant>,
    pub(super) quality_applied_for_load: bool,
    /// Last selected mpv video track ID (`vid`), retained across brief `vid=no -> vid=<id>` decoder reloads.
    pub(super) last_selected_vid: Option<i64>,
    /// Number of in-flight `vid=no -> vid=<id>` reloads triggered by runtime `decoderMode` toggles.
    pub(super) video_reload_pending: u32,
}

impl EngineState {
    pub(super) fn new(
        display_hdr: Vec<String>,
        host_passthrough_support: HostPassthroughSupport,
    ) -> Self {
        let capabilities = host_passthrough_support.display_capabilities();
        let info = InfoEmitter::new(display_hdr, capabilities);
        Self {
            user_paused: false,
            transient_paused: false,
            volume: 1.0,
            ducked: false,
            muted: false,
            rate: 1.0,
            decoder_mode: DecoderMode::Auto,
            resize_mode: ResizeMode::Fit,
            quality: QualityPref::Auto,
            subtitle_style: SubtitleStyle::default(),
            track_prefs: TrackPrefs::default(),
            audio_night_mode: false,
            audio_passthrough: AudioPassthroughPref::default(),
            host_passthrough_support,
            applied_audio_spdif: String::new(),
            subtitle_delay: 0.0,
            audio_delay: 0.0,
            subtitle_inset_px: 0.0,
            view_height_px: 0,
            last_sub_margin_y: 22,
            has_media: false,
            load_reported: false,
            ended_reported: false,
            buffering: false,
            core_idle: true,
            mpv_paused: false,
            duration_sec: 0.0,
            position_sec: 0.0,
            active_stream_id: 0,
            active_proxy_session: String::new(),
            last_error_log: None,
            disc_track_languages: None,
            tracks: Vec::new(),
            external_subs: Vec::new(),
            active_sid: None,
            active_secondary_sid: None,
            auto_track: AutoTrackState::default(),
            primary_sub_req_gen: 0,
            secondary_sub_req_gen: 0,
            chapters: Vec::new(),
            last_tracks_json: None,
            last_chapters_json: None,
            info,
            decoder_dropped: 0,
            vo_dropped: 0,
            last_dropped_emit: None,
            last_progress_emit: None,
            quality_applied_for_load: false,
            last_selected_vid: None,
            video_reload_pending: 0,
        }
    }

    pub(super) fn effective_paused(&self) -> bool {
        self.user_paused || self.transient_paused
    }

    /// Computes mpv's software `volume` property (0..=100), combining user volume and ducking.
    pub(super) fn effective_volume_pct(&self) -> f64 {
        let base = if self.volume.is_finite() {
            self.volume.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let scale = if self.ducked { 0.2 } else { 1.0 };
        base * 100.0 * scale
    }

    /// Computes effective `audio-spdif` for the current passthrough pref, host capabilities, and rate.
    pub(super) fn effective_audio_spdif(&self) -> String {
        state::resolve_audio_spdif(
            &self.audio_passthrough,
            &self.host_passthrough_support,
            self.rate,
        )
    }

    /// Computes effective `af` (night-mode `dynaudnorm` bypassed whenever `spdif` is non-empty).
    pub(super) fn effective_audio_af(&self, spdif: &str) -> &'static str {
        state::effective_audio_night_mode_af(self.audio_night_mode, spdif)
    }

    /// Reconciles `applied_audio_spdif` against current state, returning `(spdif, af, should_reload)`
    /// only when the effective `audio-spdif` string changed.
    pub(super) fn reconcile_audio_spdif(&mut self) -> Option<(String, &'static str, bool)> {
        let next_spdif = self.effective_audio_spdif();
        if next_spdif == self.applied_audio_spdif {
            return None;
        }
        self.applied_audio_spdif = next_spdif.clone();
        let next_af = self.effective_audio_af(&next_spdif);
        let should_reload = self.has_media && self.load_reported;
        Some((next_spdif, next_af, should_reload))
    }

    /// Recomputes `sub-margin-y` from `subtitle_inset_px` and `view_height_px`, returning
    /// `Some(margin)` only when the resulting value changed.
    pub(super) fn recompute_sub_margin_y(&mut self) -> Option<i64> {
        let margin = subtitle_margin_y(self.subtitle_inset_px, self.view_height_px);
        if margin != self.last_sub_margin_y {
            self.last_sub_margin_y = margin;
            Some(margin)
        } else {
            None
        }
    }

    pub(super) fn is_playing(&self) -> bool {
        self.has_media
            && self.load_reported
            && !self.mpv_paused
            && !self.ended_reported
            && !self.buffering
            && !self.core_idle
    }

    pub(super) fn playback_snapshot(&self) -> PlaybackSnapshot {
        PlaybackSnapshot {
            playing: self.is_playing(),
            buffering: self.has_media && self.buffering && !self.effective_paused(),
            ended: self.ended_reported,
            position_ms: (self.position_sec.max(0.0) * 1000.0).round() as i64,
            duration_ms: (self.duration_sec.max(0.0) * 1000.0).round() as i64,
            speed: self.rate as f32,
        }
    }
}

pub(super) struct MpvCallGate {
    pub(super) closed: bool,
    pub(super) active: usize,
}

pub(super) struct MpvCallGuard {
    shared: Arc<Shared>,
}

impl Drop for MpvCallGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &self.shared.mpv_calls;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        gate.active = gate.active.saturating_sub(1);
        if gate.closed && gate.active == 0 {
            cvar.notify_all();
        }
    }
}

pub(super) struct Shared {
    pub(super) api: &'static MpvApi,
    pub(super) handle: SendHandle,
    pub(super) host: Arc<dyn PlayerHost>,
    pub(super) sub_cache_dir: PathBuf,
    pub(super) shutting_down: AtomicBool,
    pub(super) episode_gen: AtomicU64,
    pub(super) mpv_calls: (Mutex<MpvCallGate>, Condvar),
    pub(super) state: Mutex<EngineState>,
}

impl Shared {
    pub(super) fn try_enter_mpv_call(self: &Arc<Self>) -> Option<MpvCallGuard> {
        let (lock, _) = &self.mpv_calls;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        if gate.closed || self.shutting_down.load(Ordering::Acquire) {
            return None;
        }
        gate.active += 1;
        Some(MpvCallGuard {
            shared: Arc::clone(self),
        })
    }

    pub(super) fn close_mpv_calls(&self) {
        let (lock, _) = &self.mpv_calls;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        gate.closed = true;
    }

    pub(super) fn wait_mpv_calls_drained(&self) {
        let (lock, cvar) = &self.mpv_calls;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        gate.closed = true;
        while gate.active > 0 {
            gate = cvar.wait(gate).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// Applies cross-platform default mpv options followed by host-specific options before `mpv_initialize`.
pub(super) fn configure_initial_options(api: &MpvApi, ctx: *mut mpv_handle, host: &dyn PlayerHost) {
    let auto_hwdec = DecoderMode::Auto.mpv_hwdec_for(host.auto_hwdec());
    let common_options: &[(&str, &str)] = &[
        ("hwdec", auto_hwdec),
        ("vd-lavc-software-fallback", "yes"),
        ("hwdec-codecs", "h264,hevc,vp8,vp9,av1,mpeg2video"),
        ("vd-lavc-threads", "0"),
        ("target-colorspace-hint", "yes"),
        ("tone-mapping", "bt.2390"),
        ("hdr-compute-peak", "no"),
        ("sub-auto", "no"),
        ("sub-codepage", "auto"),
        ("sub-ass", "yes"),
        ("sub-use-margins", "yes"),
        ("sub-font-size", "44"),
        ("sub-border-size", "2.5"),
        ("sub-border-color", "#FF000000"),
        ("sub-back-color", "#00000000"),
        ("sub-margin-y", "22"),
        ("keep-open", "yes"),
        ("idle", "yes"),
        ("cache", "yes"),
        ("demuxer-max-bytes", "64MiB"),
        ("demuxer-max-back-bytes", "32MiB"),
        ("demuxer-readahead-secs", "50"),
        ("cache-pause-wait", "2"),
        (
            "demuxer-lavf-o",
            "seg_max_retry=3,reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_on_http_error=5xx,reconnect_delay_max=5",
        ),
        ("ytdl", "no"),
        ("load-scripts", "no"),
        ("osc", "no"),
        ("osd-level", "0"),
        ("audio-client-name", "NTV"),
        ("audio-pitch-correction", "yes"),
        ("hr-seek", "yes"),
        ("framedrop", "vo"),
        ("tls-verify", "no"),
        ("screenshot-format", "jpg"),
        ("screenshot-jpeg-quality", "90"),
        ("pause", "no"),
    ];
    for &(name, val) in common_options {
        let rc = api.set_option_str(ctx, name, val);
        if rc != MPV_ERROR_SUCCESS {
            log::debug!("ntv.player: mpv option {name}={val} returned {rc}");
        }
    }
    for (name, val) in host.initial_options() {
        let rc = api.set_option_str(ctx, name, &val);
        if rc != MPV_ERROR_SUCCESS {
            log::debug!("ntv.player: host mpv option {name}={val} returned {rc}");
        }
    }
}

pub(super) fn register_observers(api: &MpvApi, ctx: *mut mpv_handle, observe_vo: bool) {
    api.observe(ctx, OBS_DURATION, "duration", MPV_FORMAT_DOUBLE);
    api.observe(ctx, OBS_TIME_POS, "time-pos", MPV_FORMAT_DOUBLE);
    api.observe(
        ctx,
        OBS_PAUSED_FOR_CACHE,
        "paused-for-cache",
        MPV_FORMAT_FLAG,
    );
    api.observe(ctx, OBS_CORE_IDLE, "core-idle", MPV_FORMAT_FLAG);
    api.observe(ctx, OBS_PAUSE, "pause", MPV_FORMAT_FLAG);
    api.observe(ctx, OBS_EOF_REACHED, "eof-reached", MPV_FORMAT_FLAG);
    api.observe(ctx, OBS_TRACK_LIST, "track-list", MPV_FORMAT_NODE);
    api.observe(ctx, OBS_VIDEO_PARAMS, "video-params", MPV_FORMAT_NODE);
    api.observe(ctx, OBS_AUDIO_PARAMS, "audio-params", MPV_FORMAT_NODE);
    api.observe(
        ctx,
        OBS_AUDIO_OUT_PARAMS,
        "audio-out-params",
        MPV_FORMAT_NODE,
    );
    api.observe(ctx, OBS_HWDEC_CURRENT, "hwdec-current", MPV_FORMAT_STRING);
    api.observe(ctx, OBS_VIDEO_CODEC, "video-codec", MPV_FORMAT_STRING);
    api.observe(
        ctx,
        OBS_AUDIO_CODEC_NAME,
        "audio-codec-name",
        MPV_FORMAT_STRING,
    );
    api.observe(ctx, OBS_AUDIO_CODEC, "audio-codec", MPV_FORMAT_STRING);
    api.observe(ctx, OBS_VIDEO_BITRATE, "video-bitrate", MPV_FORMAT_DOUBLE);
    api.observe(ctx, OBS_AUDIO_BITRATE, "audio-bitrate", MPV_FORMAT_DOUBLE);
    api.observe(ctx, OBS_CONTAINER_FPS, "container-fps", MPV_FORMAT_DOUBLE);
    api.observe(
        ctx,
        OBS_ESTIMATED_VF_FPS,
        "estimated-vf-fps",
        MPV_FORMAT_DOUBLE,
    );
    api.observe(
        ctx,
        OBS_DECODER_DROPPED,
        "decoder-frame-drop-count",
        MPV_FORMAT_INT64,
    );
    api.observe(ctx, OBS_VO_DROPPED, "frame-drop-count", MPV_FORMAT_INT64);
    api.observe(ctx, OBS_SPEED, "speed", MPV_FORMAT_DOUBLE);
    api.observe(ctx, OBS_SID, "sid", MPV_FORMAT_STRING);
    api.observe(ctx, OBS_SECONDARY_SID, "secondary-sid", MPV_FORMAT_STRING);
    api.observe(ctx, OBS_CHAPTER_LIST, "chapter-list", MPV_FORMAT_NODE);
    if observe_vo {
        api.observe(
            ctx,
            OBS_DISPLAY_SWAPCHAIN,
            "display-swapchain",
            MPV_FORMAT_INT64,
        );
        api.observe(ctx, OBS_VO_CONFIGURED, "vo-configured", MPV_FORMAT_FLAG);
    }
}

pub(super) fn apply_video_quality(api: &MpvApi, ctx: *mut mpv_handle, chosen: Option<i64>) {
    match chosen {
        Some(vid) => {
            let s = vid.to_string();
            api.set_prop_str_async(ctx, "vid", &s);
        }
        None => {
            api.set_prop_str_async(ctx, "vid", "auto");
        }
    }
}

pub(super) fn apply_subtitle_style(api: &MpvApi, ctx: *mut mpv_handle, style: SubtitleStyle) {
    api.set_prop_f64_async(ctx, "sub-scale", style.scale);
    if style.box_bg {
        // `sub-border-style` exists on mpv 0.39+ (API 2.5); API 2.2 uses `sub-back-color` directly.
        api.set_prop_str_async(ctx, "sub-border-style", "background-box");
        api.set_prop_str_async(ctx, "sub-back-color", "#B3000000");
        api.set_prop_str_async(ctx, "sub-border-size", "0");
    } else {
        api.set_prop_str_async(ctx, "sub-border-style", "outline-and-shadow");
        api.set_prop_str_async(ctx, "sub-back-color", "#00000000");
        api.set_prop_str_async(ctx, "sub-border-color", "#FF000000");
        api.set_prop_str_async(ctx, "sub-border-size", "2.5");
    }
}

pub(super) fn apply_direct_headers(api: &MpvApi, ctx: *mut mpv_handle, headers_json: &str) {
    let parsed = if headers_json.is_empty() {
        state::DirectHeaders::default()
    } else {
        state::parse_direct_headers(headers_json)
    };
    api.set_prop_str(ctx, "user-agent", &parsed.user_agent);
    api.set_prop_str(ctx, "referrer", &parsed.referrer);
    set_string_list_prop(api, ctx, "http-header-fields", &parsed.http_fields);
}

fn set_string_list_prop(api: &MpvApi, ctx: *mut mpv_handle, name: &str, items: &[String]) {
    let Ok(prop_name) = CString::new(name) else {
        return;
    };
    let c_items: Vec<CString> = items
        .iter()
        .filter_map(|s| CString::new(s.as_str()).ok())
        .collect();
    let mut values: Vec<mpv_node> = c_items
        .iter()
        .map(|s| mpv_node {
            u: mpv_node_u {
                string: s.as_ptr().cast_mut(),
            },
            format: MPV_FORMAT_STRING,
        })
        .collect();
    let mut list = mpv_node_list {
        num: values.len() as i32,
        values: if values.is_empty() {
            ptr::null_mut()
        } else {
            values.as_mut_ptr()
        },
        keys: ptr::null_mut(),
    };
    let mut root = mpv_node {
        u: mpv_node_u {
            list: &mut list as *mut mpv_node_list,
        },
        format: MPV_FORMAT_NODE_ARRAY,
    };
    unsafe {
        let _ = (api.set_property)(
            ctx,
            prop_name.as_ptr(),
            MPV_FORMAT_NODE,
            (&mut root as *mut mpv_node).cast(),
        );
    }
}

/// Loads and caches optional disc PID -> language metadata from the host once disc probing completes.
/// Never holds `shared.state` across the host call.
pub(super) fn ensure_disc_track_languages(shared: &Arc<Shared>) {
    let stream_id = {
        let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.disc_track_languages.is_some()
            || st.active_stream_id <= 0
            || !st.active_proxy_session.is_empty()
        {
            return;
        }
        st.active_stream_id
    };
    if let Some(langs) = shared.host.disc_track_languages(stream_id) {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_stream_id == stream_id && st.disc_track_languages.is_none() {
            st.disc_track_languages = Some(langs);
        }
    }
}

pub(super) fn emit_to_host(shared: &Arc<Shared>, name: &str, json: &str) {
    if shared.shutting_down.load(Ordering::Acquire) {
        return;
    }
    shared.host.emit_event(name, json);
}

pub(super) fn emit_progress_to_host(shared: &Arc<Shared>, current_time: f64, duration: f64) {
    if shared.shutting_down.load(Ordering::Acquire) {
        return;
    }
    shared.host.emit_progress(current_time, duration);
}

pub(super) fn notify_host_state(shared: &Arc<Shared>) {
    if shared.shutting_down.load(Ordering::Acquire) {
        return;
    }
    let snapshot = {
        let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.playback_snapshot()
    };
    shared.host.on_playback_state(snapshot);
}

/// Helper to decide whether direct-stream headers should be pushed to libmpv.
pub(super) fn is_direct_playback_url(url: &str) -> bool {
    !url.starts_with("ntv://") && !url.starts_with("http://127.0.0.1:")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_state_is_playing_and_snapshot_semantics() {
        let mut st = EngineState::new(
            vec!["HDR10".to_owned()],
            HostPassthroughSupport::NegotiatedByAo,
        );
        assert!(!st.is_playing());
        assert!(!st.effective_paused());

        st.has_media = true;
        st.load_reported = true;
        st.core_idle = false;
        st.position_sec = 12.345;
        st.duration_sec = 3600.0;
        st.rate = 1.5;
        assert!(st.is_playing());

        let snap = st.playback_snapshot();
        assert!(snap.playing);
        assert!(!snap.buffering);
        assert!(!snap.ended);
        assert_eq!(snap.position_ms, 12_345);
        assert_eq!(snap.duration_ms, 3_600_000);
        assert_eq!(snap.speed, 1.5);

        // Transient pause stops playing and suppresses buffering indicator in OS transport state.
        st.buffering = true;
        assert!(!st.is_playing());
        assert!(st.playback_snapshot().buffering);
        st.transient_paused = true;
        assert!(st.effective_paused());
        assert!(!st.playback_snapshot().buffering);
    }

    #[test]
    fn direct_playback_url_excludes_local_bridges() {
        assert!(!is_direct_playback_url("ntv://1/movie.mkv"));
        assert!(!is_direct_playback_url("http://127.0.0.1:42000/s/m.m3u8"));
        assert!(is_direct_playback_url("https://cdn.example/video.mp4"));
        assert!(is_direct_playback_url("rtsp://cam.local/live"));
    }

    #[test]
    fn effective_volume_combines_clamping_and_ducking() {
        let mut st = EngineState::new(Vec::new(), HostPassthroughSupport::NegotiatedByAo);
        assert_eq!(st.effective_volume_pct(), 100.0);
        st.ducked = true;
        assert_eq!(st.effective_volume_pct(), 20.0);
        st.ducked = false;
        st.volume = 0.5;
        assert_eq!(st.effective_volume_pct(), 50.0);
        st.ducked = true;
        assert_eq!(st.effective_volume_pct(), 10.0);
        st.ducked = false;
        st.volume = 2.5;
        assert_eq!(st.effective_volume_pct(), 100.0);
        st.volume = -0.5;
        assert_eq!(st.effective_volume_pct(), 0.0);
        st.volume = f64::NAN;
        assert_eq!(st.effective_volume_pct(), 100.0);
    }

    #[test]
    fn recompute_sub_margin_y_tracks_initial_view_height_and_deduplicates() {
        let mut st = EngineState::new(Vec::new(), HostPassthroughSupport::NegotiatedByAo);
        // With uninitialized height (0), inset stays at baseline 22 (no change).
        st.subtitle_inset_px = 180.0;
        assert_eq!(st.recompute_sub_margin_y(), None);

        // Once initial view height is seeded, inset immediately computes a lifted margin.
        st.view_height_px = 1080;
        let lifted = st.recompute_sub_margin_y().expect("margin should lift");
        assert!(lifted > 22);
        // Repeat with unchanged inputs is deduplicated.
        assert_eq!(st.recompute_sub_margin_y(), None);

        // Clearing inset returns back to baseline 22.
        st.subtitle_inset_px = 0.0;
        assert_eq!(st.recompute_sub_margin_y(), Some(22));
    }

    #[test]
    fn reconcile_audio_spdif_handles_mode_hotplug_rate_and_night_mode() {
        let mut st = EngineState::new(
            Vec::new(),
            HostPassthroughSupport::Probed(Vec::new()),
        );
        st.audio_night_mode = true;
        st.has_media = true;
        st.load_reported = true;

        // Auto with no probed HDMI sink stays PCM ("") -> no change.
        st.audio_passthrough = AudioPassthroughPref::parse_json(r#"{"mode":"auto"}"#);
        assert_eq!(st.reconcile_audio_spdif(), None);

        // HDMI hot-plug announces AC-3 + DTS -> engages spdif, bypasses night-mode af, triggers reload.
        st.host_passthrough_support = HostPassthroughSupport::Probed(vec![
            state::AudioPassthroughCodec::Ac3,
            state::AudioPassthroughCodec::Dts,
        ]);
        assert_eq!(
            st.reconcile_audio_spdif(),
            Some(("ac3,dts".to_owned(), "", true))
        );
        // Reconciling again with identical effective value is a no-op.
        assert_eq!(st.reconcile_audio_spdif(), None);

        // Changing playback speed to 1.5x automatically drops spdif and restores night-mode af.
        st.rate = 1.5;
        assert_eq!(
            st.reconcile_audio_spdif(),
            Some((String::new(), state::NIGHT_MODE_AUDIO_FILTER, true))
        );

        // Returning speed to 1.0x re-engages spdif and suppresses night-mode af again.
        st.rate = 1.0;
        assert_eq!(
            st.reconcile_audio_spdif(),
            Some(("ac3,dts".to_owned(), "", true))
        );

        // Unplugging HDMI before media loads updates spdif without triggering audio-reload.
        st.load_reported = false;
        st.host_passthrough_support = HostPassthroughSupport::Probed(Vec::new());
        assert_eq!(
            st.reconcile_audio_spdif(),
            Some((String::new(), state::NIGHT_MODE_AUDIO_FILTER, false))
        );
    }
}
