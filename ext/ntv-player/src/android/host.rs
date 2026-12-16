//! Android JNI [`PlayerHost`] adapter and `AndroidEngine` handle owned by `NtvPlayerView`.

use std::{
    collections::BTreeMap,
    ffi::c_void,
    path::Path,
    ptr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicPtr, Ordering},
    },
};

use nsh::jni::{
    JNIEnv, JavaVM,
    objects::{GlobalRef, JClass, JObject, JValue},
};

use crate::{
    jvm,
    mpv::{
        engine::MpvEngine,
        ffi::{MpvApi, mpv_handle},
        host::{PlaybackSnapshot, PlayerHost},
        state::{ANDROID_AUTO_HWDEC, DecoderMode, HostPassthroughSupport},
        stream::StreamContext,
    },
};

/// Android [`PlayerHost`] bridging [`MpvEngine`] with `NtvPlayerView`, `StreamBridge`, `LocalMediaProxy`,
/// and `CoverExtractor` over JNI.
pub(super) struct AndroidPlayerHost {
    vm: JavaVM,
    view: GlobalRef,
    stream_ctx: Arc<StreamContext>,
    font_dir: String,
    /// JNI `GlobalRef` to the currently attached `android.view.Surface` (dropped only after `vo=null` + `wid=0`).
    surface: Mutex<Option<GlobalRef>>,
    /// Raw `Arc<StreamContext>` pointer registered with `mpv_stream_cb_add_ro`, reclaimed after `mpv_terminate_destroy`.
    stream_user_data: AtomicPtr<c_void>,
}

impl AndroidPlayerHost {
    fn new(
        env: &mut JNIEnv<'_>,
        view_obj: &JObject<'_>,
        font_dir: &str,
    ) -> Result<Arc<Self>, String> {
        let vm = env.get_java_vm().map_err(|e| format!("get_java_vm: {e}"))?;
        let view = env
            .new_global_ref(view_obj)
            .map_err(|e| format!("new_global_ref(view): {e}"))?;
        let stream_ctx = StreamContext::new(env)?;
        Ok(Arc::new(Self {
            vm,
            view,
            stream_ctx,
            font_dir: font_dir.to_owned(),
            surface: Mutex::new(None),
            stream_user_data: AtomicPtr::new(ptr::null_mut()),
        }))
    }

    /// Attaches an `android.view.Surface` as `wid` (JNI `GlobalRef` cast to `i64`, NOT `ANativeWindow*`)
    /// and switches video output to `gpu-next,gpu`.
    fn attach_surface(
        &self,
        env: &mut JNIEnv<'_>,
        surface_obj: &JObject<'_>,
        api: &MpvApi,
        ctx: *mut mpv_handle,
    ) {
        if surface_obj.is_null() {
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
        api.set_prop_i64(ctx, "wid", wid);
        api.set_prop_str(ctx, "vo", "gpu-next,gpu");
        drop(old);
    }
}

impl PlayerHost for AndroidPlayerHost {
    fn prepare_api(&self, api: &MpvApi) {
        // Mandatory on Android even for `hwdec=no` (`vo_android_init` and `ao_audiotrack` require JavaVM*).
        api.ensure_java_vm(self.vm.get_java_vm_pointer().cast());
    }

    fn initial_options(&self) -> Vec<(&'static str, String)> {
        let mut opts = vec![
            ("vo", "null".to_owned()),
            ("gpu-context", "android".to_owned()),
            ("opengl-es", "yes".to_owned()),
            ("ao", "audiotrack,opensles".to_owned()),
        ];
        if !self.font_dir.is_empty() {
            opts.push(("config", "yes".to_owned()));
            opts.push(("config-dir", self.font_dir.clone()));
            opts.push(("sub-fonts-dir", self.font_dir.clone()));
        }
        opts
    }

    fn auto_hwdec(&self) -> &'static str {
        ANDROID_AUTO_HWDEC
    }

    fn initial_passthrough_support(&self) -> HostPassthroughSupport {
        HostPassthroughSupport::Probed(Vec::new())
    }

    fn register_streams(&self, api: &MpvApi, ctx: *mut mpv_handle) -> Result<(), String> {
        let raw = self.stream_ctx.register(api, ctx)?;
        self.stream_user_data.store(raw, Ordering::Release);
        Ok(())
    }

    fn cancel_streams(&self) {
        self.stream_ctx.cancel_all();
    }

    fn after_destroy(&self) {
        let raw = self
            .stream_user_data
            .swap(ptr::null_mut(), Ordering::AcqRel);
        // SAFETY: called strictly once after `mpv_terminate_destroy` completes.
        unsafe {
            StreamContext::reclaim_user_data(raw);
        }
    }

    fn has_video_output(&self) -> bool {
        self.surface
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    fn on_view_resize(&self, api: &MpvApi, ctx: *mut mpv_handle, width: i32, height: i32) {
        let size = format!("{width}x{height}");
        api.set_prop_str_async(ctx, "android-surface-size", &size);
    }

    fn detach_video_output(&self, api: &MpvApi, ctx: *mut mpv_handle) {
        let mut guard = self.surface.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            return;
        }
        // Synchronously detach VO (`vo=null`, `wid=0`) BEFORE dropping the Surface `GlobalRef`.
        api.set_prop_str(ctx, "vo", "null");
        api.set_prop_i64(ctx, "wid", 0);
        *guard = None;
    }

    fn needs_vo_reset_on_media_change(&self, hwdec_current: &str, mode: DecoderMode) -> bool {
        hwdec_current == "mediacodec" || mode == DecoderMode::Auto
    }

