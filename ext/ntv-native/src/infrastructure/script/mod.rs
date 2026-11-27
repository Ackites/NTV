//! The plugin script runtime: it runs a plugin (an ES module) in a QuickJS sandbox and calls the functions it exports.
//!
//! - The engine is the QuickJS nsh itself uses to run TSX (`quickjs-jit`, pinned to the same version as nsh), so the app carries only one copy of the engine code;
//! - Stateless: every call creates a new runtime and environment, so plugins and calls never affect each other; the source is passed in by the caller.
//!   Data that has to survive across calls (a login state, a cache) goes into the host's `storage`;
//!   so an infinite loop is interrupted; time spent waiting on the network is not counted;
//! - The host capabilities (`http`, `util`, `storage`, `console`, `config`) are in [`host`]; network access is limited to the hosts the plugin declares.
//!   Arguments and return values are JSON, converted between JS and Rust as JSON (QuickJS's `JSON.parse` is a native implementation and fast).

#[cfg(test)]
mod bench;
mod host;
#[cfg(test)]
mod host_tests;
mod net;
#[cfg(test)]
mod tests;

use std::{
    fmt,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use rquickjs::{
    AsyncContext, AsyncRuntime, CatchResultExt, CaughtError, Ctx, Module, Value as JsValue,
    function::{Rest, This},
    promise::MaybePromise,
};
use serde_json::Value;

#[cfg(test)]
use host::storage::MemoryStorage;
pub use host::{
    FetchFuture, Fetcher, PluginStorage, Sandbox, Services, allowed_url, storage::FileStorage,
};
pub use net::NshFetcher;

/// A minimal executor for tests: it only polls and never waits, which suits a fake Fetcher that is ready at once.
#[cfg(test)]
pub(crate) fn block_on<F: std::future::Future>(future: F) -> F::Output {
    use std::task::{Context as TaskCx, Poll, Waker};
    let mut future = std::pin::pin!(future);
    let mut cx = TaskCx::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = future.as_mut().poll(&mut cx) {
            return v;
        }
    }
}

/// The memory limit of one call: plenty for parsing a few hundred KB of API data and enough to stop runaway allocation.
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;
/// The stack limit: it stops overly deep recursion.
const STACK_LIMIT: usize = 1024 * 1024;
/// The cap on how many times QuickJS checks for an interrupt in one call: about ten thousand instructions run between checks,
/// so about 400 million in total, far beyond parsing a page of data normally; an infinite loop is interrupted after a second or two.
const MAX_INTERRUPTS: u64 = 40_000;

/// Why plugin execution failed (in Chinese, shown by the UI directly).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScriptError {
    /// The plugin does not export this function: optional ones (such as `validate`) are skipped because of it.
    MissingExport(String),
    /// Any other failure: a syntax error, a thrown exception, a limit exceeded and so on.
    Failed(String),
}

impl fmt::Display for ScriptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingExport(export) => write!(f, "插件没有导出函数 {export}"),
            Self::Failed(message) => f.write_str(message),
        }
    }
}

/// Runs the plugin `source` in the sandbox `sandbox` and calls the exported function `export` with `args` (the items of a JSON array passed in order).
/// `export` may be a top-level export (`validate`) or "exported object.function name" (`catalog.list`),
/// the latter called with that object as `this`. The return value becomes JSON; `undefined` becomes `null`.
pub async fn call(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
) -> Result<Value, ScriptError> {
    let setup = |e: rquickjs::Error| failed("创建脚本环境失败", e);
    let runtime = AsyncRuntime::new().map_err(setup)?;
    runtime.set_memory_limit(MEMORY_LIMIT).await;
    runtime.set_max_stack_size(STACK_LIMIT).await;
    let interrupts = Arc::new(AtomicU64::new(0));
    let counter = interrupts.clone();
    runtime
        .set_interrupt_handler(Some(Box::new(move || {
            counter.fetch_add(1, Ordering::Relaxed) >= MAX_INTERRUPTS
        })))
        .await;
    let context = AsyncContext::full(&runtime).await.map_err(setup)?;
    let host = host::Host::new(sandbox);
    let config = sandbox.config.to_vec();
    let (source, export, args) = (source.to_owned(), export.to_owned(), args.to_vec());
    let exhausted = || interrupts.load(Ordering::Relaxed) >= MAX_INTERRUPTS;
    let result = context
        .async_with(async |ctx| run(ctx, host, &config, &source, &export, &args).await)
        .await;
    result.map_err(|e| match e {
        ScriptError::Failed(_) if exhausted() => ScriptError::Failed(format!(
            "插件的 {export} 出错：执行太久（可能是死循环），已中断"
        )),
        e => e,
    })
}

