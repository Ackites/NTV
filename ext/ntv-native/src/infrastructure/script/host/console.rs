//! The global `console`: `log` / `info` / `debug`, `warn` and `error` write into the app log (logcat on Android)
//! with the prefix `ntv.plugin[plugin id]`, to be read while debugging a plugin. Objects among the arguments are written as JSON.

use rquickjs::{Coerced, Ctx, Function, Object, Value as JsValue, function::Rest};

use super::host;

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let console = Object::new(ctx.clone())?;
    console.set("log", Function::new(ctx.clone(), info)?)?;
    console.set("info", Function::new(ctx.clone(), info)?)?;
    console.set("debug", Function::new(ctx.clone(), info)?)?;
    console.set("warn", Function::new(ctx.clone(), warn)?)?;
    console.set("error", Function::new(ctx.clone(), error)?)?;
    ctx.globals().set("console", console)
}

fn info<'js>(ctx: Ctx<'js>, args: Rest<JsValue<'js>>) -> rquickjs::Result<()> {
    write(log::Level::Info, &ctx, args)
}

fn warn<'js>(ctx: Ctx<'js>, args: Rest<JsValue<'js>>) -> rquickjs::Result<()> {
    write(log::Level::Warn, &ctx, args)
}

fn error<'js>(ctx: Ctx<'js>, args: Rest<JsValue<'js>>) -> rquickjs::Result<()> {
    write(log::Level::Error, &ctx, args)
}

fn write<'js>(level: log::Level, ctx: &Ctx<'js>, args: Rest<JsValue<'js>>) -> rquickjs::Result<()> {
    let plugin = host(ctx)?.plugin;
    let parts: Vec<String> = args.0.into_iter().map(|a| describe(ctx, a)).collect();
    log::log!(level, "ntv.plugin[{plugin}]: {}", parts.join(" "));
    Ok(())
}

/// Strings as they are, objects as JSON and the rest by JS's string conversion.
fn describe<'js>(ctx: &Ctx<'js>, value: JsValue<'js>) -> String {
    if let Some(s) = value.as_string() {
        return s.to_string().unwrap_or_default();
    }
    if value.is_object()
        && !value.is_function()
        && let Ok(Some(json)) = ctx.json_stringify(value.clone())
    {
        return json.to_string().unwrap_or_default();
    }
    value
        .get::<Coerced<String>>()
        .map(|s| s.0)
        .unwrap_or_default()
}
