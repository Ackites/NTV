//! Windows desktop `ntv.player` native component backed by `libmpv` DirectComposition composition
//! swapchain (`d3d11-output-mode=composition`), `MpvEngine`, and `crate::gateway`.

#[cfg(test)]
mod com_tests;
mod dirs;
mod host;
mod protocol;
mod visual;

use std::{
    fs,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    thread,
};

use nsh_core::JsonValue;
use nsh_platform_windows::{
    ComponentContext, Components, NativeComponent, Placement,
    windows::Win32::{
        Graphics::DirectComposition::{IDCompositionDesktopDevice, IDCompositionVisual2},
        UI::HiDpi::{GetDpiForSystem, GetDpiForWindow},
    },
};
use serde_json::json;

pub(crate) use self::dirs::record_engine_dirs;
use self::{
    dirs::{PlayerDirs, resolve_player_dirs},
    host::WindowsPlayerHost,
    protocol::{
        PendingProps, SubtitleQueue, encode_object_prop, merge_subtitles, parse_bool_arg,
        parse_capture_cover_key, parse_level_arg, parse_media_prop, parse_number_prop,
        parse_quality_prop, parse_seek_arg, parse_select_track_arg, unwrap_subtitle_list_arg,
    },
    visual::VisualTree,
};
use crate::{
    gateway::{self, GatewayError},
    media::{MediaSubtitle, PlayMedia, StreamHint},
    mpv::{
        engine::MpvEngine,
        host::{LoadRequest, PlayerHost},
    },
};

/// The component name TSX declares with `nativeComponent("ntv.player")`.
pub(crate) const NAME: &str = "ntv.player";

/// Monotonic sequence suffix for temporary `screenshot-to-file` cover captures.
static CAPTURE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Registers the Windows `ntv.player` component on NSH's desktop component registry.
pub(crate) fn register(components: &Components) {
    components.register(
        NAME,
        Rc::new(|context: ComponentContext| -> Box<dyn NativeComponent> {
            Box::new(WindowsPlayer::new(context))
        }),
    );
}

/// Active `ntv.player` instance on Windows.
///
/// Defers `MpvEngine::create` until the first `placed(Some(p))` with `p.size > (0, 0)` because
/// `libmpv`'s `d3d11_init` requires a positive `d3d11-composition-size` at initialization time.
struct WindowsPlayer {
    ctx: ComponentContext,
    dirs: PlayerDirs,
    visual: Option<VisualTree>,
    host: Option<Arc<WindowsPlayerHost>>,
    engine: Option<Arc<MpvEngine>>,
    init_failed: bool,
    props: PendingProps,
    active_media: Option<PlayMedia>,
    sub_queue: Arc<Mutex<SubtitleQueue>>,
    load_gen: Arc<AtomicU64>,
    last_sent_size: Option<(i32, i32)>,
    last_dpi_scale: f64,
}

impl WindowsPlayer {
    fn new(ctx: ComponentContext) -> Self {
        let dirs = resolve_player_dirs();
        let player = Self {
            ctx,
            dirs,
            visual: None,
            host: None,
            engine: None,
            init_failed: false,
            props: PendingProps::default(),
            active_media: None,
            sub_queue: Arc::new(Mutex::new(SubtitleQueue::default())),
            load_gen: Arc::new(AtomicU64::new(0)),
            last_sent_size: None,
            last_dpi_scale: current_dpi_scale(),
        };
        player.emit_levels();
        player
    }

    fn emit_levels(&self) {
        let reported_volume = if self.props.muted {
            0.0
        } else {
            self.props.volume.clamp(0.0, 1.0)
        };
        self.ctx.emit(
            "levels",
            json!({ "brightness": 1.0, "volume": reported_volume }),
        );
    }

