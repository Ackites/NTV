//! Thread-safe `libmpv` playback engine and event loop for Android.
//!
//! Each `NtvPlayerView` owns one [`MpvEngine`] handle. All UI events (`load`, `progress`, `buffer`,
//! `error`, `end`, `tracks`, `info`) and playback state snapshots are dispatched back to `NtvPlayerView`
//! over JNI, which posts them onto the Android main thread so NSH's UI-thread contract is strictly honored.

use std::{
    collections::{BTreeMap, HashSet},
    ffi::{CStr, CString, c_void},
    fs,
    path::{Path, PathBuf},
    ptr,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use nsh::jni::{
    JNIEnv, JavaVM,
    objects::{GlobalRef, JObject, JValue},
};
use serde_json::json;

use crate::{
    media::MediaSubtitle,
    mpv::{
        errors,
        ffi::{
            self, MPV_END_FILE_REASON_EOF, MPV_END_FILE_REASON_ERROR, MPV_ERROR_SUCCESS,
            MPV_EVENT_END_FILE, MPV_EVENT_FILE_LOADED, MPV_EVENT_LOG_MESSAGE,
            MPV_EVENT_PLAYBACK_RESTART, MPV_EVENT_PROPERTY_CHANGE, MPV_EVENT_SET_PROPERTY_REPLY,
            MPV_EVENT_SHUTDOWN, MPV_EVENT_START_FILE, MPV_EVENT_VIDEO_RECONFIG, MPV_FORMAT_DOUBLE,
            MPV_FORMAT_FLAG, MPV_FORMAT_INT64, MPV_FORMAT_NODE, MPV_FORMAT_NODE_ARRAY,
            MPV_FORMAT_NONE, MPV_FORMAT_STRING, MpvApi, mpv_event_end_file, mpv_event_log_message,
            mpv_event_property, mpv_handle, mpv_node, mpv_node_list, mpv_node_u, node_to_json,
        },
        state::{
            self, DecoderMode, ExternalSub, QualityPref, ResizeMode, SubtitleStyle, TrackPrefs,
            clamp_delay, clamp_rate, subtitle_margin_y,
        },
        stream::StreamContext,
        subtitle,
        tracks::{
            self, AutoTrackState, Chapter, InfoEmitter, MpvSidProp, MpvTrack, SubSlot, TrackAction,
        },
    },
};

const PROGRESS_INTERVAL: Duration = Duration::from_millis(500);
const DROPPED_NOTIFY_INTERVAL: Duration = Duration::from_millis(1000);
const MAX_TEXT_SUB_BYTES: i32 = 16 * 1024 * 1024;
const MAX_BITMAP_SUB_BYTES: i32 = 64 * 1024 * 1024;

// Property observer reply_userdata tags.
const OBS_DURATION: u64 = 1;
const OBS_TIME_POS: u64 = 2;
const OBS_PAUSED_FOR_CACHE: u64 = 3;
const OBS_CORE_IDLE: u64 = 4;
const OBS_PAUSE: u64 = 5;
const OBS_EOF_REACHED: u64 = 6;
const OBS_TRACK_LIST: u64 = 7;
const OBS_VIDEO_PARAMS: u64 = 8;
const OBS_AUDIO_PARAMS: u64 = 9;
const OBS_HWDEC_CURRENT: u64 = 10;
const OBS_VIDEO_CODEC: u64 = 11;
const OBS_AUDIO_CODEC_NAME: u64 = 12;
const OBS_AUDIO_CODEC: u64 = 13;
const OBS_VIDEO_BITRATE: u64 = 14;
const OBS_AUDIO_BITRATE: u64 = 15;
const OBS_CONTAINER_FPS: u64 = 16;
const OBS_ESTIMATED_VF_FPS: u64 = 17;
const OBS_DECODER_DROPPED: u64 = 18;
const OBS_VO_DROPPED: u64 = 19;
const OBS_SPEED: u64 = 20;
const OBS_SID: u64 = 21;
const OBS_SECONDARY_SID: u64 = 22;
const OBS_CHAPTER_LIST: u64 = 23;

// Async set_property reply_userdata tags (dispatched on MPV_EVENT_SET_PROPERTY_REPLY).
const REPLY_SET_HWDEC: u64 = 101;
const REPLY_RELOAD_VIDEO: u64 = 102;

/// Thread-safe handle wrapper (`mpv_handle` is thread-safe for all API calls except `mpv_terminate_destroy`).
#[derive(Clone, Copy)]
struct SendHandle(*mut mpv_handle);
// SAFETY: libmpv explicitly documents `mpv_handle` as thread-safe across all client API calls except destroy.
unsafe impl Send for SendHandle {}
unsafe impl Sync for SendHandle {}

struct EngineState {
    user_paused: bool,
    transient_paused: bool,
    rate: f64,
    decoder_mode: DecoderMode,
    resize_mode: ResizeMode,
    quality: QualityPref,
    subtitle_style: SubtitleStyle,
    track_prefs: TrackPrefs,
    audio_night_mode: bool,
    subtitle_delay: f64,
    audio_delay: f64,
    subtitle_inset_px: f64,
    view_height_px: i32,
    has_media: bool,
    load_reported: bool,
    ended_reported: bool,
    buffering: bool,
    core_idle: bool,
    mpv_paused: bool,
    duration_sec: f64,
    position_sec: f64,
    active_stream_id: i64,
    active_proxy_session: String,
    last_error_log: Option<String>,
    /// Cached Blu-ray MPLS PID -> ISO 639-2 language map for `active_stream_id` (`None` until disc probe completes).
    disc_track_languages: Option<BTreeMap<i64, String>>,
    tracks: Vec<MpvTrack>,
    external_subs: Vec<ExternalSub>,
    active_sid: Option<i64>,
    active_secondary_sid: Option<i64>,
    auto_track: AutoTrackState,
    primary_sub_req_gen: u64,
    secondary_sub_req_gen: u64,
    chapters: Vec<Chapter>,
    last_tracks_json: Option<String>,
    last_chapters_json: Option<String>,
    info: InfoEmitter,
    decoder_dropped: i64,
    vo_dropped: i64,
    last_dropped_emit: Option<Instant>,
    last_progress_emit: Option<Instant>,
    quality_applied_for_load: bool,
    /// Last selected mpv video track ID (`vid`), retained across brief `vid=no -> vid=<id>` decoder reloads.
    last_selected_vid: Option<i64>,
    /// Number of in-flight `vid=no -> vid=<id>` reloads triggered by runtime `decoderMode` toggles.
    video_reload_pending: u32,
}

impl EngineState {
    fn new(display_hdr: Vec<String>) -> Self {
        let info = InfoEmitter::new(display_hdr);
        Self {
            user_paused: false,
            transient_paused: false,
            rate: 1.0,
            decoder_mode: DecoderMode::Auto,
            resize_mode: ResizeMode::Fit,
            quality: QualityPref::Auto,
            subtitle_style: SubtitleStyle::default(),
            track_prefs: TrackPrefs::default(),
            audio_night_mode: false,
            subtitle_delay: 0.0,
            audio_delay: 0.0,
            subtitle_inset_px: 0.0,
            view_height_px: 0,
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

    fn effective_paused(&self) -> bool {
        self.user_paused || self.transient_paused
    }

    fn is_playing(&self) -> bool {
        self.has_media
            && self.load_reported
            && !self.mpv_paused
            && !self.ended_reported
            && !self.buffering
            && !self.core_idle
    }
}

struct MpvCallGate {
    closed: bool,
    active: usize,
}

struct MpvCallGuard {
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

struct Shared {
    api: &'static MpvApi,
    handle: SendHandle,
    vm: JavaVM,
    view: GlobalRef,
    stream_ctx: Arc<StreamContext>,
    sub_cache_dir: PathBuf,
    shutting_down: AtomicBool,
    episode_gen: AtomicU64,
    mpv_calls: (Mutex<MpvCallGate>, Condvar),
    state: Mutex<EngineState>,
}

impl Shared {
    fn try_enter_mpv_call(self: &Arc<Self>) -> Option<MpvCallGuard> {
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

    fn close_mpv_calls(&self) {
        let (lock, _) = &self.mpv_calls;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        gate.closed = true;
    }

    fn wait_mpv_calls_drained(&self) {
        let (lock, cvar) = &self.mpv_calls;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        gate.closed = true;
        while gate.active > 0 {
            gate = cvar.wait(gate).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// Active `libmpv` player instance owned by one `NtvPlayerView`.
pub(crate) struct MpvEngine {
    shared: Arc<Shared>,
    /// JNI `GlobalRef` to the currently attached `android.view.Surface` (dropped only after `vo=null` + `wid=0`).
    surface: Mutex<Option<GlobalRef>>,
    stream_user_data: *mut c_void,
    event_thread: Option<JoinHandle<()>>,
}

impl MpvEngine {
    /// Creates and initializes a new `libmpv` instance, registers `ntv://`, and spawns its event loop thread.
    pub(crate) fn create(
        env: &mut JNIEnv<'_>,
        view_obj: &JObject<'_>,
        cache_dir: &str,
        font_dir: &str,
        display_hdr: Vec<String>,
    ) -> Result<Self, String> {
        let api = ffi::load()?;
        let vm = env.get_java_vm().map_err(|e| format!("get_java_vm: {e}"))?;
        // Mandatory on Android even for `hwdec=no` (`vo_android_init` and `ao_audiotrack` require JavaVM*).
        api.ensure_java_vm(vm.get_java_vm_pointer().cast());

        let view = env
            .new_global_ref(view_obj)
            .map_err(|e| format!("new_global_ref(view): {e}"))?;
        let stream_ctx = StreamContext::new(env)?;

        let raw_handle = unsafe { (api.create)() };
        if raw_handle.is_null() {
            return Err("mpv_create returned null".to_owned());
        }

        configure_initial_options(api, raw_handle, font_dir);
        unsafe {
            (api.request_log_messages)(raw_handle, c"warn".as_ptr());
        }

        let init_rc = unsafe { (api.initialize)(raw_handle) };
        if init_rc != MPV_ERROR_SUCCESS {
            let msg = api.error_text(init_rc);
            unsafe { (api.terminate_destroy)(raw_handle) };
            return Err(format!("mpv_initialize failed: {msg}"));
        }

        let stream_user_data = match stream_ctx.register(api, raw_handle) {
            Ok(ptr) => ptr,
            Err(err) => {
                unsafe { (api.terminate_destroy)(raw_handle) };
                return Err(err);
            }
        };

        register_observers(api, raw_handle);

        let sub_cache_dir = Path::new(cache_dir).join("ntv-subs");
        let _ = fs::create_dir_all(&sub_cache_dir);

        let shared = Arc::new(Shared {
            api,
            handle: SendHandle(raw_handle),
            vm,
            view,
            stream_ctx,
            sub_cache_dir,
            shutting_down: AtomicBool::new(false),
            episode_gen: AtomicU64::new(1),
            mpv_calls: (
                Mutex::new(MpvCallGate {
                    closed: false,
                    active: 0,
                }),
                Condvar::new(),
            ),
            state: Mutex::new(EngineState::new(display_hdr)),
        });

        let thread_shared = Arc::clone(&shared);
        let event_thread = thread::Builder::new()
            .name("ntv-mpv-events".to_owned())
            .spawn(move || event_loop(thread_shared))
            .map_err(|e| format!("spawn event thread: {e}"))?;

        Ok(Self {
            shared,
            surface: Mutex::new(None),
            stream_user_data,
            event_thread: Some(event_thread),
        })
    }

    /// Attaches an `android.view.Surface` as `wid` (JNI `GlobalRef` cast to `i64`, NOT `ANativeWindow*`)
    /// and switches video output to `gpu-next,gpu`.
    pub(crate) fn attach_surface(&self, env: &mut JNIEnv<'_>, surface_obj: &JObject<'_>) {
        if self.shared.shutting_down.load(Ordering::Acquire) || surface_obj.is_null() {
            return;
        }
        let Ok(global) = env.new_global_ref(surface_obj) else {
            log::warn!("ntv.player: failed to create GlobalRef for Surface");
            return;
        };
        let wid = global.as_raw() as usize as i64;
        let mut guard = self.surface.lock().unwrap_or_else(|e| e.into_inner());
        let old = guard.replace(global);
        // Set new wid and enable video output BEFORE releasing any previous Surface GlobalRef.
        let ctx = self.shared.handle.0;
        self.shared.api.set_prop_i64(ctx, "wid", wid);
        self.shared.api.set_prop_str(ctx, "vo", "gpu-next,gpu");
        drop(old);
    }

    /// Updates `android-surface-size` when `SurfaceView` changes dimensions and refreshes subtitle margin.
    pub(crate) fn resize_surface(&self, width: i32, height: i32) {
        if self.shared.shutting_down.load(Ordering::Acquire) || width <= 0 || height <= 0 {
            return;
        }
        let size = format!("{width}x{height}");
        self.shared
            .api
            .set_prop_str_async(self.shared.handle.0, "android-surface-size", &size);
        let margin = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.view_height_px = height;
            subtitle_margin_y(st.subtitle_inset_px, st.view_height_px)
        };
        self.shared
            .api
            .set_prop_i64(self.shared.handle.0, "sub-margin-y", margin);
    }

    /// Synchronously detaches video output (`vo=null`, `wid=0`) BEFORE dropping the `Surface` `GlobalRef`.
    /// Must run synchronously inside `SurfaceHolder.Callback.surfaceDestroyed`.
    pub(crate) fn detach_surface(&self) {
        let mut guard = self.surface.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            return;
        }
        let ctx = self.shared.handle.0;
        self.shared.api.set_prop_str(ctx, "vo", "null");
        self.shared.api.set_prop_i64(ctx, "wid", 0);
        *guard = None;
    }

    /// Synchronously tears down the active video chain and VO when a `Surface` is attached so any
    /// retained `vo`/`gl_video` frame referencing FFmpeg's `MediaCodecDecContext` is unreffed and
    /// `AImageReader`'s `BufferQueue` is cleanly disconnected before the next hardware decoder
    /// configures (preventing `BufferQueueProducer: connect: already connected`, err -22).
    fn reset_video_output_if_attached(&self) {
        let surface_guard = self.surface.lock().unwrap_or_else(|e| e.into_inner());
        if surface_guard.is_some() {
            let ctx = self.shared.handle.0;
            // Clear `vid` before cycling `vo=null -> vo=gpu-next,gpu` so mpv destroys `vo_gpu`
            // (freeing `in->current_frame`, `gl_video->image.mpi`, the old MediaCodec, and
            // `AImageReader`) without spinning up a transient `vo=null` decoder for the old track.
            self.shared.api.set_prop_str(ctx, "vid", "no");
            self.shared.api.set_prop_str(ctx, "vo", "null");
            self.shared.api.set_prop_str(ctx, "vo", "gpu-next,gpu");
        }
    }

    /// Loads a new media URL (`ntv://<id>/...`, `http://127.0.0.1:<port>/...`, or direct `rtmp://`/`rtsp://`/`ftp://`)
    /// with optional external subtitles, direct-protocol headers, and live-stream mode flag.
    pub(crate) fn load_media(
        &self,
        playback_url: &str,
        stream_id: i64,
        proxy_session: &str,
        subtitles_json: &str,
        headers_json: &str,
        live: bool,
    ) {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let subs: Vec<MediaSubtitle> = serde_json::from_str(subtitles_json).unwrap_or_default();
        let ext_subs = ExternalSub::from_media(&subs);
        self.shared.episode_gen.fetch_add(1, Ordering::AcqRel);
        self.shared.stream_ctx.cancel_all();
        clear_sub_cache(&self.shared.sub_cache_dir);

        let (
            initial_info,
            initial_tracks,
            initial_chapters,
            paused,
            rate,
            decoder_mode,
            audio_night_mode,
            sub_delay,
            audio_delay,
            reset_vo,
        ) = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            let prev_has_media = st.has_media;
            let reset_vo = prev_has_media
                && (st.info.telemetry.hwdec_current == "mediacodec"
                    || st.decoder_mode == DecoderMode::Auto);
            st.has_media = true;
            st.load_reported = false;
            st.ended_reported = false;
            st.buffering = true;
            st.duration_sec = 0.0;
            st.position_sec = 0.0;
            st.active_stream_id = stream_id;
            st.active_proxy_session = proxy_session.to_owned();
            st.last_error_log = None;
            st.disc_track_languages = None;
            st.tracks.clear();
            st.external_subs = ext_subs;
            st.active_sid = None;
            st.active_secondary_sid = None;
            st.auto_track.reset_for_episode();
            st.primary_sub_req_gen = st.primary_sub_req_gen.wrapping_add(1);
            st.secondary_sub_req_gen = st.secondary_sub_req_gen.wrapping_add(1);
            st.chapters.clear();
            st.info.reset_for_episode();
            st.decoder_dropped = 0;
            st.vo_dropped = 0;
            st.last_dropped_emit = None;
            st.last_progress_emit = None;
            st.quality_applied_for_load = false;
            st.last_selected_vid = None;
            st.video_reload_pending = 0;
            let info = st.info.emit_initial();
            let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
            let ch = tracks::build_chapters_event(&st.chapters).to_string();
            st.last_tracks_json = Some(tr.clone());
            st.last_chapters_json = Some(ch.clone());
            (
                info,
                tr,
                ch,
                st.effective_paused(),
                if live { 1.0 } else { st.rate },
                st.decoder_mode,
                st.audio_night_mode,
                st.subtitle_delay,
                st.audio_delay,
                reset_vo,
            )
        };

        let ctx = self.shared.handle.0;
        if reset_vo {
            self.reset_video_output_if_attached();
        }
        // Apply or clear direct-stream headers before `loadfile` so credentials never leak across episodes.
        let is_direct =
            !playback_url.starts_with("ntv://") && !playback_url.starts_with("http://127.0.0.1:");
        apply_direct_headers(
            self.shared.api,
            ctx,
            if is_direct { headers_json } else { "" },
        );
        self.shared.api.set_prop_flag_async(ctx, "pause", paused);
        self.shared.api.set_prop_f64_async(ctx, "speed", rate);
        self.shared
            .api
            .set_prop_str_async(ctx, "hwdec", decoder_mode.mpv_hwdec());
        self.shared
            .api
            .set_prop_str_async(ctx, "af", state::audio_night_mode_af(audio_night_mode));
        self.shared
            .api
            .set_prop_f64_async(ctx, "sub-delay", sub_delay);
        self.shared
            .api
            .set_prop_f64_async(ctx, "audio-delay", audio_delay);
        // Reset track selections before loading so each episode starts cleanly before preferences apply.
        self.shared.api.set_prop_str_async(ctx, "vid", "auto");
        self.shared.api.set_prop_str_async(ctx, "aid", "auto");
        self.shared.api.set_prop_str_async(ctx, "sid", "auto");
        self.shared
            .api
            .set_prop_str_async(ctx, "secondary-sid", "no");
        self.shared
            .api
            .command_async_args(ctx, &["loadfile", playback_url, "replace"]);

        emit_to_view(&self.shared, "info", &initial_info);
        emit_to_view(&self.shared, "tracks", &initial_tracks);
        emit_to_view(&self.shared, "chapters", &initial_chapters);
        notify_view_state(&self.shared);
    }

    /// Appends external subtitles dynamically without reloading playback (deduplicated by URL),
    /// emitting an updated `tracks` event and re-evaluating unmet subtitle language preferences.
    pub(crate) fn append_external_subtitles(&self, subtitles_json: &str) {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let incoming: Vec<MediaSubtitle> = serde_json::from_str(subtitles_json).unwrap_or_default();
        if incoming.is_empty() {
            return;
        }
        let (tracks_json, auto_actions) = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if !st.has_media {
                return;
            }
            if state::append_external_subtitles(&mut st.external_subs, &incoming) == 0 {
                return;
            }
            let actions = if st.load_reported {
                let prefs = st.track_prefs;
                let active_sid = st.active_sid;
                let active_sec = st.active_secondary_sid;
                let EngineState {
                    tracks,
                    external_subs,
                    auto_track,
                    ..
                } = &mut *st;
                tracks::plan_auto_track_prefs(
                    tracks,
                    external_subs,
                    prefs,
                    auto_track,
                    active_sid,
                    active_sec,
                )
            } else {
                Vec::new()
            };
            let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
            st.last_tracks_json = Some(tr.clone());
            (tr, actions)
        };
        emit_to_view(&self.shared, "tracks", &tracks_json);
        if !auto_actions.is_empty() {
            execute_track_actions(&self.shared, auto_actions);
        }
    }

    /// Stops playback and clears the current playlist entry.
    pub(crate) fn stop(&self) {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        self.shared.episode_gen.fetch_add(1, Ordering::AcqRel);
        self.shared.stream_ctx.cancel_all();
        clear_sub_cache(&self.shared.sub_cache_dir);
        let (prev_has_media, empty_chapters) = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            let had_media = st.has_media;
            st.has_media = false;
            st.load_reported = false;
            st.ended_reported = false;
            st.buffering = false;
            st.active_stream_id = 0;
            st.active_proxy_session.clear();
            st.disc_track_languages = None;
            st.tracks.clear();
            st.external_subs.clear();
            st.active_sid = None;
            st.active_secondary_sid = None;
            st.auto_track.reset_for_episode();
            st.primary_sub_req_gen = st.primary_sub_req_gen.wrapping_add(1);
            st.secondary_sub_req_gen = st.secondary_sub_req_gen.wrapping_add(1);
            st.chapters.clear();
            st.last_tracks_json = None;
            st.last_chapters_json = None;
            st.info.reset_for_episode();
            st.last_selected_vid = None;
            st.video_reload_pending = 0;
            let ch = tracks::build_chapters_event(&st.chapters).to_string();
            (had_media, ch)
        };
        if prev_has_media {
            self.reset_video_output_if_attached();
            emit_to_view(&self.shared, "chapters", &empty_chapters);
        }
        self.shared
            .api
            .command_async_args(self.shared.handle.0, &["stop"]);
        notify_view_state(&self.shared);
    }

    pub(crate) fn set_paused(&self, paused: bool) {
        let effective = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.user_paused = paused;
            if !paused {
                st.transient_paused = false;
            }
            st.effective_paused()
        };
        self.shared
            .api
            .set_prop_flag_async(self.shared.handle.0, "pause", effective);
    }

    /// Temporarily pauses/resumes for transient Android audio-focus loss without mutating TSX's `paused` state.
    pub(crate) fn set_transient_paused(&self, transient: bool) {
        let effective = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.transient_paused = transient;
            st.effective_paused()
        };
        self.shared
            .api
            .set_prop_flag_async(self.shared.handle.0, "pause", effective);
    }

    /// Ducks or restores mpv software audio gain (`volume`) during transient duckable audio focus loss.
    pub(crate) fn set_ducked(&self, ducked: bool) {
        let vol = if ducked { 20.0 } else { 100.0 };
        self.shared
            .api
            .set_prop_f64_async(self.shared.handle.0, "volume", vol);
    }

    pub(crate) fn set_rate(&self, rate: f64) {
        let clamped = clamp_rate(rate);
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.rate = clamped;
        }
        self.shared
            .api
            .set_prop_f64_async(self.shared.handle.0, "speed", clamped);
    }

    pub(crate) fn set_resize_mode(&self, mode: &str) {
        let parsed = ResizeMode::parse(mode);
        let (panscan, aspect) = parsed.mpv_properties();
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.resize_mode = parsed;
        }
        let ctx = self.shared.handle.0;
        self.shared.api.set_prop_f64_async(ctx, "panscan", panscan);
        self.shared
            .api
            .set_prop_str_async(ctx, "video-aspect-override", aspect);
    }

    pub(crate) fn set_decoder_mode(&self, mode: &str) {
        let parsed = DecoderMode::parse(mode);
        let reload_vid = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.decoder_mode == parsed {
                return;
            }
            st.decoder_mode = parsed;
            if st.has_media && st.load_reported {
                let vid = st
                    .tracks
                    .iter()
                    .find(|t| t.kind == "video" && t.selected)
                    .map(|t| t.id)
                    .or(st.last_selected_vid);
                if vid.is_some() {
                    st.video_reload_pending = st.video_reload_pending.saturating_add(1);
                }
                vid
            } else {
                None
            }
        };
        let ctx = self.shared.handle.0;
        let hwdec = parsed.mpv_hwdec();
        log::info!(
            "ntv.player: switching decoder mode -> hwdec={hwdec} (reload_vid={reload_vid:?})"
        );
        self.shared
            .api
            .set_prop_str_async_reply(ctx, REPLY_SET_HWDEC, "hwdec", hwdec);
        if let Some(vid) = reload_vid {
            // Re-selecting the active video track forces mpv's `reinit_video_chain` to tear down
            // and recreate `vd_lavc` cleanly with the new `hwdec` (even for wrapper decoders like
            // `h264_mediacodec` <-> `h264` or while paused) without dropping audio, subtitles, or streams.
            let vid_str = vid.to_string();
            self.shared.api.set_prop_str_async(ctx, "vid", "no");
            self.shared
                .api
                .set_prop_str_async_reply(ctx, REPLY_RELOAD_VIDEO, "vid", &vid_str);
        }
    }

    pub(crate) fn set_subtitle_inset_px(&self, inset_px: f64) {
        let margin = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.subtitle_inset_px = inset_px.max(0.0);
            subtitle_margin_y(st.subtitle_inset_px, st.view_height_px)
        };
        self.shared
            .api
            .set_prop_i64(self.shared.handle.0, "sub-margin-y", margin);
    }

    pub(crate) fn set_subtitle_delay(&self, seconds: f64) {
        let clamped = clamp_delay(seconds);
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.subtitle_delay = clamped;
        }
        self.shared
            .api
            .set_prop_f64_async(self.shared.handle.0, "sub-delay", clamped);
    }

    pub(crate) fn set_audio_delay(&self, seconds: f64) {
        let clamped = clamp_delay(seconds);
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.audio_delay = clamped;
        }
        self.shared
            .api
            .set_prop_f64_async(self.shared.handle.0, "audio-delay", clamped);
    }

    pub(crate) fn set_quality(&self, raw: &str) {
        let pref = QualityPref::parse(raw);
        let (chosen, reset_vo) = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.quality = pref;
            let chosen = tracks::choose_video_track_id(&st.tracks, pref);
            let has_multiple_variants = !tracks::selectable_video_heights(&st.tracks).is_empty();
            let current_vid = st
                .tracks
                .iter()
                .find(|t| t.kind == "video" && t.selected)
                .map(|t| t.id)
                .or(st.last_selected_vid);
            let reset_vo = st.has_media
                && st.load_reported
                && has_multiple_variants
                && chosen != current_vid
                && (st.info.telemetry.hwdec_current == "mediacodec"
                    || st.decoder_mode == DecoderMode::Auto);
            if reset_vo {
                st.video_reload_pending = st.video_reload_pending.saturating_add(1);
            }
            (chosen, reset_vo)
        };
        if reset_vo {
            self.reset_video_output_if_attached();
            let ctx = self.shared.handle.0;
            match chosen {
                Some(vid) => {
                    let s = vid.to_string();
                    self.shared
                        .api
                        .set_prop_str_async_reply(ctx, REPLY_RELOAD_VIDEO, "vid", &s);
                }
                None => {
                    self.shared.api.set_prop_str_async_reply(
                        ctx,
                        REPLY_RELOAD_VIDEO,
                        "vid",
                        "auto",
                    );
                }
            }
            return;
        }
        apply_video_quality(self.shared.api, self.shared.handle.0, chosen);
    }

    pub(crate) fn set_subtitle_style(&self, json_str: &str) {
        let style = SubtitleStyle::parse_json(json_str);
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.subtitle_style = style;
        }
        apply_subtitle_style(self.shared.api, self.shared.handle.0, style);
    }

    pub(crate) fn set_track_prefs(&self, json_str: &str) {
        let prefs = TrackPrefs::parse_json(json_str);
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.track_prefs = prefs;
    }

    pub(crate) fn set_audio_night_mode(&self, enabled: bool) {
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.audio_night_mode == enabled {
                return;
            }
            st.audio_night_mode = enabled;
        }
        self.shared.api.set_prop_str_async(
            self.shared.handle.0,
            "af",
            state::audio_night_mode_af(enabled),
        );
    }

    pub(crate) fn seek(&self, seconds: f64) {
        if !seconds.is_finite() {
            return;
        }
        let target = seconds.max(0.0);
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.position_sec = target;
            st.ended_reported = false;
        }
        let secs = format!("{target:.3}");
        self.shared
            .api
            .command_async_args(self.shared.handle.0, &["seek", &secs, "absolute"]);
        notify_view_state(&self.shared);
    }

    pub(crate) fn select_track(&self, kind: &str, id: &str) {
        let plan = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            let plan = tracks::plan_track_selection(
                kind,
                id,
                &st.tracks,
                &st.external_subs,
                st.active_sid,
                st.active_secondary_sid,
            );
            st.auto_track.record_manual(&plan);
            if plan.invalidate_primary_fetch {
                st.primary_sub_req_gen = st.primary_sub_req_gen.wrapping_add(1);
            }
            if plan.invalidate_secondary_fetch {
                st.secondary_sub_req_gen = st.secondary_sub_req_gen.wrapping_add(1);
            }
            plan
        };
        if !plan.actions.is_empty() {
            execute_track_actions(&self.shared, plan.actions);
        }
    }

    /// Captures the active video frame via `screenshot-to-file <tmp_path> video` on a background
    /// thread without blocking the UI or disrupting playback, then downscales and persists it to
    /// `<filesDir>/ntv-covers/<key>.jpg` through `CoverExtractor.finalizeCapturedCover` and emits
    /// a `coverCaptured` event (`{ key, ok, error? }`).
    pub(crate) fn capture_cover(&self, key: &str, tmp_path: &str) {
        let clean_key = match crate::covers::sanitize_key(key) {
            Ok(k) => k.to_owned(),
            Err(err) => {
                emit_cover_captured(&self.shared, key, false, Some(&err));
                return;
            }
        };
        if tmp_path.is_empty() {
            emit_cover_captured(
                &self.shared,
                &clean_key,
                false,
                Some("Missing temporary capture path"),
            );
            return;
        }
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let has_surface = self
            .surface
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some();
        let can_capture = {
            let st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.has_media && st.load_reported
        };
        if !has_surface || !can_capture {
            emit_cover_captured(
                &self.shared,
                &clean_key,
                false,
                Some("No active video frame"),
            );
            return;
        }

        let shared = Arc::clone(&self.shared);
        let tmp = tmp_path.to_owned();
        if let Err(err) = thread::Builder::new()
            .name("ntv-cover-capture".to_owned())
            .spawn(move || run_capture_cover(shared, clean_key, tmp))
        {
            log::warn!("ntv.player: failed to spawn cover capture thread: {err}");
            let _ = fs::remove_file(tmp_path);
            emit_cover_captured(
                &self.shared,
                key,
                false,
                Some("Failed to start cover capture"),
            );
        }
    }

    /// Gracefully shuts down the event thread, destroys `mpv_handle`, and frees all resources.
    ///
    /// Shutdown order prevents any use-after-free or deadlock:
    /// 1. Detach surface synchronously (`vo=null`, `wid=0`, release Surface GlobalRef).
    /// 2. Set `shutting_down`, close background command gate, cancel any blocked `ntv://` reads, send `quit` + `mpv_wakeup`.
    /// 3. Join the event loop thread and drain any in-flight background `mpv_command` calls so no concurrent calls touch `mpv_handle`.
    /// 4. Call `mpv_terminate_destroy`, reclaim `stream_user_data`, and clean cached subtitles.
    pub(crate) fn destroy(mut self) {
        self.detach_surface();
        self.shared.shutting_down.store(true, Ordering::Release);
        self.shared.close_mpv_calls();
        self.shared.stream_ctx.cancel_all();
        let ctx = self.shared.handle.0;
        let _ = self.shared.api.command_async_args(ctx, &["quit"]);
        unsafe { (self.shared.api.wakeup)(ctx) };
        if let Some(handle) = self.event_thread.take() {
            let _ = handle.join();
        }
        self.shared.wait_mpv_calls_drained();
        unsafe {
            (self.shared.api.terminate_destroy)(ctx);
            StreamContext::reclaim_user_data(self.stream_user_data);
        }
        clear_sub_cache(&self.shared.sub_cache_dir);
    }
}

