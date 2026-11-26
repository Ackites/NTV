//! The global `console`: `log` / `info` / `debug`, `warn` and `error` write into the app log (logcat on Android)
//! with the prefix `ntv.plugin[plugin id]`, to be read while debugging a plugin. Objects among the arguments are written as JSON.

use boa_engine::{
    Context, JsResult, JsValue, NativeFunction, js_string, object::ObjectInitializer,
    property::Attribute,
};

use super::host;

pub(super) fn install(context: &mut Context) -> JsResult<()> {
    let console = ObjectInitializer::new(context)
        .function(NativeFunction::from_fn_ptr(info), js_string!("log"), 0)
        .function(NativeFunction::from_fn_ptr(info), js_string!("info"), 0)
        .function(NativeFunction::from_fn_ptr(info), js_string!("debug"), 0)
        .function(NativeFunction::from_fn_ptr(warn), js_string!("warn"), 0)
        .function(NativeFunction::from_fn_ptr(error), js_string!("error"), 0)
        .build();
    context.register_global_property(js_string!("console"), console, Attribute::all())
}

fn info(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    write(log::Level::Info, args, context)
}

fn warn(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    write(log::Level::Warn, args, context)
}

fn error(_: &JsValue, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    write(log::Level::Error, args, context)
}

fn write(level: log::Level, args: &[JsValue], context: &mut Context) -> JsResult<JsValue> {
    let plugin = host(context)?.plugin;
    let parts: Vec<String> = args.iter().map(|a| describe(a, context)).collect();
    log::log!(level, "ntv.plugin[{plugin}]: {}", parts.join(" "));
    Ok(JsValue::undefined())
}

/// Strings as they are, objects as JSON and the rest by JS's string conversion.
fn describe(value: &JsValue, context: &mut Context) -> String {
    if let Some(s) = value.as_string() {
        return s.to_std_string_escaped();
    }
    if value.is_object()
        && let Ok(Some(json)) = value.to_json(context)
    {
        return json.to_string();
    }
    value
        .to_string(context)
        .map(|s| s.to_std_string_escaped())
        .unwrap_or_default()
}
