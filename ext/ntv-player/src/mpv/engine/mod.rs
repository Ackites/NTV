//! Platform-neutral thread-safe `libmpv` playback engine.
//!
//! Owns the `mpv_handle`, background `ntv-mpv-events` thread, playback state machine, track/quality/subtitle
//! coordination, and deterministic shutdown. All platform-specific concerns (surface/swapchain lifecycle,
//! event delivery to UI thread, custom stream bridging, subtitle fetching, cover finalization) are delegated
//! through [`crate::mpv::host::PlayerHost`].

mod cover;
mod events;
mod shared;
mod subtitles;

use std::{
    fs,
    path::Path,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
};

use self::{
    events::event_loop,
    shared::{
        EngineState, MpvCallGate, REPLY_RELOAD_VIDEO, REPLY_SET_HWDEC, SendHandle, Shared,
        apply_direct_headers, apply_subtitle_style, apply_video_quality, configure_initial_options,
        emit_to_host, is_direct_playback_url, notify_host_state, register_observers,
    },
    subtitles::{clear_sub_cache, execute_track_actions},
};
use crate::{
    media::MediaSubtitle,
    mpv::{
        ffi::{self, MPV_ERROR_SUCCESS, MpvApi, mpv_handle},
        host::{LoadRequest, PlayerHost},
        state::{
            self, AudioPassthroughPref, DecoderMode, ExternalSub, HostPassthroughSupport,
            QualityPref, ResizeMode, SubtitleStyle, TrackPrefs, clamp_delay, clamp_rate,
        },
        tracks,
    },
};

/// Active `libmpv` player instance backed by a platform [`PlayerHost`] adapter.
pub(crate) struct MpvEngine {
    shared: Arc<Shared>,
    event_thread: Mutex<Option<JoinHandle<()>>>,
    destroyed: AtomicBool,
}

impl MpvEngine {
    /// Creates and initializes a new `libmpv` instance, registers host streams, and spawns the event thread.
    pub(crate) fn create(
        host: Arc<dyn PlayerHost>,
        cache_dir: &Path,
        display_hdr: Vec<String>,
    ) -> Result<Self, String> {
        let api = ffi::load()?;
        host.prepare_api(api);

        let raw_handle = create_and_init_handle(api, &host)?;

        if let Err(err) = host.register_streams(api, raw_handle) {
            destroy_handle(api, raw_handle);
            host.after_destroy();
            return Err(err);
        }

        register_observers(api, raw_handle, host.observe_video_output());

        let sub_cache_dir = cache_dir.join("ntv-subs");
        let _ = fs::create_dir_all(&sub_cache_dir);

        let initial_passthrough = host.initial_passthrough_support();
        let shared = Arc::new(Shared {
            api,
            handle: SendHandle(raw_handle),
            host,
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
            state: Mutex::new(EngineState::new(display_hdr, initial_passthrough)),
        });

        let thread_shared = Arc::clone(&shared);
        let event_thread = match thread::Builder::new()
            .name("ntv-mpv-events".to_owned())
            .spawn(move || event_loop(thread_shared))
        {
            Ok(handle) => handle,
            Err(err) => {
                shared.shutting_down.store(true, Ordering::Release);
                shared.host.cancel_streams();
                destroy_handle(api, raw_handle);
                shared.host.after_destroy();
                return Err(format!("spawn event thread: {err}"));
            }
        };

        Ok(Self {
            shared,
            event_thread: Mutex::new(Some(event_thread)),
            destroyed: AtomicBool::new(false),
        })
    }