fn configure_initial_options(api: &MpvApi, ctx: *mut mpv_handle, font_dir: &str) {
    let options: &[(&str, &str)] = &[
        ("vo", "null"),
        ("gpu-context", "android"),
        ("opengl-es", "yes"),
        ("ao", "audiotrack,opensles"),
        ("hwdec", DecoderMode::Auto.mpv_hwdec()),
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
    for &(name, val) in options {
        let rc = api.set_option_str(ctx, name, val);
        if rc != MPV_ERROR_SUCCESS {
            log::debug!("ntv.player: mpv option {name}={val} returned {rc}");
        }
    }
    if !font_dir.is_empty() {
        let _ = api.set_option_str(ctx, "config", "yes");
        let _ = api.set_option_str(ctx, "config-dir", font_dir);
        let _ = api.set_option_str(ctx, "sub-fonts-dir", font_dir);
    }
}

fn register_observers(api: &MpvApi, ctx: *mut mpv_handle) {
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
}

fn apply_video_quality(api: &MpvApi, ctx: *mut mpv_handle, chosen: Option<i64>) {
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

fn apply_subtitle_style(api: &MpvApi, ctx: *mut mpv_handle, style: SubtitleStyle) {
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

fn apply_direct_headers(api: &MpvApi, ctx: *mut mpv_handle, headers_json: &str) {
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

fn execute_track_actions(shared: &Arc<Shared>, actions: Vec<TrackAction>) {
    let ctx = shared.handle.0;
    for action in actions {
        match action {
            TrackAction::SetProp(name, value) => {
                shared.api.set_prop_str_async(ctx, name, &value);
            }
            TrackAction::LoadExternalSub { index, slot } => {
                spawn_external_subtitle(shared, index, slot);
            }
        }
    }
}

fn spawn_external_subtitle(shared: &Arc<Shared>, index: usize, slot: SubSlot) {
    let (existing, sub_to_fetch, stream_id, generation, req_gen) = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ext) = st.external_subs.get(index).cloned() else {
            return;
        };
        if let Some(sid) = ext.mpv_sid {
            let loaded_codec = st
                .tracks
                .iter()
                .find(|t| t.kind == "sub" && t.id == sid)
                .and_then(|t| t.codec.as_deref());
            if slot == SubSlot::Secondary
                && (!tracks::is_secondary_supported_external(&ext, loaded_codec)
                    || st.active_sid == Some(sid))
            {
                return;
            }
            let clear_sec_first = slot == SubSlot::Primary && st.active_secondary_sid == Some(sid);
            (
                Some((sid, clear_sec_first)),
                ext,
                st.active_stream_id,
                shared.episode_gen.load(Ordering::Acquire),
                0,
            )
        } else {
            let req_gen = match slot {
                SubSlot::Primary => {
                    st.primary_sub_req_gen = st.primary_sub_req_gen.wrapping_add(1);
                    st.primary_sub_req_gen
                }
                SubSlot::Secondary => {
                    st.secondary_sub_req_gen = st.secondary_sub_req_gen.wrapping_add(1);
                    st.secondary_sub_req_gen
                }
            };
            (
                None,
                ext,
                st.active_stream_id,
                shared.episode_gen.load(Ordering::Acquire),
                req_gen,
            )
        }
    };
    if let Some((sid, clear_sec_first)) = existing {
        let ctx = shared.handle.0;
        let sid_str = sid.to_string();
        match slot {
            SubSlot::Primary => {
                if clear_sec_first {
                    shared.api.set_prop_str_async(ctx, "secondary-sid", "no");
                }
                shared.api.set_prop_str_async(ctx, "sid", &sid_str);
            }
            SubSlot::Secondary => {
                shared
                    .api
                    .set_prop_str_async(ctx, "secondary-sid", &sid_str);
            }
        }
        return;
    }
    let worker_shared = Arc::clone(shared);
    let _ = thread::Builder::new()
        .name("ntv-sub-fetch".to_owned())
        .spawn(move || {
            load_external_subtitle(
                worker_shared,
                generation,
                req_gen,
                stream_id,
                sub_to_fetch,
                slot,
            )
        });
}

fn is_sub_fetch_current(
    shared: &Arc<Shared>,
    generation: u64,
    req_gen: u64,
    slot: SubSlot,
) -> bool {
    if shared.shutting_down.load(Ordering::Acquire)
        || shared.episode_gen.load(Ordering::Acquire) != generation
    {
        return false;
    }
    let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    match slot {
        SubSlot::Primary => st.primary_sub_req_gen == req_gen,
        SubSlot::Secondary => st.secondary_sub_req_gen == req_gen,
    }
}

fn load_external_subtitle(
    shared: Arc<Shared>,
    generation: u64,
    req_gen: u64,
    stream_id: i64,
    sub: ExternalSub,
    slot: SubSlot,
) {
    let is_text = subtitle::is_text_format(sub.format);
    let max_bytes = if is_text {
        MAX_TEXT_SUB_BYTES
    } else {
        MAX_BITMAP_SUB_BYTES
    };
    let headers_json = if sub.headers.is_empty() {
        String::new()
    } else {
        serde_json::to_string(&sub.headers).unwrap_or_default()
    };
    let (content_type, raw) = match shared.stream_ctx.fetch_subtitle(
        stream_id,
        &sub.url,
        &headers_json,
        sub.isolate_headers,
        max_bytes,
    ) {
        Ok(res) => res,
        Err(err) => {
            log::warn!(
                "ntv.player: failed to fetch external subtitle {}: {err}",
                sub.url
            );
            return;
        }
    };
    if !is_sub_fetch_current(&shared, generation, req_gen, slot) {
        return;
    }

    let prepared = match subtitle::prepare_subtitle_payload(
        sub.format,
        &sub.url,
        content_type.as_deref(),
        &raw,
    ) {
        Ok(p) => p,
        Err(err) => {
            log::warn!(
                "ntv.player: failed to decode external subtitle {}: {err}",
                sub.url
            );
            return;
        }
    };

    // Guard against extensionless URLs that sniffed as bitmap PGS/VobSub when requested for secondary slot.
    if slot == SubSlot::Secondary && !subtitle::is_text_format(prepared.format) {
        log::warn!(
            "ntv.player: skipping bitmap external subtitle {} for secondary-sid",
            sub.url
        );
        return;
    }

    let ext = subtitle::file_extension(prepared.format);
    let stem = format!("g{generation}-{}", sub.index);
    let path = shared.sub_cache_dir.join(format!("{stem}.{ext}"));
    if let Err(err) = fs::write(&path, &prepared.bytes) {
        log::warn!(
            "ntv.player: failed to write subtitle cache {}: {err}",
            path.display()
        );
        return;
    }

    // For VobSub `.idx`, also fetch the sibling `.sub` file next to it so FFmpeg's vobsub demuxer finds the bitmaps.
    if matches!(prepared.format, crate::media::MediaSubtitleFormat::Idx)
        && let Some(sub_url) = subtitle::vobsub_companion_url(&sub.url)
        && let Ok((_, sub_bytes)) = shared.stream_ctx.fetch_subtitle(
            stream_id,
            &sub_url,
            &headers_json,
            sub.isolate_headers,
            MAX_BITMAP_SUB_BYTES,
        )
    {
        let companion_path = shared.sub_cache_dir.join(format!("{stem}.sub"));
        let _ = fs::write(&companion_path, &sub_bytes);
    }

    if !is_sub_fetch_current(&shared, generation, req_gen, slot) {
        return;
    }

    let ctx = shared.handle.0;
    let path_str = path.to_string_lossy().into_owned();
    let title = sub.name.as_deref().unwrap_or("");
    let lang = sub.language.as_deref().unwrap_or("");

    // Reuse an existing mpv sid if another worker loaded the same sidecar concurrently.
    let existing_sid = {
        let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if shared.episode_gen.load(Ordering::Acquire) != generation {
            return;
        }
        st.external_subs.get(sub.index).and_then(|e| e.mpv_sid)
    };

    let assigned_sid = match (slot, existing_sid) {
        (SubSlot::Primary, Some(sid)) => {
            let clear_sec = {
                let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.active_secondary_sid == Some(sid)
            };
            if clear_sec {
                shared.api.set_prop_str(ctx, "secondary-sid", "no");
            }
            shared.api.set_prop_str(ctx, "sid", &sid.to_string());
            Some(sid)
        }
        (SubSlot::Secondary, Some(sid)) => {
            let collides = {
                let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.active_sid == Some(sid)
            };
            if collides {
                return;
            }
            shared
                .api
                .set_prop_str(ctx, "secondary-sid", &sid.to_string());
            Some(sid)
        }
        (SubSlot::Primary, None) => {
            let prev_sub_ids = current_sub_ids(&shared);
            let rc = shared
                .api
                .command_sync_args(ctx, &["sub-add", &path_str, "select", title, lang]);
            if rc != MPV_ERROR_SUCCESS {
                log::warn!(
                    "ntv.player: sub-add (select) failed for {}: {}",
                    path_str,
                    shared.api.error_text(rc)
                );
                return;
            }
            shared.api.get_prop_i64(ctx, "sid").or_else(|| {
                let list = shared
                    .api
                    .get_prop_node_json(ctx, "track-list")
                    .map(|raw| tracks::parse_track_list(&raw))
                    .unwrap_or_default();
                tracks::resolve_added_external_sub_id(&list, &path_str, &prev_sub_ids)
            })
        }
        (SubSlot::Secondary, None) => {
            let prev_sub_ids = current_sub_ids(&shared);
            // Use `cached` so loading the secondary external subtitle never hijacks primary `sid`.
            let rc = shared
                .api
                .command_sync_args(ctx, &["sub-add", &path_str, "cached", title, lang]);
            if rc != MPV_ERROR_SUCCESS {
                log::warn!(
                    "ntv.player: sub-add (cached) failed for {}: {}",
                    path_str,
                    shared.api.error_text(rc)
                );
                return;
            }
            let added = shared
                .api
                .get_prop_node_json(ctx, "track-list")
                .map(|raw| tracks::parse_track_list(&raw))
                .and_then(|list| {
                    tracks::resolve_added_external_sub_id(&list, &path_str, &prev_sub_ids)
                });
            let Some(new_sid) = added else {
                log::warn!(
                    "ntv.player: unable to resolve mpv track id for cached secondary subtitle {}",
                    path_str
                );
                return;
            };
            // Always record the assigned mpv_sid for this episode so future selections reuse it.
            let should_activate = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if shared.episode_gen.load(Ordering::Acquire) != generation {
                    return;
                }
                if let Some(entry) = st.external_subs.get_mut(sub.index) {
                    entry.mpv_sid = Some(new_sid);
                }
                st.secondary_sub_req_gen == req_gen && st.active_sid != Some(new_sid)
            };
            if !should_activate {
                return;
            }
            shared
                .api
                .set_prop_str(ctx, "secondary-sid", &new_sid.to_string());
            Some(new_sid)
        }
    };

    if let Some(sid) = assigned_sid {
        let mut parsed = shared
            .api
            .get_prop_node_json(ctx, "track-list")
            .map(|raw_tracks| tracks::parse_track_list(&raw_tracks));
        let sid_hint = shared
            .api
            .get_prop_str(ctx, "sid")
            .and_then(|s| tracks::parse_mpv_sid(&s).id());
        let sec_hint = shared
            .api
            .get_prop_str(ctx, "secondary-sid")
            .and_then(|s| tracks::parse_mpv_sid(&s).id());
        if parsed.as_ref().is_some_and(|list| !list.is_empty()) {
            ensure_disc_track_languages(&shared);
        }
        let (tracks_json, auto_actions) = {
            let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if shared.episode_gen.load(Ordering::Acquire) != generation {
                return;
            }
            if let Some(entry) = st.external_subs.get_mut(sub.index) {
                entry.mpv_sid = Some(sid);
            }
            if let Some(mut list) = parsed.take() {
                if let Some(langs) = st.disc_track_languages.as_ref() {
                    tracks::enrich_track_languages(&mut list, langs);
                }
                tracks::normalize_sub_main_selection(&mut list, sid_hint, sec_hint);
                let (p, s) = tracks::active_sub_ids(&list);
                st.active_sid = p;
                st.active_secondary_sid = s;
                st.tracks = list;
            }
            let actions = if slot == SubSlot::Primary && st.load_reported {
                let prefs = st.track_prefs;
                let active_sid = st.active_sid;
                let active_sec = st.active_secondary_sid;
                let EngineState {
                    tracks,
                    external_subs,
                    auto_track,
                    ..
                } = &mut *st;
                tracks::plan_auto_track_prefs(
                    tracks,
                    external_subs,
                    prefs,
                    auto_track,
                    active_sid,
                    active_sec,
                )
            } else {
                Vec::new()
            };
            let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
            st.last_tracks_json = Some(tr.clone());
            (tr, actions)
        };
        emit_to_view(&shared, "tracks", &tracks_json);
        if !auto_actions.is_empty() {
            execute_track_actions(&shared, auto_actions);
        }
    }
}

fn current_sub_ids(shared: &Arc<Shared>) -> HashSet<i64> {
    if let Some(raw) = shared.api.get_prop_node_json(shared.handle.0, "track-list") {
        return tracks::parse_track_list(&raw)
            .into_iter()
            .filter(|t| t.kind == "sub")
            .map(|t| t.id)
            .collect();
    }
    let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    st.tracks
        .iter()
        .filter(|t| t.kind == "sub")
        .map(|t| t.id)
        .collect()
}

fn clear_sub_cache(dir: &Path) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let _ = fs::remove_file(entry.path());
        }
    }
}