    /// Initializes `MpvEngine` once a non-zero physical pixel size is available from `placed()`.
    fn ensure_engine(&mut self, size: (i32, i32)) {
        if self.engine.is_some() || self.init_failed || size.0 <= 0 || size.1 <= 0 {
            return;
        }
        let host = Arc::new(WindowsPlayerHost::new(
            self.ctx.clone(),
            size,
            self.dirs.clone(),
        ));
        match MpvEngine::create(
            Arc::clone(&host) as Arc<dyn PlayerHost>,
            &self.dirs.cache_root,
            Vec::new(),
        ) {
            Ok(engine) => {
                let engine = Arc::new(engine);
                self.last_sent_size = Some(size);
                self.last_dpi_scale = current_dpi_scale();
                // Apply all props that arrived before first layout.
                engine.set_paused(self.props.paused);
                engine.set_rate(self.props.rate);
                engine.set_resize_mode(&self.props.resize_mode);
                engine.set_decoder_mode(&self.props.decoder_mode);
                // Seed initial view height before applying `subtitleInset` so subtitles lift
                // immediately without waiting for a window resize.
                engine.set_view_height_px(size.1);
                engine.set_subtitle_inset_px(self.props.subtitle_inset_pt * self.last_dpi_scale);
                engine.set_subtitle_delay(self.props.subtitle_delay);
                engine.set_audio_delay(self.props.audio_delay);
                engine.set_quality(&self.props.quality);
                if !self.props.subtitle_style_json.is_empty() {
                    engine.set_subtitle_style(&self.props.subtitle_style_json);
                }
                if !self.props.track_prefs_json.is_empty() {
                    engine.set_track_prefs(&self.props.track_prefs_json);
                }
                engine.set_audio_night_mode(self.props.audio_night_mode);
                if !self.props.audio_passthrough_json.is_empty() {
                    engine.set_audio_passthrough(&self.props.audio_passthrough_json);
                }
                engine.set_volume(self.props.volume);
                engine.set_mute(self.props.muted);

                self.host = Some(host);
                self.engine = Some(engine);

                if let Some(media) = self.props.media.clone() {
                    self.start_media(media);
                }
            }
            Err(err) => {
                log::error!("ntv.player: failed to initialize Windows libmpv engine: {err}");
                self.init_failed = true;
                self.ctx.emit(
                    "error",
                    json!({
                        "message": err,
                        "code": "ERR_PLAYER_UNAVAILABLE",
                    }),
                );
            }
        }
    }

    fn apply_media_change(&mut self, next: Option<PlayMedia>) {
        if next == self.props.media
            && (next.is_none() || self.engine.is_none() || next == self.active_media)
        {
            return;
        }
        let media_changed = self.props.media.is_some() && next != self.props.media;
        self.props.media = next.clone();
        if self.engine.is_none() {
            if next.is_none() || media_changed {
                self.sub_queue
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear();
                self.active_media = None;
            }
            return;
        }
        match next {
            None => self.stop_playback(),
            Some(media) => {
                if self.active_media.as_ref() == Some(&media) {
                    self.flush_queued_subtitles();
                    return;
                }
                self.start_media(media);
            }
        }
    }

    fn stop_playback(&mut self) {
        let generation = self.load_gen.fetch_add(1, Ordering::AcqRel) + 1;
        self.active_media = None;
        self.sub_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        if let Some(engine) = self.engine.as_ref() {
            engine.stop();
        }
        if let Some(host) = self.host.as_ref() {
            host.advance_generation(generation);
        }
    }

    fn start_media(&mut self, media: PlayMedia) {
        if media.is_disc_image() {
            // Stop any active previous episode before rejecting unsupported disc images, and
            // retain `active_media` so re-renders with the same prop do not re-emit the error.
            self.stop_playback();
            self.active_media = Some(media);
            self.ctx.emit(
                "error",
                json!({
                    "code": "ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED",
                    "message": "Disc images are not supported on Windows desktop in v1",
                }),
            );
            return;
        }

        let (Some(engine), Some(host)) = (self.engine.as_ref(), self.host.as_ref()) else {
            return;
        };
        let generation = self.load_gen.fetch_add(1, Ordering::AcqRel) + 1;
        let had_active_media = self.active_media.is_some();
        self.active_media = Some(media.clone());
        if had_active_media {
            // Stop prior playback before fencing/closing its gateway so audio stops immediately
            // and closing the old gateway cannot surface a stray `END_FILE(ERROR)` behind the next load.
            engine.stop();
        }
        host.advance_generation(generation);
        self.sub_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .begin_load(generation, had_active_media);

        self.ctx.emit("loadStart", json!({}));

        let engine = Arc::clone(engine);
        let host = Arc::clone(host);
        let sub_queue = Arc::clone(&self.sub_queue);
        let load_gen = Arc::clone(&self.load_gen);
        let ctx = self.ctx.clone();

        if let Err(err) = thread::Builder::new()
            .name("ntv-media-load".to_owned())
            .spawn(move || {
                resolve_and_load_media(engine, host, ctx, sub_queue, load_gen, generation, media);
            })
        {
            self.sub_queue
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .abort_load(generation);
            if let Some(engine) = self.engine.as_ref() {
                engine.stop();
            }
            log::warn!("ntv.player: failed to spawn media load thread: {err}");
            self.ctx.emit(
                "error",
                json!({
                    "message": format!("Failed to start playback loader: {err}"),
                    "code": "ERROR_CODE_IO_UNSPECIFIED",
                }),
            );
        }
    }

