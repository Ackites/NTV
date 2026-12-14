//! DirectComposition visual tree hosting `libmpv`'s D3D11 composition swapchain inside NSH.
//!
//! Mirrors NSH's own `Portal` visual stack (`outer` clip/opacity -> `inner` transform/rounded-corner
//! clip/swapchain content) so TSX overlays, menus, and dialogs render cleanly above the video with
//! zero Win32 airspace issues.

use nsh_platform_windows::{
    Placement,
    windows::{
        Win32::Graphics::DirectComposition::{
            IDCompositionDesktopDevice, IDCompositionRectangleClip, IDCompositionVisual2,
            IDCompositionVisual3,
        },
        core::{IUnknown, Interface},
    },
};

/// DirectComposition visual wrapper owned by one [`super::WindowsPlayer`] instance on the UI thread.
pub(super) struct VisualTree {
    device: IDCompositionDesktopDevice,
    outer: IDCompositionVisual2,
    inner: IDCompositionVisual2,
    corners: IDCompositionRectangleClip,
    attached_raw: usize,
    /// Keeps an explicit COM reference alive alongside DComp's internal `AddRef` until detached.
    attached_ref: Option<IUnknown>,
    applied: Option<Placement>,
}

impl VisualTree {
    /// Creates an `outer -> inner` visual pair with a rounded-rectangle clip on `device`.
    pub(super) fn new(device: &IDCompositionDesktopDevice) -> Result<Self, String> {
        // SAFETY: All DirectComposition calls execute on the UI thread with the live window `device`.
        unsafe {
            let outer = device
                .CreateVisual()
                .map_err(|e| format!("CreateVisual(outer): {e}"))?;
            let inner = device
                .CreateVisual()
                .map_err(|e| format!("CreateVisual(inner): {e}"))?;
            let corners = device
                .CreateRectangleClip()
                .map_err(|e| format!("CreateRectangleClip: {e}"))?;
            inner
                .SetClip(&corners)
                .map_err(|e| format!("inner.SetClip: {e}"))?;
            outer
                .AddVisual(&inner, true, None)
                .map_err(|e| format!("outer.AddVisual: {e}"))?;
            Ok(Self {
                device: device.clone(),
                outer,
                inner,
                corners,
                attached_raw: 0,
                attached_ref: None,
                applied: None,
            })
        }
    }

    /// Returns the root `outer` visual to hand back to NSH's composition stack.
    pub(super) fn outer_visual(&self) -> IDCompositionVisual2 {
        self.outer.clone()
    }

    /// Clears cached placement when the component is hidden/not drawn on the current frame.
    pub(super) fn reset_placement(&mut self) {
        self.applied = None;
    }

    /// Applies transform, bounds, rounded-corner clip, ancestor clip, and opacity when changed.
    pub(super) fn apply_placement(&mut self, p: &Placement) {
        if self.applied == Some(*p) {
            return;
        }
        self.applied = Some(*p);
        let (w, h) = (p.size.0.max(0) as f32, p.size.1.max(0) as f32);
        // SAFETY: DirectComposition visual mutations on the UI thread before NSH calls `device.Commit()`.
        unsafe {
            let _ = self.inner.SetTransform2(&p.matrix);
            let c = &self.corners;
            let _ = c.SetLeft2(0.0);
            let _ = c.SetTop2(0.0);
            let _ = c.SetRight2(w);
            let _ = c.SetBottom2(h);
            let [tl, tr, br, bl] = p.radii;
            let _ = c.SetTopLeftRadiusX2(tl);
            let _ = c.SetTopLeftRadiusY2(tl);
            let _ = c.SetTopRightRadiusX2(tr);
            let _ = c.SetTopRightRadiusY2(tr);
            let _ = c.SetBottomRightRadiusX2(br);
            let _ = c.SetBottomRightRadiusY2(br);
            let _ = c.SetBottomLeftRadiusX2(bl);
            let _ = c.SetBottomLeftRadiusY2(bl);
            let _ = self.outer.SetClip2(&p.clip);
            if let Ok(v3) = self.outer.cast::<IDCompositionVisual3>() {
                let _ = v3.SetOpacity2(p.alpha.clamp(0.0, 1.0));
            }
        }
    }

    /// Synchronizes `inner`'s DComp content with `next` (`Some(swapchain)` or `None` to detach).
    ///
    /// When `commit_now` is `true` (mandatory during teardown or window rebind), commits the
    /// DirectComposition device immediately so DWM releases its reference before mpv destroys the
    /// swapchain/D3D11 device. During normal `placed()` frames, NSH commits right after `placed()`.
    pub(super) fn sync_swapchain(&mut self, next: Option<&IUnknown>, commit_now: bool) {
        let next_raw = next.map_or(0, |unk| unk.as_raw() as usize);
        if self.attached_raw == next_raw {
            return;
        }
        // SAFETY: `unk` is a live COM `AddRef`'d `IDXGISwapChain` interface; `SetContent` adds its own ref.
        unsafe {
            match next {
                None => {
                    if let Err(err) = self.inner.SetContent(None) {
                        log::warn!("ntv.player: DComp SetContent(None) failed: {err}");
                    }
                    self.attached_raw = 0;
                    self.attached_ref = None;
                }
                Some(unk) => match self.inner.SetContent(unk) {
                    Ok(()) => {
                        self.attached_raw = next_raw;
                        self.attached_ref = Some(unk.clone());
                    }
                    Err(err) => {
                        log::warn!("ntv.player: DComp SetContent(0x{next_raw:x}) failed: {err}");
                    }
                },
            }
            if commit_now && let Err(err) = self.device.Commit() {
                log::warn!("ntv.player: DComp Commit() failed: {err}");
            }
        }
    }

    /// Synchronously detaches any attached swapchain and commits DComp before mpv teardown.
    pub(super) fn detach_and_commit(&mut self) {
        self.sync_swapchain(None, true);
    }
}