// ---------------------------------------------------------------- Event Loop

fn event_loop(shared: Arc<Shared>) {
    let api = shared.api;
    let ctx = shared.handle.0;
    loop {
        if shared.shutting_down.load(Ordering::Acquire) {
            break;
        }
        let ev_ptr = unsafe { (api.wait_event)(ctx, -1.0) };
        if ev_ptr.is_null() {
            continue;
        }
        let ev = unsafe { &*ev_ptr };
        match ev.event_id {
            MPV_EVENT_SHUTDOWN => break,
            MPV_EVENT_LOG_MESSAGE => handle_log(&shared, ev.data),
            MPV_EVENT_SET_PROPERTY_REPLY => handle_set_property_reply(&shared, ev.reply_userdata),
            MPV_EVENT_START_FILE => handle_start_file(&shared),
            MPV_EVENT_FILE_LOADED => handle_file_loaded(&shared),
            MPV_EVENT_VIDEO_RECONFIG => refresh_video_decoder_info(&shared),
            MPV_EVENT_PLAYBACK_RESTART => handle_playback_restart(&shared),
            MPV_EVENT_END_FILE => handle_end_file(&shared, ev.data),
            MPV_EVENT_PROPERTY_CHANGE => {
                handle_property_change(&shared, ev.reply_userdata, ev.data)
            }
            _ => {}
        }
    }
}

