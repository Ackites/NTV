//! The Android implementation: the native component `ntv.player` and JNI entrypoints for Java glue classes.
//!
//! The view is `com.ntv.player.NtvPlayerView` (see `android/java`), backed by the Rust LGPL `libmpv` engine (`crate::mpv`).
//! Lifecycle contract: every component call runs on the Android UI thread; `destroy` has Java release
//! the player (stopping and joining the mpv event thread and zeroing its native handle) before freeing [`ComponentContext`].

use std::rc::Rc;

use nsh::{
    ComponentContext, NativeComponent,
    jni::{
        JNIEnv,
        errors::Result as JniResult,
        objects::{GlobalRef, JByteArray, JByteBuffer, JClass, JObject, JString, JValue},
        sys::{jboolean, jbyteArray, jdouble, jint, jlong, jlongArray},
    },
};
use nsh_core::JsonValue;

use crate::jvm;

/// The component name TSX declares with `nativeComponent("ntv.player")`.
pub(crate) const NAME: &str = "ntv.player";

/// The Java glue class (compiled into `android/glue/ntv-player-glue.aar` by `android/build-glue.mjs`).
const GLUE_CLASS: &str = "com.ntv.player.NtvPlayerView";

/// Registers `ntv.player`.
pub(crate) fn register(components: &nsh::Components) {
    components.register(
        NAME,
        Rc::new(|context: ComponentContext| -> Box<dyn NativeComponent> {
            Box::new(Player::create(context))
        }),
    );
}

/// The event outlet handed to Java: a [`ComponentContext`] on the heap, passed as `handle` in pointer form.
struct EventSink(*mut ComponentContext);

impl EventSink {
    fn new(context: ComponentContext) -> Self {
        Self(Box::into_raw(Box::new(context)))
    }

    fn handle(&self) -> jlong {
        self.0 as jlong
    }
}

impl Drop for EventSink {
    fn drop(&mut self) {
        // SAFETY: the pointer comes from `Box::into_raw` in `EventSink::new` and is freed once here.
        drop(unsafe { Box::from_raw(self.0) });
    }
}

/// One player instance. A `None` sink means the glue class is unavailable and the view is only a blank placeholder.
struct Player {
    view: GlobalRef,
    sink: Option<EventSink>,
}

impl Player {
    fn create(context: ComponentContext) -> Self {
        let sink = EventSink::new(context.clone());
        match context.with_env(|env| new_glue_view(env, &context, sink.handle())) {
            Ok(view) => Self {
                view,
                sink: Some(sink),
            },
            Err(err) => {
                log::error!("ntv.player: cannot create {GLUE_CLASS}: {err}");
                drop(sink);
                context.emit(
                    "error",
                    serde_json::json!({ "message": "the player is unavailable", "code": "ERR_PLAYER_UNAVAILABLE" }),
                );
                Self {
                    view: placeholder_view(&context),
                    sink: None,
                }
            }
        }
    }

    fn is_ready(&self) -> bool {
        self.sink.is_some()
    }
}

impl NativeComponent for Player {
    fn view(&self) -> &GlobalRef {
        &self.view
    }

    fn set_prop(&mut self, env: &mut JNIEnv<'_>, name: &str, value: Option<&JsonValue>) {
        if !self.is_ready() {
            return;
        }
        let view = self.view.as_obj();
        match name {
            "media" | "subtitleStyle" | "trackPrefs" | "session" | "cast" => {
                let method = match name {
                    "media" => "setMedia",
                    "subtitleStyle" => "setSubtitleStyle",
                    "trackPrefs" => "setTrackPrefs",
                    "session" => "setSession",
                    _ => "setCast",
                };
                let json = value
                    .filter(|v| v.is_object())
                    .map_or_else(String::new, JsonValue::to_string);
                call_with_string(env, view, method, &json);
            }
            "rate" | "subtitleInset" | "subtitleDelay" | "audioDelay" => {
                let (method, default, positive_only) = match name {
                    "rate" => ("setRate", 1.0, true),
                    "subtitleInset" => ("setSubtitleInset", 0.0, true),
                    "subtitleDelay" => ("setSubtitleDelay", 0.0, false),
                    _ => ("setAudioDelay", 0.0, false),
                };
                let num = value
                    .and_then(JsonValue::as_f64)
                    .filter(|v| v.is_finite() && (!positive_only || *v > 0.0))
                    .unwrap_or(default);
                call_void(env, view, method, "(D)V", &[JValue::Double(num)]);
            }
            // Quality preference: "auto", "highest", or a positive height; Java falls back to auto.
            "quality" => {
                let height = value
                    .and_then(JsonValue::as_f64)
                    .filter(|h| h.is_finite() && *h > 0.0)
                    .map(|h| (h.round() as i64).to_string());
                let quality = value
                    .and_then(JsonValue::as_str)
                    .map(str::to_owned)
                    .or(height)
                    .unwrap_or_else(|| "auto".to_owned());
                call_with_string(env, view, "setQuality", &quality);
            }
            "resizeMode" => {
                let mode = value.and_then(JsonValue::as_str).unwrap_or("fit");
                call_with_string(env, view, "setResizeMode", mode);
            }
            "decoderMode" => {
                let mode = value.and_then(JsonValue::as_str).unwrap_or("auto");
                call_with_string(env, view, "setDecoderMode", mode);
            }
            "paused" | "audioNightMode" => {
                let method = if name == "paused" {
                    "setPaused"
                } else {
                    "setAudioNightMode"
                };
                let flag = value.and_then(JsonValue::as_bool).unwrap_or(false);
                call_void(env, view, method, "(Z)V", &[JValue::Bool(u8::from(flag))]);
            }
            _ => {}
        }
    }

