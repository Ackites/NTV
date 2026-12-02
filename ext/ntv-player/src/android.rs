//! The Android implementation: the native component `ntv.player`.
//!
//! The view is the Java glue class `com.ntv.player.NtvPlayerView` (see `android/java`), which wraps Media3's
//! ExoPlayer. Rust creates the view, turns props and commands into JNI calls and hands the events Java sends to NSH.
//!
//! Lifecycle contract: every call happens on the Android UI thread; `destroy` first has Java release the player
//! (zeroing the handle it holds at the same time) and then frees the [`ComponentContext`] the handle points at.

use std::rc::Rc;

use nsh::{
    ComponentContext, NativeComponent,
    jni::{
        JNIEnv,
        errors::Result as JniResult,
        objects::{GlobalRef, JByteArray, JClass, JObject, JString, JValue},
        sys::{jboolean, jint, jlong, jlongArray, jobjectArray, jstring},
    },
};
use nsh_core::JsonValue;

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
                call(
                    env,
                    view,
                    "setRate",
                    "(D)V",
                    &[JValue::Double(rate.unwrap_or(1.0))],
                );
            }
            // The height (dp) subtitles must keep clear of the component's bottom edge; 0 (no avoidance) when absent or invalid
            "subtitleInset" => {
                let inset = value
                    .and_then(JsonValue::as_f64)
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .unwrap_or(0.0);
                call(
                    env,
                    view,
                    "setSubtitleInset",
                    "(D)V",
                    &[JValue::Double(inset)],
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
                call(env, view, method, "(D)V", &[JValue::Double(seconds)]);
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
                call(
                    env,
                    view,
                    "setPaused",
                    "(Z)V",
                    &[JValue::Bool(u8::from(paused))],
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
                    call(env, view, "seekTo", "(D)V", &[JValue::Double(seconds)]);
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
                    call(env, view, method, "(D)V", &[JValue::Double(level)]);
                }
            }
            _ => {}
        }
    }

    fn destroy(&mut self, env: &mut JNIEnv<'_>) {
        if self.is_ready() {
            call(env, self.view.as_obj(), "release", "()V", &[]);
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

/// Loads the glue class with the app's ClassLoader and creates the view (the system ClassLoader cannot see the app's own classes).
fn new_glue_view(
    env: &mut JNIEnv<'_>,
    context: &ComponentContext,
    handle: jlong,
) -> JniResult<GlobalRef> {
    let android = context.android_context().as_obj();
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
    let class = JClass::from(class);
    let view = env.new_object(
        &class,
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

/// Calls a Java method; on failure the pending Java exception is cleared so later JNI calls are not affected.
fn call(env: &mut JNIEnv<'_>, obj: &JObject<'_>, method: &str, sig: &str, args: &[JValue<'_, '_>]) {
    if let Err(err) = env.call_method(obj, method, sig, args) {
        log::warn!("ntv.player: calling {method} failed: {err}");
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
    }
}

fn call_with_string(env: &mut JNIEnv<'_>, obj: &JObject<'_>, method: &str, value: &str) {
    match env.new_string(value) {
        Ok(text) => call(
            env,
            obj,
            method,
            "(Ljava/lang/String;)V",
            &[JValue::from(&text)],
        ),
        Err(err) => log::warn!("ntv.player: cannot create a Java string: {err}"),
    }
}

/// `AdFilter.nativeStrip`: removes the ad segments from an HLS on-demand playlist (the rules are in [`crate::ads`]); null when there is nothing to remove.
/// Called on ExoPlayer's loading thread: only text processing, no component state is touched.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_AdFilter_nativeStrip<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    uri: JString<'local>,
    text: JString<'local>,
) -> jstring {
    let Ok(uri) = env.get_string(&uri).map(String::from) else {
        return std::ptr::null_mut();
    };
    let Ok(text) = env.get_string(&text).map(String::from) else {
        return std::ptr::null_mut();
    };
    let Some(stripped) = crate::ads::strip(&uri, &text) else {
        return std::ptr::null_mut();
    };
    log::info!(
        "ntv.player: stripped {} ad breaks ({} segments, {:.1} s): {uri}",
        stripped.groups,
        stripped.segments,
        stripped.seconds
    );
    env.new_string(stripped.playlist)
        .map(JString::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

/// `CastProxy.nativeRewrite`: rewrites the playlist handed to the TV (the rules are in [`crate::cast::rewrite`]).
/// It returns a `String[]`: the first item is the rewritten playlist and the rest are the URLs in it that go through the proxy ("path original URL", such as `s https://...`),
/// which the proxy adds to the session's allow list; null on failure. Called on the casting proxy's worker thread: only text processing.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_CastProxy_nativeRewrite<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    url: JString<'local>,
    text: JString<'local>,
    base: JString<'local>,
    relay: jboolean,
) -> jobjectArray {
    let mut read = |s: &JString<'local>| env.get_string(s).map(String::from).ok();
    let (Some(url), Some(text), Some(base)) = (read(&url), read(&text), read(&base)) else {
        return std::ptr::null_mut();
    };
    let out = crate::cast::rewrite::rewrite(&url, &text, &base, relay != 0);
    let targets = out
        .targets
        .iter()
        .map(|(route, target)| format!("{} {target}", route.path()));
    let items: Vec<String> = std::iter::once(out.playlist).chain(targets).collect();
    string_array(&mut env, &items).unwrap_or(std::ptr::null_mut())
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

/// `Smb.nativeRead`: reads `length` bytes from `position` into `buffer[offset..]`, returning the bytes read or -1 at the end of the file.
/// A failure throws an `IOException`. It blocks and is called on the loading thread.
#[unsafe(no_mangle)]
extern "system" fn Java_com_ntv_player_Smb_nativeRead<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
    position: jlong,
    buffer: JByteArray<'local>,
    offset: jint,
    length: jint,
) -> jint {
    if position < 0 || offset < 0 || length <= 0 {
        return 0;
    }
    let mut bytes = vec![0u8; length as usize];
    match crate::smb::read(handle, position as u64, &mut bytes) {
        Ok(0) => -1,
        Ok(n) => {
            // SAFETY: u8 and i8 have the same size and alignment, so this only reinterprets the same memory as Java's byte
            let signed = unsafe { std::slice::from_raw_parts(bytes.as_ptr().cast::<i8>(), n) };
            match env.set_byte_array_region(&buffer, offset, signed) {
                Ok(()) => n as jint,
                Err(_) => -1,
            }
        }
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

/// A Java `String[]`. Items are built one by one and each local reference is released right away: a long series has over a thousand segments and must not fill the local reference table.
fn string_array(env: &mut JNIEnv<'_>, items: &[String]) -> JniResult<jobjectArray> {
    let length = i32::try_from(items.len()).unwrap_or(i32::MAX);
    let array = env.new_object_array(length, "java/lang/String", JObject::null())?;
    for (i, item) in items.iter().take(length as usize).enumerate() {
        let text = env.new_string(item)?;
        env.set_object_array_element(&array, i as i32, &text)?;
        env.delete_local_ref(text)?;
    }
    Ok(array.into_raw())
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