    fn reset_video_output(&self, api: &MpvApi, ctx: *mut mpv_handle) {
        // Synchronously tear down the active video chain and VO when a Surface is attached so any
        // retained `vo`/`gl_video` frame referencing FFmpeg's `MediaCodecDecContext` is unreffed and
        // `AImageReader`'s `BufferQueue` is cleanly disconnected before the next hardware decoder
        // configures (preventing `BufferQueueProducer: connect: already connected`, err -22).
        let guard = self.surface.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            api.set_prop_str(ctx, "vid", "no");
            api.set_prop_str(ctx, "vo", "null");
            api.set_prop_str(ctx, "vo", "gpu-next,gpu");
        }
    }

    fn emit_event(&self, name: &str, json: &str) {
        let Ok(mut env) = self.vm.attach_current_thread_as_daemon() else {
            return;
        };
        let _ = env.with_local_frame(8, |env| {
            let jname = env.new_string(name)?;
            let jjson = env.new_string(json)?;
            if let Err(err) = env.call_method(
                self.view.as_obj(),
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

    fn emit_progress(&self, current_time: f64, duration: f64) {
        let Ok(mut env) = self.vm.attach_current_thread_as_daemon() else {
            return;
        };
        let _ = env.with_local_frame(4, |env| {
            if let Err(err) = env.call_method(
                self.view.as_obj(),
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

    fn on_playback_state(&self, snapshot: PlaybackSnapshot) {
        let Ok(mut env) = self.vm.attach_current_thread_as_daemon() else {
            return;
        };
        let _ = env.with_local_frame(4, |env| {
            if let Err(err) = env.call_method(
                self.view.as_obj(),
                "onEngineState",
                "(ZZZJJF)V",
                &[
                    JValue::Bool(u8::from(snapshot.playing)),
                    JValue::Bool(u8::from(snapshot.buffering)),
                    JValue::Bool(u8::from(snapshot.ended)),
                    JValue::Long(snapshot.position_ms),
                    JValue::Long(snapshot.duration_ms),
                    JValue::Float(snapshot.speed),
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

    fn take_source_error(&self, stream_id: i64, proxy_session: &str) -> Option<String> {
        self.stream_ctx
            .take_last_error(stream_id)
            .or_else(|| take_proxy_error(&self.vm, proxy_session))
    }

    fn disc_track_languages(&self, stream_id: i64) -> Option<BTreeMap<i64, String>> {
        self.stream_ctx.track_languages(stream_id)
    }

    fn fetch_subtitle(
        &self,
        stream_id: i64,
        url: &str,
        headers_json: &str,
        isolate_headers: bool,
        max_bytes: i32,
    ) -> Result<(Option<String>, Vec<u8>), String> {
        self.stream_ctx
            .fetch_subtitle(stream_id, url, headers_json, isolate_headers, max_bytes)
    }

    fn finalize_captured_cover(&self, tmp_path: &str, key: &str) -> Result<(), String> {
        let mut env = self
            .vm
            .attach_current_thread_as_daemon()
            .map_err(|e| format!("attach_current_thread: {e}"))?;
        let raw_json = env
            .with_local_frame(8, |env| -> nsh::jni::errors::Result<Option<String>> {
                let cls_ref = jvm::class(env, "com.ntv.player.CoverExtractor")?;
                let cls: &JClass<'_> = cls_ref.as_obj().into();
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
                            Ok(jvm::read_string(env, &obj.into()))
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
}

fn take_proxy_error(vm: &JavaVM, session_id: &str) -> Option<String> {
    if session_id.is_empty() {
        return None;
    }
    let mut env = vm.attach_current_thread_as_daemon().ok()?;
    env.with_local_frame(8, |env| -> nsh::jni::errors::Result<Option<String>> {
        let cls_ref = jvm::class(env, "com.ntv.player.LocalMediaProxy")?;
        let cls: &JClass<'_> = cls_ref.as_obj().into();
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
        Ok(jvm::read_string(env, &obj.into()))
    })
    .ok()
    .flatten()
}

/// Opaque native handle owned by `NtvPlayerView`: pairs [`AndroidPlayerHost`] with [`MpvEngine`].
pub(super) struct AndroidEngine {
    host: Arc<AndroidPlayerHost>,
    engine: MpvEngine,
}

impl AndroidEngine {
    pub(super) fn create(
        env: &mut JNIEnv<'_>,
        view_obj: &JObject<'_>,
        cache_dir: &str,
        font_dir: &str,
        display_hdr: Vec<String>,
    ) -> Result<Self, String> {
        let host = AndroidPlayerHost::new(env, view_obj, font_dir)?;
        let engine = MpvEngine::create(
            Arc::clone(&host) as Arc<dyn PlayerHost>,
            Path::new(cache_dir),
            display_hdr,
        )?;
        Ok(Self { host, engine })
    }

    pub(super) fn attach_surface(&self, env: &mut JNIEnv<'_>, surface_obj: &JObject<'_>) {
        self.engine.with_raw_mpv(|api, ctx| {
            self.host.attach_surface(env, surface_obj, api, ctx);
        });
    }

    pub(super) fn resize_surface(&self, width: i32, height: i32) {
        self.engine.resize_view(width, height);
    }

    pub(super) fn detach_surface(&self) {
        self.engine.detach_video_output();
    }

    pub(super) fn engine(&self) -> &MpvEngine {
        &self.engine
    }

    pub(super) fn destroy(self) {
        self.engine.shutdown();
    }
}