    fn flush_queued_subtitles(&mut self) {
        let batch = self
            .sub_queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_idle();
        if batch.is_empty() {
            return;
        }
        if let Some(engine) = self.engine.as_ref()
            && let Ok(json) = serde_json::to_string(&batch)
        {
            engine.append_external_subtitles(&json);
        }
    }

    /// Race-free teardown order verified by spike:
    /// 1. Cancel pending media loads and fence host generation.
    /// 2. Detach DComp swapchain (`SetContent(None)` + `Commit()`) and clear host COM ref BEFORE mpv teardown.
    /// 3. Shut down `MpvEngine` (`quit` -> `wakeup` -> `join` -> drain -> `mpv_terminate_destroy` -> close gateway).
    fn teardown(&mut self) {
        self.load_gen.fetch_add(1, Ordering::AcqRel);
        if let Some(vis) = self.visual.as_mut() {
            vis.detach_and_commit();
        }
        if let Some(host) = self.host.as_ref() {
            host.clear_swapchain();
            host.close_gateway();
        }
        if let Some(engine) = self.engine.take() {
            engine.shutdown();
        }
        if let Some(host) = self.host.take() {
            host.close_gateway();
        }
        self.last_sent_size = None;
    }
}

impl NativeComponent for WindowsPlayer {
    fn composed(&self) -> bool {
        true
    }

    fn visual(&mut self, device: &IDCompositionDesktopDevice) -> Option<IDCompositionVisual2> {
        if let Some(mut old) = self.visual.take() {
            old.detach_and_commit();
        }
        match VisualTree::new(device) {
            Ok(mut tree) => {
                if let Some(swapchain) = self.host.as_ref().and_then(|h| h.current_swapchain()) {
                    tree.sync_swapchain(Some(&swapchain), false);
                }
                let outer = tree.outer_visual();
                self.visual = Some(tree);
                Some(outer)
            }
            Err(err) => {
                log::error!("ntv.player: VisualTree::new failed: {err}");
                None
            }
        }
    }