    /// Runs `f` with direct access to the live `(MpvApi, *mut mpv_handle)` unless shutdown has started.
    ///
    /// Used by platform adapters for OS-specific video target binding (e.g. Android `Surface` attach).
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn with_raw_mpv<R>(
        &self,
        f: impl FnOnce(&MpvApi, *mut mpv_handle) -> R,
    ) -> Option<R> {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return None;
        }
        Some(f(self.shared.api, self.shared.handle.0))
    }

    /// Seeds the initial viewport height (physical pixels) without issuing a redundant resize
    /// command, so `subtitleInset` calculations lift subtitles immediately before any window resize.
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    pub(crate) fn set_view_height_px(&self, height: i32) {
        if self.shared.shutting_down.load(Ordering::Acquire) || height <= 0 {
            return;
        }
        let changed_margin = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.view_height_px = height;
            st.recompute_sub_margin_y()
        };
        if let Some(margin) = changed_margin {
            self.shared
                .api
                .set_prop_i64_async(self.shared.handle.0, "sub-margin-y", margin);
        }
    }

    /// Updates viewport dimensions (physical pixels), notifies the host, and refreshes `sub-margin-y`.
    pub(crate) fn resize_view(&self, width: i32, height: i32) {
        if self.shared.shutting_down.load(Ordering::Acquire) || width <= 0 || height <= 0 {
            return;
        }
        let ctx = self.shared.handle.0;
        self.shared
            .host
            .on_view_resize(self.shared.api, ctx, width, height);
        let changed_margin = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.view_height_px = height;
            st.recompute_sub_margin_y()
        };
        if let Some(margin) = changed_margin {
            self.shared
                .api
                .set_prop_i64_async(ctx, "sub-margin-y", margin);
        }
    }

    /// Synchronously detaches the host video output target (`vo=null` / surface release on Android).
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn detach_video_output(&self) {
        self.shared
            .host
            .detach_video_output(self.shared.api, self.shared.handle.0);
    }

    /// Loads a new media URL with optional external subtitles, direct-protocol headers, and live flag.
    pub(crate) fn load_media(&self, req: LoadRequest<'_>) {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let subs: Vec<MediaSubtitle> = serde_json::from_str(req.subtitles_json).unwrap_or_default();
        let ext_subs = ExternalSub::from_media(&subs);
        self.shared.episode_gen.fetch_add(1, Ordering::AcqRel);
        self.shared.host.cancel_streams();
        clear_sub_cache(&self.shared.sub_cache_dir);

        let (
            initial_info,
            initial_tracks,
            initial_chapters,
            paused,
            rate,
            decoder_mode,
            audio_spdif,
            audio_af,
            sub_delay,
            audio_delay,
            reset_vo,
        ) = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            let prev_has_media = st.has_media;
            let reset_vo = prev_has_media
                && self.shared.host.needs_vo_reset_on_media_change(
                    &st.info.telemetry.hwdec_current,
                    st.decoder_mode,
                );
            st.has_media = true;
            st.load_reported = false;
            st.ended_reported = false;
            st.buffering = true;
            st.duration_sec = 0.0;
            st.position_sec = 0.0;
            st.active_stream_id = req.stream_id;
            st.active_proxy_session = req.proxy_session.to_owned();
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
            let load_rate = if req.live { 1.0 } else { st.rate };
            let spdif = state::resolve_audio_spdif(
                &st.audio_passthrough,
                &st.host_passthrough_support,
                load_rate,
            );
            let af = st.effective_audio_af(&spdif);
            st.applied_audio_spdif = spdif.clone();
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
                load_rate,
                st.decoder_mode,
                spdif,
                af,
                st.subtitle_delay,
                st.audio_delay,
                reset_vo,
            )
        };

        {
            let Some(_mpv_guard) = self.shared.try_enter_mpv_call() else {
                return;
            };
            let ctx = self.shared.handle.0;
            if reset_vo {
                self.shared.host.reset_video_output(self.shared.api, ctx);
            }
            // Apply or clear direct-stream headers before `loadfile` so credentials never leak across episodes.
            apply_direct_headers(
                self.shared.api,
                ctx,
                if is_direct_playback_url(req.playback_url) {
                    req.headers_json
                } else {
                    ""
                },
            );
            self.shared.api.set_prop_flag_async(ctx, "pause", paused);
            self.shared.api.set_prop_f64_async(ctx, "speed", rate);
            self.shared.api.set_prop_str_async(
                ctx,
                "hwdec",
                decoder_mode.mpv_hwdec_for(self.shared.host.auto_hwdec()),
            );
            self.shared
                .api
                .set_prop_str_async(ctx, "audio-spdif", &audio_spdif);
            self.shared.api.set_prop_str_async(ctx, "af", audio_af);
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
                .command_async_args(ctx, &["loadfile", req.playback_url, "replace"]);
        }

        emit_to_host(&self.shared, "info", &initial_info);
        emit_to_host(&self.shared, "tracks", &initial_tracks);
        emit_to_host(&self.shared, "chapters", &initial_chapters);
        notify_host_state(&self.shared);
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
        emit_to_host(&self.shared, "tracks", &tracks_json);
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
        self.shared.host.cancel_streams();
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
        {
            let Some(_mpv_guard) = self.shared.try_enter_mpv_call() else {
                return;
            };
            let ctx = self.shared.handle.0;
            if prev_has_media {
                self.shared.host.reset_video_output(self.shared.api, ctx);
            }
            self.shared.api.command_async_args(ctx, &["stop"]);
        }
        if prev_has_media {
            emit_to_host(&self.shared, "chapters", &empty_chapters);
        }
        notify_host_state(&self.shared);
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

    /// Temporarily pauses/resumes for transient OS audio-focus loss without mutating TSX's `paused` state.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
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
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn set_ducked(&self, ducked: bool) {
        let vol = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.ducked = ducked;
            st.effective_volume_pct()
        };
        self.shared
            .api
            .set_prop_f64_async(self.shared.handle.0, "volume", vol);
    }

    /// Sets software audio volume (`0.0..=1.0`, mapped to mpv `volume` `0..=100`).
    #[cfg_attr(target_os = "android", allow(dead_code))]
    pub(crate) fn set_volume(&self, volume: f64) {
        if !volume.is_finite() {
            return;
        }
        let vol = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.volume = volume.clamp(0.0, 1.0);
            st.effective_volume_pct()
        };
        self.shared
            .api
            .set_prop_f64_async(self.shared.handle.0, "volume", vol);
    }

    /// Toggles mpv software mute without altering the stored volume level.
    #[cfg_attr(target_os = "android", allow(dead_code))]
    pub(crate) fn set_mute(&self, muted: bool) {
        {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.muted = muted;
        }
        self.shared
            .api
            .set_prop_flag_async(self.shared.handle.0, "mute", muted);
    }

    pub(crate) fn set_rate(&self, rate: f64) {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let clamped = clamp_rate(rate);
        let spdif_update = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.rate = clamped;
            st.reconcile_audio_spdif()
        };
        let ctx = self.shared.handle.0;
        self.shared.api.set_prop_f64_async(ctx, "speed", clamped);
        if let Some((spdif, af, should_reload)) = spdif_update {
            self.apply_audio_spdif_update(&spdif, af, should_reload);
        }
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
        let hwdec = parsed.mpv_hwdec_for(self.shared.host.auto_hwdec());
        log::info!(
            "ntv.player: switching decoder mode -> hwdec={hwdec} (reload_vid={reload_vid:?})"
        );
        self.shared
            .api
            .set_prop_str_async_reply(ctx, REPLY_SET_HWDEC, "hwdec", hwdec);
        if let Some(vid) = reload_vid {
            // Re-selecting the active video track forces mpv's `reinit_video_chain` to tear down
            // and recreate `vd_lavc` cleanly with the new `hwdec` without dropping audio or streams.
            let vid_str = vid.to_string();
            self.shared.api.set_prop_str_async(ctx, "vid", "no");
            self.shared
                .api
                .set_prop_str_async_reply(ctx, REPLY_RELOAD_VIDEO, "vid", &vid_str);
        }
    }

    pub(crate) fn set_subtitle_inset_px(&self, inset_px: f64) {
        let changed_margin = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            st.subtitle_inset_px = inset_px.max(0.0);
            st.recompute_sub_margin_y()
        };
        if let Some(margin) = changed_margin {
            self.shared
                .api
                .set_prop_i64_async(self.shared.handle.0, "sub-margin-y", margin);
        }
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
                && self.shared.host.needs_vo_reset_on_media_change(
                    &st.info.telemetry.hwdec_current,
                    st.decoder_mode,
                );
            if reset_vo {
                st.video_reload_pending = st.video_reload_pending.saturating_add(1);
            }
            (chosen, reset_vo)
        };
        let ctx = self.shared.handle.0;
        if reset_vo {
            self.shared.host.reset_video_output(self.shared.api, ctx);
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
        apply_video_quality(self.shared.api, ctx, chosen);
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
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let af = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.audio_night_mode == enabled {
                return;
            }
            st.audio_night_mode = enabled;
            st.effective_audio_af(&st.applied_audio_spdif)
        };
        self.shared
            .api
            .set_prop_str_async(self.shared.handle.0, "af", af);
    }

    /// Updates user audio passthrough preference (`{ mode, codecs }`), reconciling `audio-spdif` and `af`.
    pub(crate) fn set_audio_passthrough(&self, json_str: &str) {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let pref = AudioPassthroughPref::parse_json(json_str);
        let spdif_update = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.audio_passthrough == pref {
                return;
            }
            st.audio_passthrough = pref;
            st.reconcile_audio_spdif()
        };
        if let Some((spdif, af, should_reload)) = spdif_update {
            self.apply_audio_spdif_update(&spdif, af, should_reload);
        }
    }

    /// Updates host-probed HDMI/digital passthrough codecs (Android `AudioPassthroughProbe`),
    /// reconciling `audio-spdif`, `af`, and `StreamInfo.audioPassthroughCapabilities`.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn set_host_passthrough_codecs(&self, json_str: &str) {
        if self.shared.shutting_down.load(Ordering::Acquire) {
            return;
        }
        let codecs = state::parse_passthrough_codec_list_json(json_str);
        let next_support = HostPassthroughSupport::Probed(codecs);
        let (spdif_update, info_opt) = {
            let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            let caps = next_support.display_capabilities();
            st.host_passthrough_support = next_support;
            st.info.telemetry.audio_passthrough_capabilities = caps;
            let spdif_update = st.reconcile_audio_spdif();
            let info_opt = if st.has_media {
                st.info.emit_immediate()
            } else {
                None
            };
            (spdif_update, info_opt)
        };
        if let Some((spdif, af, should_reload)) = spdif_update {
            self.apply_audio_spdif_update(&spdif, af, should_reload);
        }
        if let Some(info) = info_opt {
            emit_to_host(&self.shared, "info", &info);
        }
    }

    fn apply_audio_spdif_update(&self, spdif: &str, af: &str, should_reload: bool) {
        let ctx = self.shared.handle.0;
        self.shared
            .api
            .set_prop_str_async(ctx, "audio-spdif", spdif);
        self.shared.api.set_prop_str_async(ctx, "af", af);
        if should_reload {
            self.shared
                .api
                .command_async_args(ctx, &["audio-reload"]);
        }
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
        notify_host_state(&self.shared);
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

    /// Captures the active video frame via `screenshot-to-file <tmp_path> video` on a background thread.
    pub(crate) fn capture_cover(&self, key: &str, tmp_path: &str) {
        cover::start_capture(&self.shared, key, tmp_path);
    }

    /// Deterministic idempotent shutdown safe to invoke via `Arc<MpvEngine>` before dropping:
    /// 1. Detach host video output synchronously (e.g. `vo=null`, `wid=0`, release `Surface` `GlobalRef` or swapchain ref).
    /// 2. Set `shutting_down`, close background command gate, cancel host streams, send `quit` + `mpv_wakeup`.
    /// 3. Join the event loop thread and drain in-flight background `mpv_command` / `load_media` calls.
    /// 4. Call `mpv_terminate_destroy`, invoke `host.after_destroy()`, and clean cached subtitles.
    pub(crate) fn shutdown(&self) {
        if self.destroyed.swap(true, Ordering::AcqRel) {
            return;
        }
        let ctx = self.shared.handle.0;
        self.shared.host.detach_video_output(self.shared.api, ctx);
        self.shared.shutting_down.store(true, Ordering::Release);
        self.shared.close_mpv_calls();
        self.shared.host.cancel_streams();
        let _ = self.shared.api.command_async_args(ctx, &["quit"]);
        unsafe { (self.shared.api.wakeup)(ctx) };
        let thread_handle = self
            .event_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(handle) = thread_handle {
            let _ = handle.join();
        }
        self.shared.wait_mpv_calls_drained();
        destroy_handle(self.shared.api, ctx);
        self.shared.host.after_destroy();
        clear_sub_cache(&self.shared.sub_cache_dir);
    }
}

