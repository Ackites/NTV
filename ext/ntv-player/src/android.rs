//! The Android implementation: the native component `ntv.player`.
//!
//! The view is the Java glue class `com.ntv.player.NtvPlayerView` (see `android/java`), which wraps Media3's
//! ExoPlayer. Rust creates the view, turns props and commands into JNI calls (with cached method IDs) and hands the events Java sends to NSH.
//!
//! Lifecycle contract: every call happens on the Android UI thread; `destroy` first has Java release the player
//! (zeroing the handle it holds at the same time) and then frees the [`ComponentContext`] the handle points at.

use std::{collections::HashMap, rc::Rc, sync::Mutex};

use nsh::{
    ComponentContext, NativeComponent,
    jni::{
        JNIEnv,
        errors::Result as JniResult,
        objects::{
            GlobalRef, JByteArray, JByteBuffer, JClass, JMethodID, JObject, JString, JValue,
        },
        signature::{Primitive, ReturnType},
        sys::{jboolean, jbyteArray, jdouble, jint, jlong, jlongArray, jvalue},
    },
};
use nsh_core::JsonValue;

/// The component name TSX declares with `nativeComponent("ntv.player")`.
pub(crate) const NAME: &str = "ntv.player";

/// The Java glue class (compiled into `android/glue/ntv-player-glue.aar` by `android/build-glue.mjs`).
const GLUE_CLASS: &str = "com.ntv.player.NtvPlayerView";

/// Cached `NtvPlayerView` class reference (retains the class so cached `JMethodID`s remain valid for process lifetime).
static VIEW_CLASS: Mutex<Option<GlobalRef>> = Mutex::new(None);
/// Cached instance method IDs on `NtvPlayerView`, eliminating per-call signature parsing and `GetMethodID` lookups.
static VIEW_METHODS: Mutex<Option<HashMap<(&'static str, &'static str), JMethodID>>> =
    Mutex::new(None);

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
        // SAFETY: the pointer comes from the Box of `EventSink::new` and is freed exactly once, here.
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
                // The Java object was not created, so nobody holds the handle and it can be freed at once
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
            // This episode (PlayMedia: URL, headers, transfer settings): the object becomes JSON text and null an empty string (parsed by Java's Media)
            "media" => {
                let json = value
                    .filter(|v| v.is_object())
                    .map_or_else(String::new, JsonValue::to_string);
                call_with_string(env, view, "setMedia", &json);
            }
            "rate" => {
                let rate = value
                    .and_then(JsonValue::as_f64)
                    .filter(|r| r.is_finite() && *r > 0.0);
                call_void(
                    env,
                    view,
                    "setRate",
                    "(D)V",
                    &[JValue::Double(rate.unwrap_or(1.0)).as_jni()],
                );
            }
            // The height (dp) subtitles must keep clear of the component's bottom edge; 0 (no avoidance) when absent or invalid
            "subtitleInset" => {
                let inset = value
                    .and_then(JsonValue::as_f64)
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .unwrap_or(0.0);
                call_void(
                    env,
                    view,
                    "setSubtitleInset",
                    "(D)V",
                    &[JValue::Double(inset).as_jni()],
                );
            }
            // The subtitle and audio delay (seconds, positive meaning later); 0 when absent or invalid, with Java clamping the range
            "subtitleDelay" | "audioDelay" => {
                let seconds = value
                    .and_then(JsonValue::as_f64)
                    .filter(|s| s.is_finite())
                    .unwrap_or(0.0);
                let method = if name == "subtitleDelay" {
                    "setSubtitleDelay"
                } else {
                    "setAudioDelay"
                };
                call_void(
                    env,
                    view,
                    method,
                    "(D)V",
                    &[JValue::Double(seconds).as_jni()],
                );
            }
            // The quality preference: "auto", "highest" or a height (a number); Java parses the string and falls back to auto when absent or unrecognized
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
            // The subtitle style { scale, box }: the object becomes JSON text and an empty string when absent (Java uses the default style)
            "subtitleStyle" => {
                let json = value
                    .filter(|v| v.is_object())
                    .map_or_else(String::new, JsonValue::to_string);
                call_with_string(env, view, "setSubtitleStyle", &json);
            }
            "resizeMode" => {
                let mode = value.and_then(JsonValue::as_str).unwrap_or("fit");
                call_with_string(env, view, "setResizeMode", mode);
            }
            // The now-playing information and the casting state: the object becomes JSON text and null an empty string (parsed by Java's PlaybackSession)
            "session" | "cast" => {
                let json = value
                    .filter(|v| v.is_object())
                    .map_or_else(String::new, JsonValue::to_string);
                let method = if name == "session" {
                    "setSession"
                } else {
                    "setCast"
                };
                call_with_string(env, view, method, &json);
            }
            "paused" => {
                let paused = value.and_then(JsonValue::as_bool).unwrap_or(false);
                call_void(
                    env,
                    view,
                    "setPaused",
                    "(Z)V",
                    &[JValue::Bool(u8::from(paused)).as_jni()],
                );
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
                if let Some(seconds) = seconds_of(args) {
                    call_void(
                        env,
                        view,
                        "seekTo",
                        "(D)V",
                        &[JValue::Double(seconds).as_jni()],
                    );
                }
            }
            // { type: "audio" | "text", id }: parsed by Java
            "selectTrack" => {
                let json = args.get(0).unwrap_or(args).to_string();
                call_with_string(env, view, "selectTrack", &json);
            }
            "brightness" | "volume" => {
                if let Some(level) = level_of(args) {
                    let method = if name == "brightness" {
                        "setBrightness"
                    } else {
                        "setVolume"
                    };
                    call_void(env, view, method, "(D)V", &[JValue::Double(level).as_jni()]);
                }
            }
            _ => {}
        }
    }

    fn destroy(&mut self, env: &mut JNIEnv<'_>) {
        if self.is_ready() {
            call_void(env, self.view.as_obj(), "release", "()V", &[]);
        }
        // Java has zeroed the handle and no longer calls back, so freeing the event outlet now is safe
        self.sink = None;
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        // On the normal path destroy has freed the sink. When it is dropped without destroy Java may still hold the handle,
        // so leaking this small block beats leaving a dangling pointer.
        if let Some(sink) = self.sink.take() {
            std::mem::forget(sink);
        }
    }
}

