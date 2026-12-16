//! Platform host port (`PlayerHost`) decoupling the platform-neutral `libmpv` engine from OS adapters.
//!
//! Each platform adapter (Android JNI in `crate::android::host`, Windows desktop in Phase 2) implements
//! [`PlayerHost`] to supply video output lifecycle hooks, platform mpv options, UI event delivery,
//! external subtitle fetching, source error diagnostics, and captured cover persistence.

use std::collections::BTreeMap;

use crate::mpv::{
    ffi::{MpvApi, mpv_handle},
    state::{DecoderMode, HostPassthroughSupport},
};

/// Lightweight playback state snapshot pushed to the host (e.g. Android `PlaybackSession`, desktop SMTC).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PlaybackSnapshot {
    pub(crate) playing: bool,
    pub(crate) buffering: bool,
    pub(crate) ended: bool,
    pub(crate) position_ms: i64,
    pub(crate) duration_ms: i64,
    pub(crate) speed: f32,
}

/// Parameters for loading a media episode into [`crate::mpv::engine::MpvEngine`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct LoadRequest<'a> {
    pub(crate) playback_url: &'a str,
    pub(crate) stream_id: i64,
    pub(crate) proxy_session: &'a str,
    pub(crate) subtitles_json: &'a str,
    pub(crate) headers_json: &'a str,
    pub(crate) live: bool,
}

/// Platform adapter port implemented per target OS and injected into [`crate::mpv::engine::MpvEngine`].
pub(crate) trait PlayerHost: Send + Sync {
    /// Runs any one-time process/API setup required before `mpv_create` (e.g. Android `av_jni_set_java_vm`).
    fn prepare_api(&self, _api: &MpvApi) {}

    /// Platform-specific `mpv_set_option_string` pairs applied before `mpv_initialize`
    /// (VO, GPU context/API, audio output, font directory, input flags, etc.).
    fn initial_options(&self) -> Vec<(&'static str, String)>;

    /// Platform `hwdec` property value used when `DecoderMode::Auto` is active.
    fn auto_hwdec(&self) -> &'static str;

    /// Initial host audio passthrough capability model (probed on Android, AO-negotiated on Windows).
    fn initial_passthrough_support(&self) -> HostPassthroughSupport {
        HostPassthroughSupport::NegotiatedByAo
    }

    /// Registers any host-managed custom `mpv_stream_cb` protocols after `mpv_initialize`.
    fn register_streams(&self, _api: &MpvApi, _ctx: *mut mpv_handle) -> Result<(), String> {
        Ok(())
    }

    /// Cancels any in-flight host stream reads before switching media, stopping, or shutting down.
    fn cancel_streams(&self) {}

    /// Reclaims host resources that must outlive `mpv_terminate_destroy` (e.g. `stream_cb` user data).
    fn after_destroy(&self) {}

    /// Whether the engine should observe `display-swapchain` and `vo-configured` and invoke
    /// [`Self::on_video_output_change`] on video-output lifecycle transitions (Windows DComp composition).
    fn observe_video_output(&self) -> bool {
        false
    }

    /// Invoked on the mpv event thread when video output or swapchain state may have changed.
    ///
    /// `swapchain_update` is `Some(ptr)` when driven by an observed `display-swapchain` update
    /// (`Some(0)` on `MPV_FORMAT_NONE` or `vo-configured=false`), or `None` on lifecycle events
    /// (`FILE_LOADED`, `VIDEO_RECONFIG`, `PLAYBACK_RESTART`, `vo-configured=true`) so the host can
    /// query `display-swapchain` directly.
    fn on_video_output_change(
        &self,
        _api: &MpvApi,
        _ctx: *mut mpv_handle,
        _swapchain_update: Option<usize>,
    ) {
    }

    /// Whether a video output target is currently attached and eligible for frame capture.
    fn has_video_output(&self) -> bool;

    /// Notifies the host that the rendering viewport changed dimensions (physical pixels).
    fn on_view_resize(&self, _api: &MpvApi, _ctx: *mut mpv_handle, _width: i32, _height: i32) {}

    /// Synchronously detaches the video output before engine teardown or surface destruction.
    fn detach_video_output(&self, _api: &MpvApi, _ctx: *mut mpv_handle) {}

    /// Whether switching media or video variants requires tearing down and recreating the VO
    /// (needed on Android for MediaCodec `AImageReader` BufferQueue disconnection).
    fn needs_vo_reset_on_media_change(&self, _hwdec_current: &str, _mode: DecoderMode) -> bool {
        false
    }

    /// Tears down and recreates the active VO chain when attached (Android MediaCodec workaround).
    fn reset_video_output(&self, _api: &MpvApi, _ctx: *mut mpv_handle) {}

    /// Emits a JSON-serialized player event (`load`, `buffer`, `error`, `end`, `tracks`, `chapters`, `info`, `coverCaptured`).
    fn emit_event(&self, name: &str, json: &str);

    /// Typed fast path for periodic playback progress updates (`currentTime`, `duration` in seconds).
    fn emit_progress(&self, current_time: f64, duration: f64);

    /// Publishes an updated playback snapshot for OS media session / transport controls.
    fn on_playback_state(&self, _snapshot: PlaybackSnapshot) {}

    /// Reads and clears the last structured source/proxy error JSON for the active episode, if any.
    fn take_source_error(&self, _stream_id: i64, _proxy_session: &str) -> Option<String> {
        None
    }

    /// Queries optional disc PID -> ISO 639-2 language metadata once probing completes.
    ///
    /// Returns `None` while probing is still pending, `Some(empty)` when unavailable, or `Some(map)`.
    fn disc_track_languages(&self, _stream_id: i64) -> Option<BTreeMap<i64, String>> {
        Some(BTreeMap::new())
    }

    /// Downloads an external subtitle URL with optional header isolation, returning `(content_type, raw_bytes)`.
    fn fetch_subtitle(
        &self,
        stream_id: i64,
        url: &str,
        headers_json: &str,
        isolate_headers: bool,
        max_bytes: i32,
    ) -> Result<(Option<String>, Vec<u8>), String>;

    /// Persists a screenshot file captured by `screenshot-to-file` into custom cover storage under `key`.
    fn finalize_captured_cover(&self, tmp_path: &str, key: &str) -> Result<(), String>;
}