    fn command(&mut self, env: &mut JNIEnv<'_>, name: &str, args: &JsonValue) {
        if !self.is_ready() {
            return;
        }
        let view = self.view.as_obj();
        match name {
            "seek" => {
                let seconds = args
                    .as_f64()
                    .or_else(|| args.get(0).and_then(JsonValue::as_f64))
                    .or_else(|| args.get("seconds").and_then(JsonValue::as_f64))
                    .filter(|s| s.is_finite());
                if let Some(seconds) = seconds {
                    call_void(env, view, "seekTo", "(D)V", &[JValue::Double(seconds)]);
                }
            }
            "selectTrack" => {
                let json = args.get(0).unwrap_or(args).to_string();
                call_with_string(env, view, "selectTrack", &json);
            }
            "addSubtitles" => {
                let payload = unwrap_subtitle_list_arg(args);
                call_with_string(env, view, "addSubtitles", &payload.to_string());
            }
            "captureCover" => {
                let payload = args.get(0).unwrap_or(args);
                let key = payload
                    .get("key")
                    .and_then(JsonValue::as_str)
                    .or_else(|| payload.as_str())
                    .unwrap_or("");
                call_with_string(env, view, "captureCover", key);
            }
            "brightness" | "volume" => {
                let level = args
                    .as_f64()
                    .or_else(|| args.get(0).and_then(JsonValue::as_f64))
                    .filter(|v| v.is_finite());
                if let Some(level) = level {
                    let method = if name == "brightness" {
                        "setBrightness"
                    } else {
                        "setVolume"
                    };
                    call_void(env, view, method, "(D)V", &[JValue::Double(level)]);
                }
            }
            _ => {}
        }
    }

    fn destroy(&mut self, env: &mut JNIEnv<'_>) {
        if self.is_ready() {
            call_void(env, self.view.as_obj(), "release", "()V", &[]);
        }
        // Java has zeroed the handle and no longer calls back, so freeing the event outlet now is safe.
        self.sink = None;
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        // When dropped without destroy, Java may still hold the handle; leak this small block rather than dangling.
        if let Some(sink) = self.sink.take() {
            std::mem::forget(sink);
        }
    }
}

/// Loads `NtvPlayerView` through the shared app ClassLoader cache and instantiates it.
fn new_glue_view(
    env: &mut JNIEnv<'_>,
    context: &ComponentContext,
    handle: jlong,
) -> JniResult<GlobalRef> {
    let android = context.android_context().as_obj();
    let cls_ref = jvm::class(env, GLUE_CLASS)?;
    let class: &JClass<'_> = cls_ref.as_obj().into();
    let view = env.new_object(
        class,
        "(Landroid/content/Context;J)V",
        &[JValue::Object(android), JValue::Long(handle)],
    )?;
    env.new_global_ref(view)
}

/// The placeholder view used when the glue class is unavailable.
fn placeholder_view(context: &ComponentContext) -> GlobalRef {
    context
        .with_env(|env| {
            let view = env.new_object(
                "android/view/View",
                "(Landroid/content/Context;)V",
                &[JValue::Object(context.android_context().as_obj())],
            )?;
            env.new_global_ref(view)
        })
        .unwrap_or_else(|_| context.android_context().clone())
}