async fn run<'js>(
    ctx: Ctx<'js>,
    host: host::Host,
    config: &[(String, Value)],
    source: &str,
    export: &str,
    args: &[Value],
) -> Result<Value, ScriptError> {
    host::install(&ctx, host, config).map_err(|e| failed("创建脚本环境失败", e))?;

    let declared = Module::declare(ctx.clone(), "plugin", source)
        .catch(&ctx)
        .map_err(|e| caught("插件脚本有语法错误", e))?;
    let (module, loaded) = declared
        .eval()
        .catch(&ctx)
        .map_err(|e| caught("插件加载失败", e))?;
    loaded
        .into_future::<()>()
        .await
        .catch(&ctx)
        .map_err(|e| caught("插件加载失败", e))?;

    // Fetch the exported function (and the object it lives on) and call it
    let missing = || ScriptError::MissingExport(export.to_owned());
    let (receiver, function) = match export.split_once('.') {
        None => {
            let function = module
                .get::<_, JsValue>(export)
                .ok()
                .and_then(|v| v.into_function());
            (
                JsValue::new_undefined(ctx.clone()),
                function.ok_or_else(missing)?,
            )
        }
        Some((namespace, name)) => {
            let object = module
                .get::<_, JsValue>(namespace)
                .ok()
                .and_then(|v| v.into_object())
                .ok_or_else(missing)?;
            let function = object
                .get::<_, JsValue>(name)
                .ok()
                .and_then(|v| v.into_function());
            (object.into_value(), function.ok_or_else(missing)?)
        }
    };
    let what = format!("插件的 {export} 出错");
    let mut js_args = Vec::with_capacity(args.len());
    for arg in args {
        js_args.push(to_js(&ctx, arg).map_err(|e| failed("参数无效", e))?);
    }
    let returned: MaybePromise = function
        .call((This(receiver), Rest(js_args)))
        .catch(&ctx)
        .map_err(|e| caught(&what, e))?;
    // An async function returns a Promise: wait for it (driving the host's network requests here while waiting)
    let value: JsValue = returned
        .into_future()
        .await
        .catch(&ctx)
        .map_err(|e| caught(&what, e))?;
    from_js(&ctx, value).map_err(|e| failed("插件返回的数据不是 JSON", e))
}

/// JSON → a JS value.
pub(crate) fn to_js<'js>(ctx: &Ctx<'js>, value: &Value) -> rquickjs::Result<JsValue<'js>> {
    ctx.json_parse(value.to_string())
}

/// A JS value → JSON; `undefined`, functions and anything else JSON cannot express become `null`.
pub(crate) fn from_js<'js>(ctx: &Ctx<'js>, value: JsValue<'js>) -> Result<Value, String> {
    if value.is_undefined() {
        return Ok(Value::Null);
    }
    match ctx.json_stringify(value).map_err(|e| e.to_string())? {
        None => Ok(Value::Null),
        Some(text) => {
            let text = text.to_string().map_err(|e| e.to_string())?;
            serde_json::from_str(&text).map_err(|e| e.to_string())
        }
    }
}

fn failed(what: &str, detail: impl fmt::Display) -> ScriptError {
    log::warn!("ntv.plugin: {what}：{detail}");
    ScriptError::Failed(format!("{what}：{detail}"))
}

/// An exception a script threw: the full information (including the script's call stack) goes to the log and only the message is kept for the user.
fn caught(what: &str, error: CaughtError<'_>) -> ScriptError {
    let message = match &error {
        CaughtError::Exception(exception) => {
            let message = exception.message().unwrap_or_default();
            log::warn!(
                "ntv.plugin: {what}：{message}\n{}",
                exception.stack().unwrap_or_default()
            );
            // An Error carrying only a message writes the message itself; a SyntaxError, TypeError and the like keep their type to make diagnosing easier
            match exception.get::<_, String>("name").ok().as_deref() {
                Some("Error") | None => message,
                Some(name) => format!("{name}: {message}"),
            }
        }
        CaughtError::Value(value) => {
            let text = value
                .as_string()
                .and_then(|s| s.to_string().ok())
                .unwrap_or_else(|| format!("{value:?}"));
            log::warn!("ntv.plugin: {what}：{text}");
            text
        }
        CaughtError::Error(e) => {
            log::warn!("ntv.plugin: {what}：{e}");
            e.to_string()
        }
    };
    ScriptError::Failed(format!("{what}：{message}"))
}