/// The argument of the `seek` command: a number, `[seconds]` or `{ seconds }`.
fn seconds_of(args: &JsonValue) -> Option<f64> {
    args.as_f64()
        .or_else(|| args.get(0).and_then(JsonValue::as_f64))
        .or_else(|| args.get("seconds").and_then(JsonValue::as_f64))
        .filter(|s| s.is_finite())
}

/// The argument of the `brightness` / `volume` commands: a number or `[number]` (a negative brightness means following the system again).
fn level_of(args: &JsonValue) -> Option<f64> {
    args.as_f64()
        .or_else(|| args.get(0).and_then(JsonValue::as_f64))
        .filter(|v| v.is_finite())
}

/// Loads (and caches) `NtvPlayerView` with the app's ClassLoader and creates the view.
fn new_glue_view(
    env: &mut JNIEnv<'_>,
    context: &ComponentContext,
    handle: jlong,
) -> JniResult<GlobalRef> {
    let android = context.android_context().as_obj();
    let cls_ref = glue_class(env, android)?;
    let class: &JClass<'_> = cls_ref.as_obj().into();
    let view = env.new_object(
        class,
        "(Landroid/content/Context;J)V",
        &[JValue::Object(android), JValue::Long(handle)],
    )?;
    env.new_global_ref(view)
}

fn glue_class(env: &mut JNIEnv<'_>, android: &JObject<'_>) -> JniResult<GlobalRef> {
    if let Some(cached) = VIEW_CLASS.lock().ok().and_then(|c| c.clone()) {
        return Ok(cached);
    }
    let loader = env
        .call_method(android, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let class_name = env.new_string(GLUE_CLASS)?;
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::from(&class_name)],
        )?
        .l()?;
    let global = env.new_global_ref(class)?;
    if let Ok(mut cache) = VIEW_CLASS.lock() {
        *cache = Some(global.clone());
    }
    Ok(global)
}

fn view_method_id(
    env: &mut JNIEnv<'_>,
    method: &'static str,
    sig: &'static str,
) -> JniResult<JMethodID> {
    let key = (method, sig);
    if let Some(id) = VIEW_METHODS
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref()?.get(&key).copied())
    {
        return Ok(id);
    }
    let cls_ref = VIEW_CLASS
        .lock()
        .ok()
        .and_then(|c| c.clone())
        .ok_or(nsh::jni::errors::Error::NullPtr("VIEW_CLASS"))?;
    let class: &JClass<'_> = cls_ref.as_obj().into();
    let id = env.get_method_id(class, method, sig)?;
    if let Ok(mut cache) = VIEW_METHODS.lock() {
        cache.get_or_insert_with(HashMap::new).insert(key, id);
    }
    Ok(id)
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