/// Calls a void method on `NtvPlayerView`; clears any pending Java exception on failure.
fn call_void(
    env: &mut JNIEnv<'_>,
    obj: &JObject<'_>,
    method: &str,
    sig: &str,
    args: &[JValue<'_, '_>],
) {
    if let Err(err) = env.call_method(obj, method, sig, args) {
        log::warn!("ntv.player: calling {method} failed: {err}");
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
    }
}

fn unwrap_subtitle_list_arg(args: &JsonValue) -> &JsonValue {
    if let Some(arr) = args.as_array() {
        if arr.len() == 1 && arr[0].is_array() {
            return &arr[0];
        }
        return args;
    }
    args.get("subtitles").unwrap_or(args)
}

fn call_with_string(env: &mut JNIEnv<'_>, obj: &JObject<'_>, method: &str, value: &str) {
    match env.new_string(value) {
        Ok(text) => call_void(
            env,
            obj,
            method,
            "(Ljava/lang/String;)V",
            &[JValue::Object(&text)],
        ),
        Err(err) => log::warn!("ntv.player: cannot create a Java string: {err}"),
    }
}

/// `AdFilter.nativeStrip`: removes the ad segments from raw UTF-8 playlist bytes; returns null when nothing is removed.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_AdFilter_nativeStrip<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    uri: JString<'local>,
    input: JByteArray<'local>,
) -> jbyteArray {
    let Some(uri) = jvm::read_string(&mut env, &uri) else {
        return std::ptr::null_mut();
    };
    let Ok(raw) = env.convert_byte_array(&input) else {
        return std::ptr::null_mut();
    };
    let text = String::from_utf8_lossy(&raw);
    let Some(stripped) = crate::ads::strip(&uri, &text) else {
        return std::ptr::null_mut();
    };
    log::info!(
        "ntv.player: stripped {} ad breaks ({} segments, {:.1} s): {uri}",
        stripped.groups,
        stripped.segments,
        stripped.seconds
    );
    env.byte_array_from_slice(stripped.playlist.as_bytes())
        .map(JByteArray::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

/// `CastProxy.nativeRewrite`: rewrites raw UTF-8 HLS playlist bytes for the TV (`crate::cast::rewrite`).
/// Returns a packed `byte[]`: `[u32 BE playlist_len][playlist UTF-8][route + ' ' + target1 UTF-8]\0[...]`.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_CastProxy_nativeRewrite<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    url: JString<'local>,
    input: JByteArray<'local>,
    base: JString<'local>,
    relay: jboolean,
) -> jbyteArray {
    let (Some(url), Some(base)) = (
        jvm::read_string(&mut env, &url),
        jvm::read_string(&mut env, &base),
    ) else {
        return std::ptr::null_mut();
    };
    let Ok(raw) = env.convert_byte_array(&input) else {
        return std::ptr::null_mut();
    };
    let text = String::from_utf8_lossy(&raw);
    let out = crate::cast::rewrite::rewrite(&url, &text, &base, relay != 0);

    let targets_bytes: usize = out.targets.iter().map(|(_, t)| t.len() + 3).sum();
    let Ok(playlist_len) = u32::try_from(out.playlist.len()) else {
        return std::ptr::null_mut();
    };
    let mut packed = Vec::with_capacity(4 + out.playlist.len() + targets_bytes);
    packed.extend_from_slice(&playlist_len.to_be_bytes());
    packed.extend_from_slice(out.playlist.as_bytes());
    for (route, target) in &out.targets {
        packed.extend_from_slice(route.path().as_bytes());
        packed.push(b' ');
        packed.extend_from_slice(target.as_bytes());
        packed.push(0);
    }
    env.byte_array_from_slice(&packed)
        .map(JByteArray::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

/// `CastProxy.nativePrepareSubtitle`: decompresses, normalizes to UTF-8, and converts any supported text
/// external subtitle format (SRT/ASS/SSA/VTT/LRC/SMI/TTML) into clean UTF-8 `.srt` bytes; returns null on failure or bitmap input.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_CastProxy_nativePrepareSubtitle<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    format: JString<'local>,
    url: JString<'local>,
    content_type: JString<'local>,
    input: JByteArray<'local>,
) -> jbyteArray {
    let format_name = jvm::read_string(&mut env, &format).unwrap_or_default();
    let url = jvm::read_string(&mut env, &url).unwrap_or_default();
    let content_type = jvm::read_string(&mut env, &content_type);
    let Ok(raw) = env.convert_byte_array(&input) else {
        return std::ptr::null_mut();
    };
    let requested = crate::cast::subtitle::parse_format_name(&format_name);
    match crate::cast::subtitle::to_srt(requested, &url, content_type.as_deref(), &raw) {
        Ok(srt) => env
            .byte_array_from_slice(&srt)
            .map(JByteArray::into_raw)
            .unwrap_or(std::ptr::null_mut()),
        Err(err) => {
            log::warn!("ntv.cast: subtitle conversion failed for {url}: {err}");
            std::ptr::null_mut()
        }
    }
}

/// Exception thrown on SMB failures (read by Java's `Smb.reasonOf` along the cause chain).
const SMB_EXCEPTION: &str = "com/ntv/player/Smb$SmbException";

/// `Smb.nativeOpen`: opens a file in an SMB share and returns `long[]{handle, length}`.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_Smb_nativeOpen<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    url: JString<'local>,
    authorization: JString<'local>,
) -> jlongArray {
    let Some(url) = jvm::read_string(&mut env, &url) else {
        return std::ptr::null_mut();
    };
    let authorization = jvm::read_string(&mut env, &authorization);
    match crate::smb::open(&url, authorization.as_deref()) {
        Ok((handle, length)) => {
            let pair = || -> JniResult<jlongArray> {
                let array = env.new_long_array(2)?;
                env.set_long_array_region(&array, 0, &[handle, length as jlong])?;
                Ok(array.into_raw())
            };
            pair().unwrap_or_else(|_| {
                crate::smb::close(handle);
                std::ptr::null_mut()
            })
        }
        Err(e) => {
            let _ = env.throw_new(SMB_EXCEPTION, e.to_string());
            std::ptr::null_mut()
        }
    }
}

/// `Smb.nativeReadDirect`: zero-copy read into a Java `DirectByteBuffer`, returning bytes read or -1 at EOF.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_Smb_nativeReadDirect<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
    position: jlong,
    buffer: JByteBuffer<'local>,
    length: jint,
) -> jint {
    if position < 0 || length <= 0 {
        return 0;
    }
    let (Ok(ptr), Ok(cap)) = (
        env.get_direct_buffer_address(&buffer),
        env.get_direct_buffer_capacity(&buffer),
    ) else {
        let _ = env.throw_new(SMB_EXCEPTION, "SMB buffer must be a direct ByteBuffer");
        return -1;
    };
    let want = (length as usize).min(cap);
    if want == 0 {
        return 0;
    }
    // SAFETY: `buffer` is a live JNI direct buffer owned exclusively by the calling `SmbDataSource` thread.
    let slice = unsafe { std::slice::from_raw_parts_mut(ptr, want) };
    match crate::smb::read(handle, position as u64, slice) {
        Ok(0) => -1,
        Ok(n) => n as jint,
        Err(e) => {
            let _ = env.throw_new(SMB_EXCEPTION, e.to_string());
            -1
        }
    }
}