fn handle_log(shared: &Arc<Shared>, data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let msg = unsafe { &*(data as *const mpv_event_log_message) };
    let level = cstr_lossy(msg.level);
    let prefix = cstr_lossy(msg.prefix);
    let text = cstr_lossy(msg.text).trim().to_owned();
    if text.is_empty() {
        return;
    }
    if level == "fatal" || level == "error" {
        log::warn!("mpv/{prefix}: {text}");
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.last_error_log = Some(format!("{prefix}: {text}"));
    } else {
        log::debug!("mpv/{prefix} [{level}]: {text}");
    }
}

fn handle_start_file(shared: &Arc<Shared>) {
    {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.buffering = true;
        st.ended_reported = false;
    }
    emit_to_view(shared, "buffer", r#"{"isBuffering":true}"#);
    notify_view_state(shared);
}

fn handle_file_loaded(shared: &Arc<Shared>) {
    let api = shared.api;
    let ctx = shared.handle.0;
    let duration = api.get_prop_f64(ctx, "duration").unwrap_or(0.0).max(0.0);
    let width = api
        .get_prop_i64(ctx, "dwidth")
        .or_else(|| api.get_prop_i64(ctx, "width"))
        .unwrap_or(0)
        .max(0);
    let height = api
        .get_prop_i64(ctx, "dheight")
        .or_else(|| api.get_prop_i64(ctx, "height"))
        .unwrap_or(0)
        .max(0);
    let mut parsed_tracks = api
        .get_prop_node_json(ctx, "track-list")
        .map(|node| tracks::parse_track_list(&node));
    let sid_hint = api
        .get_prop_str(ctx, "sid")
        .and_then(|s| tracks::parse_mpv_sid(&s).id());
    let sec_sid_hint = api
        .get_prop_str(ctx, "secondary-sid")
        .and_then(|s| tracks::parse_mpv_sid(&s).id());
    let parsed_chapters = api
        .get_prop_node_json(ctx, "chapter-list")
        .map(|node| tracks::parse_chapters(&node))
        .unwrap_or_default();
    if parsed_tracks.as_ref().is_some_and(|list| !list.is_empty()) {
        ensure_disc_track_languages(shared);
    }
    let hwdec_current = api.get_prop_str(ctx, "hwdec-current").unwrap_or_default();
    let video_codec = api.get_prop_str(ctx, "video-codec");

    let (should_emit_load, tracks_json, chapters_json, info_json, chosen_vid, auto_actions) = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.duration_sec = duration;
        st.buffering = false;
        let emit_load = !st.load_reported;
        st.load_reported = true;
        st.info.telemetry.hwdec_current = hwdec_current;
        if let Some(vc) = video_codec
            && !vc.is_empty()
        {
            st.info.telemetry.video_codec = vc;
        }
        if let Some(mut list) = parsed_tracks.take() {
            if let Some(langs) = st.disc_track_languages.as_ref() {
                tracks::enrich_track_languages(&mut list, langs);
            }
            tracks::normalize_sub_main_selection(&mut list, sid_hint, sec_sid_hint);
            let (p_sid, s_sid) = tracks::active_sub_ids(&list);
            st.active_sid = p_sid;
            st.active_secondary_sid = s_sid;
            if let Some(vid) = list
                .iter()
                .find(|t| t.kind == "video" && t.selected)
                .map(|t| t.id)
            {
                st.last_selected_vid = Some(vid);
            }
            st.tracks = list;
        }
        let chosen = if !st.quality_applied_for_load {
            st.quality_applied_for_load = true;
            tracks::choose_video_track_id(&st.tracks, st.quality)
        } else {
            None
        };
        let auto_actions = {
            let prefs = st.track_prefs;
            let active_sid = st.active_sid;
            let active_sec = st.active_secondary_sid;
            let EngineState {
                tracks,
                external_subs,
                auto_track,
                ..
            } = &mut *st;
            tracks::plan_auto_track_prefs(
                tracks,
                external_subs,
                prefs,
                auto_track,
                active_sid,
                active_sec,
            )
        };
        let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
        st.last_tracks_json = Some(tr.clone());
        st.chapters = parsed_chapters;
        let ch_str = tracks::build_chapters_event(&st.chapters).to_string();
        let ch_emit = if st.last_chapters_json.as_deref() != Some(ch_str.as_str()) {
            st.last_chapters_json = Some(ch_str.clone());
            Some(ch_str)
        } else {
            None
        };
        (
            emit_load,
            tr,
            ch_emit,
            st.info.emit_immediate(),
            chosen,
            auto_actions,
        )
    };

    if chosen_vid.is_some() {
        apply_video_quality(api, ctx, chosen_vid);
    }
    if !auto_actions.is_empty() {
        execute_track_actions(shared, auto_actions);
    }

    emit_to_view(shared, "buffer", r#"{"isBuffering":false}"#);
    if should_emit_load {
        let payload = json!({
            "duration": duration,
            "size": { "width": width, "height": height },
        });
        emit_to_view(shared, "load", &payload.to_string());
    }
    emit_to_view(shared, "tracks", &tracks_json);
    if let Some(ch) = chapters_json {
        emit_to_view(shared, "chapters", &ch);
    }
    if let Some(info) = info_json {
        emit_to_view(shared, "info", &info);
    }
    notify_view_state(shared);
}

fn handle_playback_restart(shared: &Arc<Shared>) {
    let pos = shared
        .api
        .get_prop_f64(shared.handle.0, "time-pos")
        .unwrap_or(0.0)
        .max(0.0);
    let duration = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.position_sec = pos;
        st.last_progress_emit = Some(Instant::now());
        st.duration_sec
    };
    emit_progress_to_view(shared, pos, duration);
    refresh_video_decoder_info(shared);
    notify_view_state(shared);
}

