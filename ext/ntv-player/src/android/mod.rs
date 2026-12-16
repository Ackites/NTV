//! The Android implementation: native component `ntv.player`, `AndroidPlayerHost` adapter, and JNI bridges.
//!
//! The view is `com.ntv.player.NtvPlayerView` (see `android/java`), backed by the platform-neutral
//! Rust LGPL `libmpv` engine (`crate::mpv::engine`) via [`host::AndroidPlayerHost`].
//! Lifecycle contract: every component call runs on the Android UI thread; `destroy` has Java release
//! the player (stopping and joining the mpv event thread and zeroing its native handle) before freeing [`ComponentContext`].

mod host;
mod jni_bridges;
mod jni_player;

use std::rc::Rc;

use nsh::{
    ComponentContext, NativeComponent,
    jni::{
        JNIEnv,
        errors::Result as JniResult,
        objects::{GlobalRef, JClass, JObject, JValue},
        sys::jlong,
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
            "media" | "subtitleStyle" | "trackPrefs" | "audioPassthrough" | "session" | "cast" => {
                let method = match name {
                    "media" => "setMedia",
                    "subtitleStyle" => "setSubtitleStyle",
                    "trackPrefs" => "setTrackPrefs",
                    "audioPassthrough" => "setAudioPassthrough",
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