/// `Smb.nativeClose`: closes the handle (an already closed one is ignored).
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_Smb_nativeClose<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
) {
    crate::smb::close(handle);
}

/// `NtvPlayerView.nativeProgress`: typed fast path for periodic playback progress events.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeProgress<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
    current_time: jdouble,
    duration: jdouble,
) {
    if handle == 0 {
        return;
    }
    // SAFETY: `handle` comes from `EventSink::handle`; Java zeroes it before releasing in `release()` on the UI thread.
    let context = unsafe { &*(handle as *const ComponentContext) };
    context.emit(
        "progress",
        serde_json::json!({ "currentTime": current_time, "duration": duration }),
    );
}

/// `NtvPlayerView.nativeEvent`: a player event Java sends on the UI thread.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeEvent<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
    name: JString<'local>,
    data: JString<'local>,
) {
    if handle == 0 {
        return;
    }
    // SAFETY: `handle` comes from `EventSink::handle`; Java zeroes it before releasing on the UI thread.
    let context = unsafe { &*(handle as *const ComponentContext) };
    let Some(name) = jvm::read_string(&mut env, &name) else {
        return;
    };
    let data = jvm::read_string(&mut env, &data)
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(JsonValue::Null);
    context.emit(&name, data);
}

// ---------------------------------------------------------------- libmpv JNI entrypoints (called by NtvPlayerView)

/// Helper to borrow a live [`crate::mpv::engine::MpvEngine`] from a Java `long` handle.
unsafe fn engine_ref<'a>(handle: jlong) -> Option<&'a crate::mpv::engine::MpvEngine> {
    if handle == 0 {
        None
    } else {
        Some(unsafe { &*(handle as *const crate::mpv::engine::MpvEngine) })
    }
}