fn handle_set_property_reply(shared: &Arc<Shared>, reply_userdata: u64) {
    match reply_userdata {
        REPLY_RELOAD_VIDEO => {
            let done = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.video_reload_pending = st.video_reload_pending.saturating_sub(1);
                st.video_reload_pending == 0
            };
            if done {
                refresh_video_decoder_info(shared);
            }
        }
        REPLY_SET_HWDEC => refresh_video_decoder_info(shared),
        _ => {}
    }
}

/// Polls live `hwdec-current` and `video-codec` directly from `libmpv` and emits `info` when changed.
///
/// mpv 0.36 does not reliably emit `MPV_EVENT_PROPERTY_CHANGE` for `hwdec-current` across runtime
/// `hwdec` switches when frame dimensions and pixel format stay unchanged (e.g. MediaCodec vs FFmpeg
/// both outputting `yuv420p`), so we also query live values on `VIDEO_RECONFIG`, `VIDEO_PARAMS`,
/// `PLAYBACK_RESTART`, and `hwdec`/`vid` reload replies.
fn refresh_video_decoder_info(shared: &Arc<Shared>) {
    let api = shared.api;
    let ctx = shared.handle.0;
    let hwdec = api.get_prop_str(ctx, "hwdec-current").unwrap_or_default();
    let video_codec = api.get_prop_str(ctx, "video-codec");
    let info_opt = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.has_media || st.video_reload_pending > 0 {
            return;
        }
        let mut changed = false;
        if st.info.telemetry.hwdec_current != hwdec {
            log::info!(
                "ntv.player: active video hwdec changed {:?} -> {:?}",
                st.info.telemetry.hwdec_current,
                hwdec
            );
            st.info.telemetry.hwdec_current = hwdec;
            changed = true;
        }
        if let Some(vc) = video_codec
            && !vc.is_empty()
            && st.info.telemetry.video_codec != vc
        {
            st.info.telemetry.video_codec = vc;
            changed = true;
        }
        if changed {
            st.info.emit_immediate()
        } else {
            None
        }
    };
    if let Some(info) = info_opt {
        emit_to_view(shared, "info", &info);
    }
}

