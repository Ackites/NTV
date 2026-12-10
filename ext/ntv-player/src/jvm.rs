//! Calls the static methods of this crate's Java glue classes from Rust modules (downloads, casting, updates, texts)
//! and caches classes loaded through the app's ClassLoader.
//!
//! Module functions run on NSH's engine thread where `FindClass` only sees system classes and cannot find the app's own;
//! the main thread's context ClassLoader is the app's ClassLoader and is reachable from any thread through `Looper.getMainLooper().getThread()`.
//!
//! The glue methods only take strings and booleans and return `void` or `String` (complex data as JSON text), so only those are supported here.

use std::{collections::HashMap, sync::Mutex};

use nsh::jni::{
    JNIEnv,
    errors::Result as JniResult,
    objects::{GlobalRef, JClass, JObject, JString, JValue},
};

/// Cached glue classes (`com.ntv.player.Downloads`, `NtvPlayerView`, etc.).
static CLASSES: Mutex<Option<HashMap<&'static str, GlobalRef>>> = Mutex::new(None);

/// One argument of a glue method.
pub(crate) enum Arg<'a> {
    Str(&'a str),
    Bool(bool),
    Int(i32),
}

/// Calls the static method `method` of `class_name` (dotted full name). Returns `Some(String)` for `String` return
/// types (null -> `None`) and `None` for `void`. Java exceptions are returned as their `toString()`.
pub(crate) fn call_static(
    class_name: &'static str,
    method: &'static str,
    sig: &'static str,
    args: &[Arg<'_>],
) -> Result<Option<String>, String> {
    nsh::with_env(|env| {
        let cls = class(env, class_name)?;
        let jclass: &JClass<'_> = cls.as_obj().into();
        let strings: Vec<Option<JString<'_>>> = args
            .iter()
            .map(|arg| match arg {
                Arg::Str(s) => env.new_string(s).map(Some),
                Arg::Bool(_) | Arg::Int(_) => Ok(None),
            })
            .collect::<JniResult<_>>()?;
        let jargs: Vec<JValue<'_, '_>> = args
            .iter()
            .zip(&strings)
            .map(|(arg, jstr)| match arg {
                Arg::Str(_) => JValue::Object(jstr.as_ref().expect("allocated above")),
                Arg::Bool(b) => JValue::Bool(u8::from(*b)),
                Arg::Int(v) => JValue::Int(*v),
            })
            .collect();

        let returns_string = sig.ends_with(")Ljava/lang/String;");
        let result = match env.call_static_method(jclass, method, sig, &jargs) {
            Ok(value) if returns_string => Ok(string_of(env, value.l()?)),
            Ok(_) => Ok(None),
            Err(err) => Err(exception_message(env).unwrap_or_else(|| err.to_string())),
        };
        Ok(result)
    })
    .map_err(|e| e.to_string())?
}

/// Loads `name` (dotted full name) with the app's ClassLoader and caches it globally.
pub(crate) fn class(env: &mut JNIEnv<'_>, name: &'static str) -> JniResult<GlobalRef> {
    if let Some(cached) = CLASSES
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref()?.get(name).cloned())
    {
        return Ok(cached);
    }
    let looper = env
        .call_static_method(
            "android/os/Looper",
            "getMainLooper",
            "()Landroid/os/Looper;",
            &[],
        )?
        .l()?;
    let thread = env
        .call_method(&looper, "getThread", "()Ljava/lang/Thread;", &[])?
        .l()?;
    let loader = env
        .call_method(
            &thread,
            "getContextClassLoader",
            "()Ljava/lang/ClassLoader;",
            &[],
        )?
        .l()?;
    let jname = env.new_string(name)?;
    let loaded = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::from(&jname)],
        )?
        .l()?;
    let global = env.new_global_ref(loaded)?;
    if let Ok(mut cache) = CLASSES.lock() {
        cache
            .get_or_insert_with(HashMap::new)
            .insert(name, global.clone());
    }
    Ok(global)
}

/// Reads a nullable `JString` into a Rust `String`.
pub(crate) fn read_string(env: &mut JNIEnv<'_>, text: &JString<'_>) -> Option<String> {
    if text.is_null() {
        return None;
    }
    env.get_string(text).ok().map(String::from)
}

/// The message of a pending Java exception (cleared once read).
fn exception_message(env: &mut JNIEnv<'_>) -> Option<String> {
    if !env.exception_check().ok()? {
        return None;
    }
    let throwable = env.exception_occurred().ok()?;
    env.exception_clear().ok()?;
    let message = env
        .call_method(&throwable, "toString", "()Ljava/lang/String;", &[])
        .ok()?
        .l()
        .ok()?;
    string_of(env, message)
}

fn string_of(env: &mut JNIEnv<'_>, object: JObject<'_>) -> Option<String> {
    read_string(env, &JString::from(object))
}