    fn placed(&mut self, at: Option<Placement>) {
        let Some(p) = at else {
            if let Some(vis) = self.visual.as_mut() {
                vis.reset_placement();
            }
            return;
        };

        if let Some(vis) = self.visual.as_mut() {
            vis.apply_placement(&p);
            let current = self.host.as_ref().and_then(|h| h.current_swapchain());
            // NSH calls `Composition::arrange()` -> `device.Commit()` immediately after `placed()`.
            vis.sync_swapchain(current.as_ref(), false);
        }

        if p.size.0 <= 0 || p.size.1 <= 0 {
            return;
        }

        if self.engine.is_none() {
            self.ensure_engine(p.size);
            return;
        }

        let scale = current_dpi_scale();
        if (scale - self.last_dpi_scale).abs() > 0.01 {
            self.last_dpi_scale = scale;
            if let Some(engine) = self.engine.as_ref() {
                engine.set_subtitle_inset_px(self.props.subtitle_inset_pt * scale);
            }
        }

        if self.last_sent_size != Some(p.size) {
            self.last_sent_size = Some(p.size);
            if let Some(engine) = self.engine.as_ref() {
                engine.resize_view(p.size.0, p.size.1);
            }
        }
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        match name {
            "media" => {
                let parsed = parse_media_prop(value);
                self.apply_media_change(parsed);
            }
            "paused" => {
                let flag = value.and_then(JsonValue::as_bool).unwrap_or(false);
                self.props.paused = flag;
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_paused(flag);
                }
            }
            "rate" => {
                let rate = parse_number_prop(value, 1.0, true);
                self.props.rate = rate;
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_rate(rate);
                }
            }
            "resizeMode" => {
                let mode = value.and_then(JsonValue::as_str).unwrap_or("fit");
                self.props.resize_mode = mode.to_owned();
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_resize_mode(mode);
                }
            }
            "decoderMode" => {
                let mode = value.and_then(JsonValue::as_str).unwrap_or("auto");
                self.props.decoder_mode = mode.to_owned();
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_decoder_mode(mode);
                }
            }
            "subtitleInset" => {
                let pt = parse_number_prop(value, 0.0, true).max(0.0);
                self.props.subtitle_inset_pt = pt;
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_subtitle_inset_px(pt * self.last_dpi_scale);
                }
            }
            "subtitleDelay" => {
                let seconds = parse_number_prop(value, 0.0, false);
                self.props.subtitle_delay = seconds;
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_subtitle_delay(seconds);
                }
            }
            "audioDelay" => {
                let seconds = parse_number_prop(value, 0.0, false);
                self.props.audio_delay = seconds;
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_audio_delay(seconds);
                }
            }
            "quality" => {
                let quality = parse_quality_prop(value);
                self.props.quality = quality.clone();
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_quality(&quality);
                }
            }
            "subtitleStyle" => {
                let json_str = encode_object_prop(value);
                self.props.subtitle_style_json = json_str.clone();
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_subtitle_style(&json_str);
                }
            }
            "trackPrefs" => {
                let json_str = encode_object_prop(value);
                self.props.track_prefs_json = json_str.clone();
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_track_prefs(&json_str);
                }
            }
            "audioNightMode" => {
                let flag = value.and_then(JsonValue::as_bool).unwrap_or(false);
                self.props.audio_night_mode = flag;
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_audio_night_mode(flag);
                }
            }
            "audioPassthrough" => {
                let json_str = encode_object_prop(value);
                self.props.audio_passthrough_json = json_str.clone();
                if let Some(engine) = self.engine.as_ref() {
                    engine.set_audio_passthrough(&json_str);
                }
            }
            // `session` and `cast` are Android media-session / DLNA features hidden on Windows v1.
            "session" | "cast" => {}
            _ => {}
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        match name {
            "seek" => {
                if let (Some(engine), Some(seconds)) = (self.engine.as_ref(), parse_seek_arg(args))
                {
                    engine.seek(seconds);
                }
            }
            "selectTrack" => {
                if let (Some(engine), Some((kind, id))) =
                    (self.engine.as_ref(), parse_select_track_arg(args))
                {
                    engine.select_track(&kind, &id);
                }
            }
            "addSubtitles" => {
                let payload = unwrap_subtitle_list_arg(args);
                let incoming: Vec<MediaSubtitle> =
                    serde_json::from_value(payload.clone()).unwrap_or_default();
                if incoming.is_empty() {
                    return;
                }
                let queued = self
                    .sub_queue
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .enqueue_if_needed(
                        self.engine.is_some(),
                        self.active_media.is_some(),
                        &incoming,
                    );
                if !queued
                    && let Some(engine) = self.engine.as_ref()
                    && let Ok(json_str) = serde_json::to_string(&incoming)
                {
                    engine.append_external_subtitles(&json_str);
                }
            }
            "captureCover" => {
                let key = parse_capture_cover_key(args);
                let Some(engine) = self.engine.as_ref() else {
                    self.ctx.emit(
                        "coverCaptured",
                        json!({ "key": key, "ok": false, "error": "No active video frame" }),
                    );
                    return;
                };
                let _ = fs::create_dir_all(&self.dirs.cache_root);
                let seq = CAPTURE_SEQ.fetch_add(1, Ordering::Relaxed);
                let tmp = self.dirs.cache_root.join(format!(
                    "ntv-cover-capture-{}-{seq}.jpg",
                    std::process::id()
                ));
                let tmp_str = tmp.to_string_lossy().into_owned();
                engine.capture_cover(key, &tmp_str);
            }
            "volume" => {
                if let Some(level) = parse_level_arg(args) {
                    let clamped = level.clamp(0.0, 1.0);
                    self.props.volume = clamped;
                    if clamped > 0.0 && self.props.muted {
                        self.props.muted = false;
                        if let Some(engine) = self.engine.as_ref() {
                            engine.set_mute(false);
                        }
                    }
                    if let Some(engine) = self.engine.as_ref() {
                        engine.set_volume(clamped);
                    }
                    self.emit_levels();
                }
            }
            "mute" => {
                if let Some(flag) = parse_bool_arg(args) {
                    self.props.muted = flag;
                    if let Some(engine) = self.engine.as_ref() {
                        engine.set_mute(flag);
                    }
                    self.emit_levels();
                }
            }
            "brightness" => {
                // Desktop does not alter monitor brightness; report current levels for UI parity.
                self.emit_levels();
            }
            _ => {}
        }
    }
}

impl Drop for WindowsPlayer {
    fn drop(&mut self) {
        self.teardown();
    }
}