fn handle_end_file(shared: &Arc<Shared>, data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let end = unsafe { &*(data as *const mpv_event_end_file) };
    if end.reason == MPV_END_FILE_REASON_EOF {
        let emit_end = {
            let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.has_media && st.load_reported && !st.ended_reported {
                st.ended_reported = true;
                st.buffering = false;
                true
            } else {
                false
            }
        };
        if emit_end {
            emit_to_view(shared, "end", "{}");
            notify_view_state(shared);
        }
        return;
    }

    if end.reason == MPV_END_FILE_REASON_ERROR {
        let (stream_id, proxy_session, last_log) = {
            let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.buffering = false;
            (
                st.active_stream_id,
                st.active_proxy_session.clone(),
                st.last_error_log.take(),
            )
        };
        let bridge_err = shared
            .stream_ctx
            .take_last_error(stream_id)
            .or_else(|| take_proxy_error(shared, &proxy_session));
        let mpv_msg = shared.api.error_text(end.error);
        let payload = errors::build_error_payload(
            bridge_err.as_deref(),
            end.error,
            &mpv_msg,
            last_log.as_deref(),
        );
        emit_to_view(shared, "buffer", r#"{"isBuffering":false}"#);
        emit_to_view(shared, "error", &payload.to_string());
        notify_view_state(shared);
    }
}

fn handle_property_change(shared: &Arc<Shared>, obs_id: u64, data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let prop = unsafe { &*(data as *const mpv_event_property) };
    match obs_id {
        OBS_DURATION if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let dur = unsafe { *(prop.data as *const f64) };
            if dur.is_finite() && dur >= 0.0 {
                {
                    let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.duration_sec = dur;
                }
                notify_view_state(shared);
            }
        }
        OBS_TIME_POS if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let pos = unsafe { *(prop.data as *const f64) };
            if !pos.is_finite() || pos < 0.0 {
                return;
            }
            let emit = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.position_sec = pos;
                let now = Instant::now();
                let due = st
                    .last_progress_emit
                    .is_none_or(|t| now.duration_since(t) >= PROGRESS_INTERVAL);
                if due && st.load_reported {
                    st.last_progress_emit = Some(now);
                    Some(st.duration_sec)
                } else {
                    None
                }
            };
            if let Some(dur) = emit {
                emit_progress_to_view(shared, pos, dur);
            }
        }
        OBS_PAUSED_FOR_CACHE if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let flag = unsafe { *(prop.data as *const i32) } != 0;
            let changed = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.buffering != flag && st.has_media {
                    st.buffering = flag;
                    true
                } else {
                    false
                }
            };
            if changed {
                let json_str = if flag {
                    r#"{"isBuffering":true}"#
                } else {
                    r#"{"isBuffering":false}"#
                };
                emit_to_view(shared, "buffer", json_str);
                notify_view_state(shared);
            }
        }
        OBS_CORE_IDLE if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let flag = unsafe { *(prop.data as *const i32) } != 0;
            {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.core_idle = flag;
            }
            notify_view_state(shared);
        }
        OBS_PAUSE if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let flag = unsafe { *(prop.data as *const i32) } != 0;
            {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.mpv_paused = flag;
            }
            notify_view_state(shared);
        }
        OBS_EOF_REACHED if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let reached = unsafe { *(prop.data as *const i32) } != 0;
            let emit_end = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if reached
                    && st.has_media
                    && st.load_reported
                    && !st.ended_reported
                    && st.video_reload_pending == 0
                {
                    st.ended_reported = true;
                    st.buffering = false;
                    true
                } else {
                    if !reached {
                        st.ended_reported = false;
                    }
                    false
                }
            };
            if emit_end {
                emit_to_view(shared, "end", "{}");
                notify_view_state(shared);
            }
        }
        OBS_TRACK_LIST if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() => {
            let node = unsafe { &*(prop.data as *const mpv_node) };
            let val = unsafe { node_to_json(node) };
            let mut parsed = tracks::parse_track_list(&val);
            if !parsed.is_empty() {
                ensure_disc_track_languages(shared);
            }
            let (tracks_json, chosen_vid, auto_actions) = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(langs) = st.disc_track_languages.as_ref() {
                    tracks::enrich_track_languages(&mut parsed, langs);
                }
                tracks::normalize_sub_main_selection(
                    &mut parsed,
                    st.active_sid,
                    st.active_secondary_sid,
                );
                let (p_sid, s_sid) = tracks::active_sub_ids(&parsed);
                st.active_sid = p_sid;
                st.active_secondary_sid = s_sid;
                if let Some(vid) = parsed
                    .iter()
                    .find(|t| t.kind == "video" && t.selected)
                    .map(|t| t.id)
                {
                    st.last_selected_vid = Some(vid);
                }
                st.tracks = parsed;
                let chosen = if !st.quality_applied_for_load
                    && st.tracks.iter().any(|t| t.kind == "video")
                {
                    st.quality_applied_for_load = true;
                    tracks::choose_video_track_id(&st.tracks, st.quality)
                } else {
                    None
                };
                let actions = if st.load_reported {
                    let prefs = st.track_prefs;
                    let active_sid = st.active_sid;
                    let active_sec = st.active_secondary_sid;
                    let EngineState {
                        tracks,
                        external_subs,
                        auto_track,
                        ..
                    } = &mut *st;
                    tracks::plan_auto_track_prefs(
                        tracks,
                        external_subs,
                        prefs,
                        auto_track,
                        active_sid,
                        active_sec,
                    )
                } else {
                    Vec::new()
                };
                let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
                let tr_emit = if st.last_tracks_json.as_deref() != Some(tr.as_str()) {
                    st.last_tracks_json = Some(tr.clone());
                    Some(tr)
                } else {
                    None
                };
                (tr_emit, chosen, actions)
            };
            if chosen_vid.is_some() {
                apply_video_quality(shared.api, shared.handle.0, chosen_vid);
            }
            if !auto_actions.is_empty() {
                execute_track_actions(shared, auto_actions);
            }
            if let Some(tr) = tracks_json {
                emit_to_view(shared, "tracks", &tr);
            }
        }
        OBS_SID | OBS_SECONDARY_SID => {
            let parsed = if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() {
                tracks::parse_mpv_sid(&read_prop_string(prop.data))
            } else {
                return;
            };
            let next_sid = match parsed {
                MpvSidProp::Auto => return,
                MpvSidProp::Off => None,
                MpvSidProp::Id(id) => Some(id),
            };
            let tracks_json = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if !st.has_media {
                    return;
                }
                let changed = if obs_id == OBS_SID {
                    if st.active_sid == next_sid {
                        false
                    } else {
                        st.active_sid = next_sid;
                        true
                    }
                } else if st.active_secondary_sid == next_sid {
                    false
                } else {
                    st.active_secondary_sid = next_sid;
                    true
                };
                if !changed {
                    return;
                }
                if let Some(id) = next_sid
                    && !st.tracks.iter().any(|t| t.kind == "sub" && t.id == id)
                {
                    // Wait for the accompanying `track-list` event before emitting an unseen track ID.
                    return;
                }
                let p_sid = st.active_sid;
                let s_sid = st.active_secondary_sid;
                tracks::sync_sub_selection(&mut st.tracks, p_sid, s_sid);
                let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
                if st.last_tracks_json.as_deref() != Some(tr.as_str()) {
                    st.last_tracks_json = Some(tr.clone());
                    Some(tr)
                } else {
                    None
                }
            };
            if let Some(tr) = tracks_json {
                emit_to_view(shared, "tracks", &tr);
            }
        }
        OBS_CHAPTER_LIST => {
            let parsed = if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() {
                let node = unsafe { &*(prop.data as *const mpv_node) };
                let val = unsafe { node_to_json(node) };
                tracks::parse_chapters(&val)
            } else if prop.format == MPV_FORMAT_NONE {
                Vec::new()
            } else {
                return;
            };
            let chapters_json = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if !st.has_media {
                    return;
                }
                st.chapters = parsed;
                let ch = tracks::build_chapters_event(&st.chapters).to_string();
                if st.last_chapters_json.as_deref() != Some(ch.as_str()) {
                    st.last_chapters_json = Some(ch.clone());
                    Some(ch)
                } else {
                    None
                }
            };
            if let Some(ch) = chapters_json {
                emit_to_view(shared, "chapters", &ch);
            }
        }
        OBS_VIDEO_PARAMS if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() => {
            let val = unsafe { node_to_json(&*(prop.data as *const mpv_node)) };
            let hwdec = shared
                .api
                .get_prop_str(shared.handle.0, "hwdec-current")
                .unwrap_or_default();
            let video_codec = shared.api.get_prop_str(shared.handle.0, "video-codec");
            update_info(shared, |st| {
                st.info.telemetry.video_params = val;
                if st.video_reload_pending == 0 {
                    st.info.telemetry.hwdec_current = hwdec;
                    if let Some(vc) = video_codec
                        && !vc.is_empty()
                    {
                        st.info.telemetry.video_codec = vc;
                    }
                }
            });
        }
        OBS_AUDIO_PARAMS if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() => {
            let val = unsafe { node_to_json(&*(prop.data as *const mpv_node)) };
            update_info(shared, |st| st.info.telemetry.audio_params = val);
        }
        OBS_HWDEC_CURRENT => {
            let next = if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() {
                Some(read_prop_string(prop.data))
            } else if prop.format == MPV_FORMAT_NONE {
                Some(String::new())
            } else {
                None
            };
            if let Some(text) = next {
                let info_opt = {
                    let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    if st.video_reload_pending > 0 {
                        None
                    } else if st.info.telemetry.hwdec_current != text {
                        st.info.telemetry.hwdec_current = text;
                        st.info.emit_immediate()
                    } else {
                        None
                    }
                };
                if let Some(info) = info_opt {
                    emit_to_view(shared, "info", &info);
                }
            }
        }
        OBS_VIDEO_CODEC if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() => {
            let text = read_prop_string(prop.data);
            update_info(shared, |st| st.info.telemetry.video_codec = text);
        }
        OBS_AUDIO_CODEC_NAME if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() => {
            let text = read_prop_string(prop.data);
            update_info(shared, |st| st.info.telemetry.audio_codec_name = text);
        }
        OBS_AUDIO_CODEC if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() => {
            let text = read_prop_string(prop.data);
            update_info(shared, |st| st.info.telemetry.audio_codec_desc = text);
        }
        OBS_VIDEO_BITRATE if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_video_bitrate(v, Instant::now())
            };
            if let Some(info) = info_opt {
                emit_to_view(shared, "info", &info);
            }
        }
        OBS_AUDIO_BITRATE if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_audio_bitrate(v, Instant::now())
            };
            if let Some(info) = info_opt {
                emit_to_view(shared, "info", &info);
            }
        }
        OBS_CONTAINER_FPS if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_container_fps(v)
            };
            if let Some(info) = info_opt {
                emit_to_view(shared, "info", &info);
            }
        }
        OBS_ESTIMATED_VF_FPS if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_estimated_vf_fps(v, Instant::now())
            };
            if let Some(info) = info_opt {
                emit_to_view(shared, "info", &info);
            }
        }
        OBS_DECODER_DROPPED | OBS_VO_DROPPED
            if prop.format == MPV_FORMAT_INT64 && !prop.data.is_null() =>
        {
            let count = unsafe { *(prop.data as *const i64) }.max(0);
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if obs_id == OBS_DECODER_DROPPED {
                    st.decoder_dropped = count;
                } else {
                    st.vo_dropped = count;
                }
                let total = st.decoder_dropped + st.vo_dropped;
                if total != st.info.telemetry.dropped_frames {
                    st.info.telemetry.dropped_frames = total;
                    let now = Instant::now();
                    let due = st
                        .last_dropped_emit
                        .is_none_or(|t| now.duration_since(t) >= DROPPED_NOTIFY_INTERVAL);
                    if due {
                        st.last_dropped_emit = Some(now);
                        st.info.emit_immediate()
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(info) = info_opt {
                emit_to_view(shared, "info", &info);
            }
        }
        OBS_SPEED if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let speed = unsafe { *(prop.data as *const f64) };
            if speed.is_finite() && speed > 0.0 {
                {
                    let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.rate = speed;
                }
                notify_view_state(shared);
            }
        }
        _ => {}
    }
}

