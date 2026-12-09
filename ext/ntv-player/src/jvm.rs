//! Calls the static methods of this crate's Java glue classes from Rust modules (downloads, casting).
//!
//! Module functions run on NSH's engine thread where `FindClass` only sees system classes and cannot find the app's own;
//! the main thread's context ClassLoader is the app's ClassLoader and is reachable from any thread through `Looper.getMainLooper().getThread()`
//! (a public API). Loaded classes and static method IDs are cached globally, and arguments are marshalled on the stack without heap allocations.
//!
//! The glue methods only take strings and booleans and return `void` or `String` (complex data as JSON text), so only those are supported here.

use std::{collections::HashMap, sync::Mutex};

use nsh::jni::{
    JNIEnv,
    errors::Result as JniResult,
    objects::{GlobalRef, JClass, JObject, JStaticMethodID, JString, JValue},
    signature::{Primitive, ReturnType},
    sys::jvalue,
};

const MAX_ARGS: usize = 4;

type StaticMethodKey = (&'static str, &'static str, &'static str);

/// The glue classes loaded (`com.ntv.player.Downloads` and the like).
static CLASSES: Mutex<Option<HashMap<&'static str, GlobalRef>>> = Mutex::new(None);
/// Cached static method IDs (valid for the lifetime of the JVM because `CLASSES` retains global refs to their classes).
static METHODS: Mutex<Option<HashMap<StaticMethodKey, JStaticMethodID>>> = Mutex::new(None);

/// One argument of a glue method.
pub(crate) enum Arg<'a> {
    Str(&'a str),
    Bool(bool),
}

/// Calls the static method `method` of `class_name` (a dotted full name). When `sig`'s return type is `String` that string is handed back (null giving `None`)
/// and `None` for `void`. An exception Java throws becomes its `toString()`.
pub(crate) fn call_static(
    class_name: &'static str,
    method: &'static str,
    sig: &'static str,
    args: &[Arg<'_>],
) -> Result<Option<String>, String> {
    debug_assert!(args.len() <= MAX_ARGS, "too many JNI static args");
    nsh::with_env(|env| {
        let cls = class(env, class_name)?;
        let jclass: &JClass<'_> = cls.as_obj().into();
        let method_id = static_method_id(env, class_name, jclass, method, sig)?;

        // Marshal arguments onto the stack (JNI local refs stay alive for the enclosing `with_env` frame)
        let mut raw_args: [jvalue; MAX_ARGS] = [jvalue { j: 0 }; MAX_ARGS];
        for (i, arg) in args.iter().enumerate() {
            match arg {
                Arg::Str(s) => {
                    let jstr = env.new_string(s)?;
                    raw_args[i] = JValue::Object(&jstr).as_jni();
                }
                Arg::Bool(b) => {
                    raw_args[i] = JValue::Bool(u8::from(*b)).as_jni();
                }
            }
        }

        let returns_string = sig.ends_with(")Ljava/lang/String;");
        let ret = if returns_string {
            ReturnType::Object
        } else {
            ReturnType::Primitive(Primitive::Void)
        };

        // SAFETY: `method_id` belongs to `jclass` (pinned by `CLASSES`) and matches `sig` / `ret` / `raw_args`.
        let call_result = unsafe {
            env.call_static_method_unchecked(jclass, method_id, ret, &raw_args[..args.len()])
        };
        let result = match call_result {
            Ok(value) if returns_string => Ok(string_of(env, value.l()?)),
            Ok(_) => Ok(None),
            Err(err) => Err(exception_message(env).unwrap_or_else(|| err.to_string())),
        };
        Ok(result)
    })
    .map_err(|e| e.to_string())?
}

/// Resolves and caches a static method ID for a cached glue class.
fn static_method_id(
    env: &mut JNIEnv<'_>,
    class_name: &'static str,
    class: &JClass<'_>,
    method: &'static str,
    sig: &'static str,
) -> JniResult<JStaticMethodID> {
    let key = (class_name, method, sig);
    if let Some(id) = METHODS
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref()?.get(&key).copied())
    {
        return Ok(id);
    }
    let id = env.get_static_method_id(class, method, sig)?;
    if let Ok(mut cache) = METHODS.lock() {
        cache.get_or_insert_with(HashMap::new).insert(key, id);
    }
    Ok(id)
}

/// Loads `name` with the app's ClassLoader and reuses it from the cache.
fn class(env: &mut JNIEnv<'_>, name: &'static str) -> JniResult<GlobalRef> {
    if let Some(class) = CLASSES
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref()?.get(name).cloned())
    {
        return Ok(class);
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
    let class = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::from(&jname)],
        )?
        .l()?;
    let global = env.new_global_ref(class)?;
    if let Ok(mut cache) = CLASSES.lock() {
        cache
            .get_or_insert_with(HashMap::new)
            .insert(name, global.clone());
    }
    Ok(global)
}

/// The message of a pending Java exception (the exception is cleared once read).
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

/// Turns a Java string into a Rust one; null gives `None`.
fn string_of(env: &mut JNIEnv<'_>, object: JObject<'_>) -> Option<String> {
    if object.is_null() {
        return None;
    }
    env.get_string(&JString::from(object))
        .ok()
        .map(String::from)
}