/// Resolves transport (optional 512 B HTTP probe), opens the loopback gateway when needed, and
/// hands the final playback URL to `MpvEngine::load_media` off the Win32 UI thread.
fn resolve_and_load_media(
    engine: Arc<MpvEngine>,
    host: Arc<WindowsPlayerHost>,
    ctx: ComponentContext,
    sub_queue: Arc<Mutex<SubtitleQueue>>,
    load_gen: Arc<AtomicU64>,
    my_gen: u64,
    mut media: PlayMedia,
) {
    if load_gen.load(Ordering::Acquire) != my_gen {
        return;
    }

    // Sniff extensionless HTTP(S) streams when `stream_hint` is `Auto` (matching Android).
    if media.stream_hint == Some(StreamHint::Auto)
        && !media.is_direct_protocol()
        && !media.is_smb()
        && !media.is_hls()
        && !media.is_dash()
    {
        let sniffed = gateway::probe_transport(&media);
        if load_gen.load(Ordering::Acquire) != my_gen {
            return;
        }
        media.stream_hint = Some(sniffed);
    }

    let (playback_url, headers_json) = if gateway::needs_gateway(&media) {
        match gateway::open(&media) {
            Ok(session) => {
                let url = session.url().to_owned();
                if load_gen.load(Ordering::Acquire) != my_gen
                    || !host.install_gateway(my_gen, Some(session))
                {
                    return;
                }
                (url, String::new())
            }
            Err(err) => {
                if load_gen.load(Ordering::Acquire) != my_gen {
                    return;
                }
                engine.stop();
                sub_queue
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .abort_load(my_gen);
                let code = match &err {
                    GatewayError::InvalidMedia(_) => "ERROR_CODE_IO_UNSPECIFIED",
                    GatewayError::BindFailed(_)
                    | GatewayError::RuntimeInit(_)
                    | GatewayError::TokenGeneration(_) => "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
                };
                log::warn!("ntv.player: opening desktop gateway failed: {err}");
                ctx.emit(
                    "error",
                    json!({
                        "code": code,
                        "message": err.to_string(),
                    }),
                );
                return;
            }
        }
    } else {
        if !host.install_gateway(my_gen, None) {
            return;
        }
        let headers_json = if media.headers.is_empty() {
            String::new()
        } else {
            serde_json::to_string(&media.headers).unwrap_or_default()
        };
        (media.url.clone(), headers_json)
    };

    if load_gen.load(Ordering::Acquire) != my_gen
        || !host.set_active_headers(my_gen, media.headers.clone())
    {
        return;
    }

    let Some(queued_subs) = ({
        let mut q = sub_queue.lock().unwrap_or_else(|e| e.into_inner());
        if load_gen.load(Ordering::Acquire) != my_gen {
            None
        } else {
            q.take_for_load(my_gen)
        }
    }) else {
        return;
    };
    let merged_subs = merge_subtitles(&media.subtitles, &queued_subs);
    let subs_json = serde_json::to_string(&merged_subs).unwrap_or_else(|_| "[]".to_owned());

    engine.load_media(LoadRequest {
        playback_url: &playback_url,
        stream_id: 0,
        proxy_session: "",
        subtitles_json: &subs_json,
        headers_json: &headers_json,
        live: media.is_live(),
    });

    // Drain any subtitles pushed via `addSubtitles` while `engine.load_media` was executing.
    let late_subs = {
        let mut q = sub_queue.lock().unwrap_or_else(|e| e.into_inner());
        if load_gen.load(Ordering::Acquire) != my_gen {
            None
        } else {
            q.finish_load(my_gen)
        }
    };
    if let Some(batch) = late_subs
        && !batch.is_empty()
        && load_gen.load(Ordering::Acquire) == my_gen
        && let Ok(late_json) = serde_json::to_string(&batch)
    {
        engine.append_external_subtitles(&late_json);
    }
}

/// Queries the active NSH window's DPI scale factor (fallback to system DPI, clamped to 0.5..=4.0).
fn current_dpi_scale() -> f64 {
    let dpi = unsafe {
        match nsh_platform_windows::presenting_window() {
            Some(hwnd) => {
                let d = GetDpiForWindow(hwnd);
                if d > 0 { d } else { GetDpiForSystem() }
            }
            None => GetDpiForSystem(),
        }
    };
    if dpi == 0 {
        1.0
    } else {
        (f64::from(dpi) / 96.0).clamp(0.5, 4.0)
    }
}