fn update_info(shared: &Arc<Shared>, mutate: impl FnOnce(&mut EngineState)) {
    let info_opt = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        mutate(&mut st);
        st.info.emit_immediate()
    };
    if let Some(info) = info_opt {
        emit_to_view(shared, "info", &info);
    }
}

/// Loads and caches Blu-ray MPLS PID -> language metadata from `StreamBridge` once disc probing completes.
/// Never holds `shared.state` across the JNI call.
fn ensure_disc_track_languages(shared: &Arc<Shared>) {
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
    if let Some(langs) = shared.stream_ctx.track_languages(stream_id) {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active_stream_id == stream_id && st.disc_track_languages.is_none() {
            st.disc_track_languages = Some(langs);
        }
    }
}

fn read_prop_string(data: *mut c_void) -> String {
    let ptr = unsafe { *(data as *const *const std::ffi::c_char) };
    cstr_lossy(ptr)
}

fn cstr_lossy(ptr: *const std::ffi::c_char) -> String {
    if ptr.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned()
    }
}

// ---------------------------------------------------------------- JNI View Callbacks

fn emit_to_view(shared: &Arc<Shared>, name: &str, json: &str) {
    if shared.shutting_down.load(Ordering::Acquire) {
        return;
    }
    let Ok(mut env) = shared.vm.attach_current_thread_as_daemon() else {
        return;
    };
    let _ = env.with_local_frame(8, |env| {
        let jname = env.new_string(name)?;
        let jjson = env.new_string(json)?;
        if let Err(err) = env.call_method(
            shared.view.as_obj(),
            "onEngineEvent",
            "(Ljava/lang/String;Ljava/lang/String;)V",
            &[JValue::Object(&jname), JValue::Object(&jjson)],
        ) {
            log::warn!("ntv.player: onEngineEvent({name}) failed: {err}");
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
        }
        Ok::<_, nsh::jni::errors::Error>(())
    });
}