impl Drop for MpvEngine {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Allocates, configures, and initializes a `libmpv` handle on the current thread.
fn create_and_init_handle_direct(
    api: &'static MpvApi,
    host: &dyn PlayerHost,
) -> Result<SendHandle, String> {
    let raw_handle = unsafe { (api.create)() };
    if raw_handle.is_null() {
        return Err("mpv_create returned null".to_owned());
    }

    configure_initial_options(api, raw_handle, host);
    unsafe {
        (api.request_log_messages)(raw_handle, c"warn".as_ptr());
    }

    let init_rc = unsafe { (api.initialize)(raw_handle) };
    if init_rc != MPV_ERROR_SUCCESS {
        let msg = api.error_text(init_rc);
        destroy_handle(api, raw_handle);
        return Err(format!("mpv_initialize failed: {msg}"));
    }

    Ok(SendHandle(raw_handle))
}

/// Runs `mpv_create`, initial option setup, and `mpv_initialize` on a dedicated joined worker
/// thread on Windows so `libmpv` can never mutate COM/OLE apartment state on NSH's STA UI thread
/// (`nsh-ui`), preserving the OLE apartment required by WebView2 and drag-and-drop.
#[cfg(target_os = "windows")]
fn create_and_init_handle(
    api: &'static MpvApi,
    host: &Arc<dyn PlayerHost>,
) -> Result<*mut mpv_handle, String> {
    let worker_host = Arc::clone(host);
    let join_handle = thread::Builder::new()
        .name("ntv-mpv-init".to_owned())
        .spawn(move || create_and_init_handle_direct(api, worker_host.as_ref()))
        .map_err(|err| format!("spawn mpv init thread: {err}"))?;
    match join_handle.join() {
        Ok(Ok(handle)) => Ok(handle.0),
        Ok(Err(err)) => Err(err),
        Err(_) => Err("mpv init thread panicked".to_owned()),
    }
}

/// Runs `mpv_create`, initial option setup, and `mpv_initialize` directly on the caller thread on
/// non-Windows targets (e.g. Android).
#[cfg(not(target_os = "windows"))]
fn create_and_init_handle(
    api: &'static MpvApi,
    host: &Arc<dyn PlayerHost>,
) -> Result<*mut mpv_handle, String> {
    create_and_init_handle_direct(api, host.as_ref()).map(|handle| handle.0)
}

/// Runs `mpv_terminate_destroy` synchronously on a dedicated joined worker thread on Windows.
///
/// After audio playback with `ao=wasapi`, `libmpv`'s `mpv_terminate_destroy` executes an
/// unbalanced `CoUninitialize()` on its calling thread. Running teardown directly on NSH's STA UI
/// thread (`nsh-ui`, initialized once via `OleInitialize`) drops the STA refcount to zero, breaking
/// every subsequent WebView2 creation (`CO_E_NOTINITIALIZED`) and OLE drag-and-drop
/// (`RevokeDragDrop` -> `RPC_E_WRONG_THREAD`). Joining a dedicated worker thread preserves exact
/// synchronous teardown ordering between `VisualTree::detach_and_commit`, `host.clear_swapchain`,
/// `event_thread.join`, `wait_mpv_calls_drained`, `terminate_destroy`, `host.after_destroy`, and
/// `clear_sub_cache`.
#[cfg(target_os = "windows")]
fn destroy_handle(api: &'static MpvApi, ctx: *mut mpv_handle) {
    let handle = SendHandle(ctx);
    match thread::Builder::new()
        .name("ntv-mpv-destroy".to_owned())
        .spawn(move || {
            let moved = handle;
            // SAFETY: Callers guarantee `moved.0` is exclusively owned (`event_thread` joined and
            // all background mpv calls drained, or handle failed initialization before sharing).
            unsafe {
                (api.terminate_destroy)(moved.0);
            }
        }) {
        Ok(join_handle) => {
            if join_handle.join().is_err() {
                log::warn!("ntv.player: mpv destroy thread panicked");
            }
        }
        Err(err) => {
            log::error!(
                "ntv.player: failed to spawn mpv destroy thread ({err}); falling back to caller thread"
            );
            // SAFETY: Same exclusivity guarantee as above; last-resort fallback avoids leaking the
            // mpv handle and violating `host.after_destroy()`'s post-teardown invariant.
            unsafe {
                (api.terminate_destroy)(ctx);
            }
        }
    }
}

/// Runs `mpv_terminate_destroy` directly on the caller thread on non-Windows targets (e.g. Android).
#[cfg(not(target_os = "windows"))]
fn destroy_handle(api: &'static MpvApi, ctx: *mut mpv_handle) {
    // SAFETY: Callers guarantee `ctx` is exclusively owned with no concurrent libmpv calls.
    unsafe {
        (api.terminate_destroy)(ctx);
    }
}