/// Calls a void method on `NtvPlayerView` using a cached `JMethodID`; on failure clears any pending Java exception.
fn call_void(
    env: &mut JNIEnv<'_>,
    obj: &JObject<'_>,
    method: &'static str,
    sig: &'static str,
    args: &[jvalue],
) {
    let res = view_method_id(env, method, sig).and_then(|id| {
        // SAFETY: `id` was looked up on `VIEW_CLASS` (pinned for process lifetime) and matches `sig` / `args`.
        unsafe { env.call_method_unchecked(obj, id, ReturnType::Primitive(Primitive::Void), args) }
    });
    if let Err(err) = res {
        log::warn!("ntv.player: calling {method} failed: {err}");
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
    }
}

fn call_with_string(env: &mut JNIEnv<'_>, obj: &JObject<'_>, method: &'static str, value: &str) {
    match env.new_string(value) {
        Ok(text) => call_void(
            env,
            obj,
            method,
            "(Ljava/lang/String;)V",
            &[JValue::Object(&text).as_jni()],
        ),
        Err(err) => log::warn!("ntv.player: cannot create a Java string: {err}"),
    }
}

/// `AdFilter.nativeStrip`: removes the ad segments from raw UTF-8 playlist bytes; returns null when nothing is removed.
/// Passing raw UTF-8 `byte[]` avoids four UTF-8 <-> UTF-16 transcodes and intermediate Java `String` allocations.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_AdFilter_nativeStrip<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    uri: JString<'local>,
    input: JByteArray<'local>,
) -> jbyteArray {
    let Ok(uri) = env.get_string(&uri).map(String::from) else {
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
/// Returns a single packed `byte[]`: `[u32 BE playlist_len][playlist UTF-8][route + ' ' + target1 UTF-8]\0[...]`
/// so thousands of relayed segments cross JNI in one bulk copy instead of thousands of `NewStringUTF` calls.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_CastProxy_nativeRewrite<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    url: JString<'local>,
    input: JByteArray<'local>,
    base: JString<'local>,
    relay: jboolean,
) -> jbyteArray {
    let mut read = |s: &JString<'local>| env.get_string(s).map(String::from).ok();
    let (Some(url), Some(base)) = (read(&url), read(&base)) else {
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

/// The exception thrown on an SMB failure: the message is a reason for the user in the app's language (Java's `Smb.reasonOf` finds it along the cause chain).
const SMB_EXCEPTION: &str = "com/ntv/player/Smb$SmbException";

/// `Smb.nativeOpen`: opens a file in an SMB share (`authorization` being the episode's `Authorization` header, possibly null).
/// It returns `long[]{handle, length}`; an open failure throws an `IOException` (with a reason for the user). It blocks (signing in, opening) and is called on the loading thread.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_Smb_nativeOpen<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    url: JString<'local>,
    authorization: JString<'local>,
) -> jlongArray {
    let Ok(url) = env.get_string(&url).map(String::from) else {
        return std::ptr::null_mut();
    };
    let authorization = if authorization.is_null() {
        None
    } else {
        env.get_string(&authorization).map(String::from).ok()
    };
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

/// `Smb.nativeReadDirect`: zero-copy read of up to `length` bytes from `position` straight into a Java `DirectByteBuffer`,
/// returning bytes read or -1 at EOF. Eliminates intermediate Rust `Vec<u8>` allocation, zero-fill and JNI array copying.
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
    // SAFETY: `buffer` is a live JNI direct buffer owned exclusively by the calling `SmbDataSource` thread for the duration of this call.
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

/// `NtvPlayerView.nativeProgress`: typed fast path for periodic playback progress events without Java `JSONObject` or Rust JSON parsing.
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
    // SAFETY: the handle comes from `EventSink::handle`; Java zeroes it before releasing in `release()`
    // and both events and `destroy` are on the UI thread, so the pointer here is certainly still valid.
    let context = unsafe { &*(handle as *const ComponentContext) };
    let Ok(name) = env.get_string(&name).map(String::from) else {
        return;
    };
    let data = env
        .get_string(&data)
        .ok()
        .map(String::from)
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(JsonValue::Null);
    context.emit(&name, data);
}
