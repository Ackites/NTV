//! Windows [`PlayerHost`] implementation bridging [`crate::mpv::engine::MpvEngine`] with
//! NSH's `ComponentContext`, DirectComposition swapchain ownership, `crate::gateway`, and `crate::covers`.

use std::{
    collections::BTreeMap,
    ffi::c_void,
    fs,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use nsh_core::JsonValue;
use nsh_platform_windows::{
    ComponentContext,
    windows::core::{IUnknown, Interface},
};
use serde_json::json;

use super::{dirs::PlayerDirs, protocol::resolve_subtitle_headers};
use crate::{
    covers::{CoverStore, MAX_CACHE_BYTES, MAX_HOST_CUSTOM_IMAGE_BYTES},
    gateway::{self, GatewaySession},
    mpv::{
        ffi::{MpvApi, mpv_handle},
        host::PlayerHost,
        state::WINDOWS_AUTO_HWDEC,
    },
};

/// `Send + Sync` wrapper for an `AddRef`'d DXGI `IDXGISwapChain` COM interface (`IUnknown`).
///
/// # Safety
/// DXGI swap chains (`IDXGISwapChain`) are free-threaded COM objects whose `AddRef`/`Release`
/// refcounting is atomic; DComp `SetContent` is always invoked on the UI thread by `VisualTree`.
#[derive(Clone)]
struct SendUnknown(IUnknown);

// SAFETY: See doc comment above.
unsafe impl Send for SendUnknown {}
unsafe impl Sync for SendUnknown {}

/// Latched swapchain holder that permanently rejects re-insertion once teardown starts.
struct SwapchainSlot<T> {
    closed: bool,
    current: Option<(usize, T)>,
}

impl<T> Default for SwapchainSlot<T> {
    fn default() -> Self {
        Self {
            closed: false,
            current: None,
        }
    }
}

impl<T> SwapchainSlot<T> {
    /// Latches the slot closed and returns any held value to be dropped outside the mutex.
    fn close(&mut self) -> Option<T> {
        self.closed = true;
        self.current.take().map(|(_, v)| v)
    }

    /// Replaces the held value unless closed or pointer-equal, returning `(changed, value_to_drop)`.
    ///
    /// When closed, rejects `next` and returns it as `value_to_drop` so the caller releases it
    /// outside the lock without triggering a redraw or keeping a ref alive across mpv teardown.
    fn update(&mut self, next: Option<(usize, T)>) -> (bool, Option<T>) {
        if self.closed {
            return (false, next.map(|(_, v)| v));
        }
        let prev_raw = self.current.as_ref().map_or(0, |(raw, _)| *raw);
        let new_raw = next.as_ref().map_or(0, |(raw, _)| *raw);
        if prev_raw != new_raw {
            let prev = std::mem::replace(&mut self.current, next);
            (true, prev.map(|(_, v)| v))
        } else {
            (false, next.map(|(_, v)| v))
        }
    }

    fn current(&self) -> Option<&T> {
        if self.closed {
            None
        } else {
            self.current.as_ref().map(|(_, v)| v)
        }
    }
}

/// Windows desktop [`PlayerHost`] owned by [`super::WindowsPlayer`] and shared with [`crate::mpv::engine::MpvEngine`].
pub(super) struct WindowsPlayerHost {
    ctx: ComponentContext,
    initial_size: (i32, i32),
    /// Fast-path teardown latch checked before calling `IUnknown::from_raw_borrowed`.
    swapchain_closed: AtomicBool,
    swapchain: Mutex<SwapchainSlot<SendUnknown>>,
    /// `(generation, session)` so superseded background `ntv-media-load` workers cannot install
    /// stale gateway sessions after a newer load, stop, or teardown.
    active_gateway: Mutex<(u64, Option<GatewaySession>)>,
    /// `(generation, headers)` matching `active_gateway` monotonic generation gating.
    active_headers: Mutex<(u64, BTreeMap<String, String>)>,
    dirs: PlayerDirs,
}

impl WindowsPlayerHost {
    pub(super) fn new(ctx: ComponentContext, initial_size: (i32, i32), dirs: PlayerDirs) -> Self {
        Self {
            ctx,
            initial_size,
            swapchain_closed: AtomicBool::new(false),
            swapchain: Mutex::new(SwapchainSlot::default()),
            active_gateway: Mutex::new((0, None)),
            active_headers: Mutex::new((0, BTreeMap::new())),
            dirs,
        }
    }

    /// Returns a cloned COM reference to the currently published swapchain (if VO is configured).
    pub(super) fn current_swapchain(&self) -> Option<IUnknown> {
        self.swapchain
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .current()
            .map(|s| s.0.clone())
    }

    /// Permanently latches the swapchain slot closed and releases any held COM reference
    /// (must run before `event_thread.join()` and `mpv_terminate_destroy`).
    pub(super) fn clear_swapchain(&self) {
        self.swapchain_closed.store(true, Ordering::Release);
        let old = self
            .swapchain
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .close();
        drop(old);
    }

    /// Advances the host's generation fence, closing any prior gateway session and clearing active
    /// episode headers outside the locks so older background load workers cannot install stale state.
    pub(super) fn advance_generation(&self, generation: u64) {
        let old_gw = {
            let mut guard = self
                .active_gateway
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if generation >= guard.0 {
                guard.0 = generation;
                guard.1.take()
            } else {
                None
            }
        };
        drop(old_gw);

        let mut hdr = self
            .active_headers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if generation >= hdr.0 {
            hdr.0 = generation;
            hdr.1.clear();
        }
    }

    /// Installs `next` if `generation` is still current; otherwise drops `next` outside the lock
    /// and returns `false`.
    pub(super) fn install_gateway(&self, generation: u64, next: Option<GatewaySession>) -> bool {
        let (installed, to_drop) = {
            let mut guard = self
                .active_gateway
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if generation < guard.0 {
                (false, next)
            } else {
                guard.0 = generation;
                let prev = std::mem::replace(&mut guard.1, next);
                (true, prev)
            }
        };
        drop(to_drop);
        installed
    }

    /// Permanently fences and closes gateway/headers during engine teardown.
    pub(super) fn close_gateway(&self) {
        self.advance_generation(u64::MAX);
    }

    /// Updates episode HTTP/SMB headers for `generation` if not superseded.
    pub(super) fn set_active_headers(
        &self,
        generation: u64,
        headers: BTreeMap<String, String>,
    ) -> bool {
        let mut guard = self
            .active_headers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if generation < guard.0 {
            return false;
        }
        guard.0 = generation;
        guard.1 = headers;
        true
    }

    fn update_swapchain(&self, next_ptr: usize) {
        if self.swapchain_closed.load(Ordering::Acquire) {
            return;
        }
        let next_unk = if next_ptr == 0 {
            None
        } else {
            let raw = next_ptr as *mut c_void;
            // SAFETY: `display-swapchain` is a live borrowed `IDXGISwapChain*` owned by mpv on
            // this event-thread callback; `from_raw_borrowed` does not take ownership, and
            // `Clone::clone` calls `AddRef` immediately so the COM object stays valid until UI
            // `placed()` attaches or clears it.
            unsafe { IUnknown::from_raw_borrowed(&raw) }.map(|u| {
                let cloned = u.clone();
                (cloned.as_raw() as usize, SendUnknown(cloned))
            })
        };
        let (changed, to_drop) = self
            .swapchain
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .update(next_unk);
        drop(to_drop);
        if changed {
            // Wake NSH's UI thread so `placed()` runs `SetContent` right before `device.Commit()`.
            self.ctx.redraw();
        }
    }
}

impl PlayerHost for WindowsPlayerHost {
    fn initial_options(&self) -> Vec<(&'static str, String)> {
        let (w, h) = self.initial_size;
        vec![
            ("config", "no".to_owned()),
            ("vo", "gpu-next,gpu".to_owned()),
            ("gpu-context", "d3d11".to_owned()),
            ("d3d11-output-mode", "composition".to_owned()),
            ("d3d11-composition-size", format!("{w}x{h}")),
            ("ao", "wasapi".to_owned()),
            ("force-window", "yes".to_owned()),
            ("input-default-bindings", "no".to_owned()),
            ("input-vo-keyboard", "no".to_owned()),
        ]
    }

    fn auto_hwdec(&self) -> &'static str {
        WINDOWS_AUTO_HWDEC
    }

    fn observe_video_output(&self) -> bool {
        true
    }

    fn on_video_output_change(
        &self,
        api: &MpvApi,
        ctx: *mut mpv_handle,
        swapchain_update: Option<usize>,
    ) {
        let ptr = match swapchain_update {
            Some(p) => p,
            None => api
                .get_prop_i64(ctx, "display-swapchain")
                .map_or(0, |v| v as usize),
        };
        self.update_swapchain(ptr);
    }

    fn has_video_output(&self) -> bool {
        self.swapchain
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .current()
            .is_some()
    }

    fn on_view_resize(&self, api: &MpvApi, ctx: *mut mpv_handle, width: i32, height: i32) {
        let size = format!("{width}x{height}");
        api.set_prop_str_async(ctx, "d3d11-composition-size", &size);
    }

    fn detach_video_output(&self, _api: &MpvApi, _ctx: *mut mpv_handle) {
        self.clear_swapchain();
    }

    fn after_destroy(&self) {
        self.close_gateway();
    }

    fn emit_event(&self, name: &str, json: &str) {
        let data = serde_json::from_str(json).unwrap_or(JsonValue::Null);
        self.ctx.emit(name, data);
    }

    fn emit_progress(&self, current_time: f64, duration: f64) {
        self.ctx.emit(
            "progress",
            json!({ "currentTime": current_time, "duration": duration }),
        );
    }

    fn take_source_error(&self, _stream_id: i64, _proxy_session: &str) -> Option<String> {
        self.active_gateway
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .1
            .as_ref()
            .and_then(GatewaySession::take_last_error)
    }

    fn fetch_subtitle(
        &self,
        _stream_id: i64,
        url: &str,
        headers_json: &str,
        isolate_headers: bool,
        max_bytes: i32,
    ) -> Result<(Option<String>, Vec<u8>), String> {
        let episode_headers = self
            .active_headers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .1
            .clone();
        let headers = resolve_subtitle_headers(&episode_headers, headers_json, isolate_headers);
        let limit = usize::try_from(max_bytes).unwrap_or(0);
        gateway::fetch_subtitle(url, &headers, limit)
    }

    fn finalize_captured_cover(&self, tmp_path: &str, key: &str) -> Result<(), String> {
        let bytes =
            fs::read(tmp_path).map_err(|e| format!("Failed to read captured frame: {e}"))?;
        let _ = fs::remove_file(tmp_path);
        let store = CoverStore::new(
            self.dirs.cover_cache_dir.clone(),
            self.dirs.cover_custom_dir.clone(),
            MAX_CACHE_BYTES,
        );
        store
            .save_custom_bytes(key, &bytes, MAX_HOST_CUSTOM_IMAGE_BYTES)
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swapchain_slot_latch_blocks_reinsertion_after_close() {
        let mut slot: SwapchainSlot<&'static str> = SwapchainSlot::default();
        assert_eq!(slot.current(), None);

        let (changed, dropped) = slot.update(Some((0x1000, "sc1")));
        assert!(changed);
        assert_eq!(dropped, None);
        assert_eq!(slot.current(), Some(&"sc1"));

        // Identical pointer is a no-op and returns the incoming clone for outside-lock drop.
        let (changed, dropped) = slot.update(Some((0x1000, "sc1-dup")));
        assert!(!changed);
        assert_eq!(dropped, Some("sc1-dup"));

        // Different pointer swaps cleanly.
        let (changed, dropped) = slot.update(Some((0x2000, "sc2")));
        assert!(changed);
        assert_eq!(dropped, Some("sc1"));
        assert_eq!(slot.current(), Some(&"sc2"));

        // Close latches permanently and yields the held reference.
        assert_eq!(slot.close(), Some("sc2"));
        assert_eq!(slot.current(), None);

        // Any in-flight event-thread re-insertion after close is rejected immediately.
        let (changed, dropped) = slot.update(Some((0x3000, "sc3-late")));
        assert!(!changed);
        assert_eq!(dropped, Some("sc3-late"));
        assert_eq!(slot.current(), None);
    }
}