fn emit_progress_to_view(shared: &Arc<Shared>, current_time: f64, duration: f64) {
    if shared.shutting_down.load(Ordering::Acquire) {
        return;
    }
    let Ok(mut env) = shared.vm.attach_current_thread_as_daemon() else {
        return;
    };
    let _ = env.with_local_frame(4, |env| {
        if let Err(err) = env.call_method(
            shared.view.as_obj(),
            "onEngineProgress",
            "(DD)V",
            &[JValue::Double(current_time), JValue::Double(duration)],
        ) {
            log::warn!("ntv.player: onEngineProgress failed: {err}");
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
        }
        Ok::<_, nsh::jni::errors::Error>(())
    });
}

fn notify_view_state(shared: &Arc<Shared>) {
    if shared.shutting_down.load(Ordering::Acquire) {
        return;
    }
    let (playing, buffering, ended, pos_ms, dur_ms, speed) = {
        let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        (
            st.is_playing(),
            st.has_media && st.buffering && !st.effective_paused(),
            st.ended_reported,
            (st.position_sec.max(0.0) * 1000.0).round() as i64,
            (st.duration_sec.max(0.0) * 1000.0).round() as i64,
            st.rate as f32,
        )
    };
    let Ok(mut env) = shared.vm.attach_current_thread_as_daemon() else {
        return;
    };
    let _ = env.with_local_frame(4, |env| {
        if let Err(err) = env.call_method(
            shared.view.as_obj(),
            "onEngineState",
            "(ZZZJJF)V",
            &[
                JValue::Bool(u8::from(playing)),
                JValue::Bool(u8::from(buffering)),
                JValue::Bool(u8::from(ended)),
                JValue::Long(pos_ms),
                JValue::Long(dur_ms),
                JValue::Float(speed),
            ],
        ) {
            log::warn!("ntv.player: onEngineState failed: {err}");
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
        }
        Ok::<_, nsh::jni::errors::Error>(())
    });
}

fn run_capture_cover(shared: Arc<Shared>, key: String, tmp_path: String) {
    let rc = {
        let Some(_guard) = shared.try_enter_mpv_call() else {
            let _ = fs::remove_file(&tmp_path);
            return;
        };
        shared
            .api
            .command_sync_args(shared.handle.0, &["screenshot-to-file", &tmp_path, "video"])
    };

    if rc != MPV_ERROR_SUCCESS {
        let _ = fs::remove_file(&tmp_path);
        let msg = shared.api.error_text(rc);
        log::warn!("ntv.player: screenshot-to-file failed for {key}: {msg}");
        emit_cover_captured(&shared, &key, false, Some(&msg));
        return;
    }

    match finalize_captured_cover(&shared, &tmp_path, &key) {
        Ok(()) => emit_cover_captured(&shared, &key, true, None),
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            log::warn!("ntv.player: finalizing captured cover failed for {key}: {err}");
            emit_cover_captured(&shared, &key, false, Some(&err));
        }
    }
}

fn emit_cover_captured(shared: &Arc<Shared>, key: &str, ok: bool, error: Option<&str>) {
    let payload = match error {
        Some(msg) if !ok => json!({ "key": key, "ok": false, "error": msg }),
        _ => json!({ "key": key, "ok": ok }),
    };
    emit_to_view(shared, "coverCaptured", &payload.to_string());
}

fn finalize_captured_cover(shared: &Arc<Shared>, tmp_path: &str, key: &str) -> Result<(), String> {
    let mut env = shared
        .vm
        .attach_current_thread_as_daemon()
        .map_err(|e| format!("attach_current_thread: {e}"))?;
    let raw_json = env
        .with_local_frame(8, |env| -> nsh::jni::errors::Result<Option<String>> {
            let cls_ref = crate::jvm::class(env, "com.ntv.player.CoverExtractor")?;
            let cls: &nsh::jni::objects::JClass<'_> = cls_ref.as_obj().into();
            let jtmp = env.new_string(tmp_path)?;
            let jkey = env.new_string(key)?;
            let res = env.call_static_method(
                cls,
                "finalizeCapturedCover",
                "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&jtmp), JValue::Object(&jkey)],
            );
            match res {
                Ok(v) => {
                    let obj = v.l()?;
                    if obj.is_null() {
                        Ok(None)
                    } else {
                        Ok(crate::jvm::read_string(env, &obj.into()))
                    }
                }
                Err(err) => {
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_clear();
                    }
                    Err(err)
                }
            }
        })
        .map_err(|e| format!("CoverExtractor.finalizeCapturedCover JNI error: {e}"))?
        .ok_or_else(|| "CoverExtractor.finalizeCapturedCover returned null".to_owned())?;

    let value: serde_json::Value = serde_json::from_str(&raw_json)
        .map_err(|e| format!("Invalid finalizeCapturedCover JSON: {e}"))?;
    if value.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
        Ok(())
    } else {
        Err(value
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Failed to save captured cover")
            .to_owned())
    }
}

fn take_proxy_error(shared: &Arc<Shared>, session_id: &str) -> Option<String> {
    if session_id.is_empty() {
        return None;
    }
    let mut env = shared.vm.attach_current_thread_as_daemon().ok()?;
    env.with_local_frame(8, |env| -> nsh::jni::errors::Result<Option<String>> {
        let cls_ref = crate::jvm::class(env, "com.ntv.player.LocalMediaProxy")?;
        let cls: &nsh::jni::objects::JClass<'_> = cls_ref.as_obj().into();
        let jid = env.new_string(session_id)?;
        let res = env.call_static_method(
            cls,
            "takeLastError",
            "(Ljava/lang/String;)Ljava/lang/String;",
            &[JValue::Object(&jid)],
        );
        let obj = match res {
            Ok(v) => v.l()?,
            Err(_) => {
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_clear();
                }
                return Ok(None);
            }
        };
        if obj.is_null() {
            return Ok(None);
        }
        Ok(crate::jvm::read_string(env, &obj.into()))
    })
    .ok()
    .flatten()
}