/// `NtvPlayerView.nativeMpvCreate`: initializes a new `MpvEngine` and returns its opaque handle (0 on failure).
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvCreate<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    view: JObject<'local>,
    cache_dir: JString<'local>,
    font_dir: JString<'local>,
    display_hdr_json: JString<'local>,
) -> jlong {
    let cache = jvm::read_string(&mut env, &cache_dir).unwrap_or_default();
    let fonts = jvm::read_string(&mut env, &font_dir).unwrap_or_default();
    let display_hdr: Vec<String> = jvm::read_string(&mut env, &display_hdr_json)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    match crate::mpv::engine::MpvEngine::create(&mut env, &view, &cache, &fonts, display_hdr) {
        Ok(engine) => Box::into_raw(Box::new(engine)) as jlong,
        Err(err) => {
            log::error!("ntv.player: failed to initialize libmpv engine: {err}");
            0
        }
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvAttachSurface<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    surface: JObject<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.attach_surface(&mut env, &surface);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvResizeSurface<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    width: jint,
    height: jint,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.resize_surface(width, height);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvDetachSurface<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.detach_surface();
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvLoad<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    playback_url: JString<'local>,
    stream_id: jlong,
    proxy_session: JString<'local>,
    subtitles_json: JString<'local>,
    headers_json: JString<'local>,
    live: jboolean,
) {
    let Some(engine) = (unsafe { engine_ref(mpv_handle) }) else {
        return;
    };
    let Some(url) = jvm::read_string(&mut env, &playback_url) else {
        return;
    };
    let proxy = jvm::read_string(&mut env, &proxy_session).unwrap_or_default();
    let subs = jvm::read_string(&mut env, &subtitles_json).unwrap_or_default();
    let headers = jvm::read_string(&mut env, &headers_json).unwrap_or_default();
    engine.load_media(&url, stream_id, &proxy, &subs, &headers, live != 0);
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvAddSubtitles<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    subtitles_json: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(subs) = jvm::read_string(&mut env, &subtitles_json)
    {
        engine.append_external_subtitles(&subs);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvStop<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.stop();
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetPaused<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    paused: jboolean,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_paused(paused != 0);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetTransientPaused<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    paused: jboolean,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_transient_paused(paused != 0);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetDucked<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    ducked: jboolean,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_ducked(ducked != 0);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetRate<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    rate: jdouble,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_rate(rate);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetResizeMode<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    mode: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(mode) = jvm::read_string(&mut env, &mode)
    {
        engine.set_resize_mode(&mode);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetDecoderMode<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    mode: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(mode) = jvm::read_string(&mut env, &mode)
    {
        engine.set_decoder_mode(&mode);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetSubtitleInsetPx<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    inset_px: jdouble,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_subtitle_inset_px(inset_px);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetSubtitleDelay<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    seconds: jdouble,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_subtitle_delay(seconds);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetAudioDelay<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    seconds: jdouble,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_audio_delay(seconds);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetQuality<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    quality: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(quality) = jvm::read_string(&mut env, &quality)
    {
        engine.set_quality(&quality);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetSubtitleStyle<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    json: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(json) = jvm::read_string(&mut env, &json)
    {
        engine.set_subtitle_style(&json);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetTrackPrefs<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    json: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(json) = jvm::read_string(&mut env, &json)
    {
        engine.set_track_prefs(&json);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetAudioNightMode<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    enabled: jboolean,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.set_audio_night_mode(enabled != 0);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSeek<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    seconds: jdouble,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) } {
        engine.seek(seconds);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSelectTrack<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    kind: JString<'local>,
    id: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let (Some(kind), Some(id)) = (
            jvm::read_string(&mut env, &kind),
            jvm::read_string(&mut env, &id),
        )
    {
        engine.select_track(&kind, &id);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvCaptureCover<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    key: JString<'local>,
    tmp_path: JString<'local>,
) {
    if let Some(engine) = unsafe { engine_ref(mpv_handle) }
        && let (Some(key), Some(tmp_path)) = (
            jvm::read_string(&mut env, &key),
            jvm::read_string(&mut env, &tmp_path),
        )
    {
        engine.capture_cover(&key, &tmp_path);
    }
}

#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvDestroy<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
) {
    if mpv_handle == 0 {
        return;
    }
    // SAFETY: `mpv_handle` came from `Box::into_raw` in `nativeMpvCreate` and is zeroed on Java side before calling destroy.
    let engine = unsafe { Box::from_raw(mpv_handle as *mut crate::mpv::engine::MpvEngine) };
    engine.destroy();
}
