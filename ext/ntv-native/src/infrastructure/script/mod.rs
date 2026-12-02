//! The plugin script runtime: it runs a plugin (an ES module) in a QuickJS sandbox and calls the functions it exports.
//!
//! - The engine is the QuickJS nsh itself uses to run TSX (`quickjs-jit`, pinned to the same version as nsh), so the app carries only one copy of the engine code;
//! - Stateless: every call creates a new runtime and environment, so plugins and calls never affect each other; the source is passed in by the caller.
//!   Data that has to survive across calls (a login state, a cache) goes into the host's `storage`;
//! - Limits: [`MEMORY_LIMIT`] of memory per call, [`memory::TOTAL`] across the calls running at once and [`STACK_LIMIT`] of stack; the instructions one call executes are capped (an interrupt count, see [`MAX_INTERRUPTS`]),
//!   so an infinite loop is interrupted; time spent waiting on the network is not counted;
//! - The host capabilities (`http`, `util`, `storage`, `console`, `config`) are in [`host`]; network access is limited to the hosts the plugin declares.
//!   Arguments and return values are JSON, converted between JS and Rust as JSON (QuickJS's `JSON.parse` is a native implementation and fast).

#[cfg(test)]
mod bench;
mod bytecode;
pub mod cancel;
mod host;
#[cfg(test)]
mod host_tests;
mod memory;
#[cfg(test)]
mod tests;

use std::{
    fmt,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use crate::i18n::tr;
use rquickjs::{
    AsyncContext, AsyncRuntime, CatchResultExt, CaughtError, Ctx, Module, Value as JsValue,
    function::{Rest, This},
    promise::MaybePromise,
};
use serde_json::Value;

#[cfg(test)]
pub use host::ThreadTimer;
pub use host::{
    CALL_DEADLINE, FetchFuture, Fetcher, Memo, NetworkShares, PluginStorage, Sandbox, Services,
    SleepFuture, Stop, Timer, allowed_url,
};
#[cfg(test)]
pub use host::{Shares, smb::ShareFuture};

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

/// Why plugin execution failed (in the app's language, shown by the UI directly).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScriptError {
    /// The plugin does not export this function: optional ones (such as `validate`) are skipped because of it.
    MissingExport(String),
    /// The UI cancelled this call (the result is no longer wanted).
    Cancelled,
    /// Any other failure: a syntax error, a thrown exception, a limit exceeded and so on.
    Failed(String),
}

impl fmt::Display for ScriptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingExport(export) => {
                f.write_str(&tr!("plugin_error.no_export", export = export))
            }
            Self::Cancelled => f.write_str(&tr!("host.cancelled")),
            Self::Failed(message) => f.write_str(message),
        }
    }
}

/// Runs the plugin `source` in the sandbox `sandbox` and calls the exported function `export` with `args` (the items of a JSON array passed in order).
/// `export` may be a top-level export (`validate`) or "exported object.function name" (`catalog.list`),
/// the latter called with that object as `this`. The return value becomes JSON; `undefined` becomes `null`.
///
/// The same source is compiled once ([`bytecode`]). On cancellation or a timeout a pending network request and timer are given up at once and the running script stops at its next interrupt check.
pub async fn call(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
) -> Result<Value, ScriptError> {
    let host = host::Host::new(sandbox);
    if host.stopped() == Some(Stop::Cancelled) {
        return Err(ScriptError::Cancelled);
    }
    // The compiled bytecode (QuickJS copies it while reading it in and no longer references that memory afterwards)
    let compiled: Option<Arc<[u8]>> = bytecode::get(source);
    let setup = |e: rquickjs::Error| failed(&tr!("plugin_error.setup"), e);
    // The accounting allocator: the memory of all plugin calls together has a total (memory)
    let runtime = AsyncRuntime::new_with_alloc(memory::Budgeted).map_err(setup)?;
    runtime.set_memory_limit(MEMORY_LIMIT).await;
    runtime.set_max_stack_size(STACK_LIMIT).await;
    let interrupts = Arc::new(AtomicU64::new(0));
    let counter = interrupts.clone();
    let (token, deadline) = (sandbox.services.cancel.clone(), host.deadline);
    runtime
        .set_interrupt_handler(Some(Box::new(move || {
            counter.fetch_add(1, Ordering::Relaxed) >= MAX_INTERRUPTS
                || token.is_cancelled()
                || std::time::Instant::now() >= deadline
        })))
        .await;
    let context = AsyncContext::full(&runtime).await.map_err(setup)?;
    let config = sandbox.config.to_vec();
    let checker = host.clone();
    let (source_owned, export, args) = (source.to_owned(), export.to_owned(), args.to_vec());
    let exhausted = || interrupts.load(Ordering::Relaxed) >= MAX_INTERRUPTS;
    let result = context
        .async_with(async |ctx| {
            let code = match compiled.as_deref() {
                Some(bytes) => Code::Compiled(bytes),
                None => Code::Source(&source_owned),
            };
            run(ctx, host, &config, code, &export, &args).await
        })
        .await;
    // The reason for the interruption is more precise than the exception the script sees: cancelled, timed out, ran too long (QuickJS only says "interrupted")
    let result = match (result, checker.stopped()) {
        // Cancelled is cancelled: even if the script catches the exception interrupting it and returns as usual, nobody wants the result
        (_, Some(Stop::Cancelled)) => Err(ScriptError::Cancelled),
        (Err(_), Some(Stop::Deadline)) => Err(ScriptError::Failed(call_failure(
            &export,
            tr!(
                "plugin_error.timed_out",
                seconds = sandbox.services.deadline.as_secs()
            ),
        ))),
        (Err(ScriptError::Failed(_)), None) if exhausted() => Err(ScriptError::Failed(
            call_failure(&export, tr!("plugin_error.too_long")),
        )),
        // Beyond this call's limit or the total of all plugin calls (QuickJS only says "out of memory")
        (Err(ScriptError::Failed(m)), None) if m.contains("out of memory") => {
            Err(ScriptError::Failed(call_failure(
                &export,
                tr!(
                    "plugin_error.out_of_memory",
                    call = MEMORY_LIMIT / 1024 / 1024,
                    total = memory::TOTAL / 1024 / 1024
                ),
            )))
        }
        (result, _) => result,
    };
    drop(context);
    drop(runtime);
    result
}

/// The code to run: the source (the first time, storing the bytecode after compiling) or compiled bytecode.
enum Code<'a> {
    Source(&'a str),
    Compiled(&'a [u8]),
}

async fn run<'js>(
    ctx: Ctx<'js>,
    host: host::Host,
    config: &[(String, Value)],
    code: Code<'_>,
    export: &str,
    args: &[Value],
) -> Result<Value, ScriptError> {
    host::install(&ctx, host, config).map_err(|e| failed(&tr!("plugin_error.setup"), e))?;

    // Parse (or read in the compiled bytecode) and run the module's top level
    let declared = match code {
        // SAFETY: the bytecode was compiled by the same QuickJS in this process (the bytecode cache only holds what is written here), not data from outside
        Code::Compiled(bytes) => unsafe { Module::load(ctx.clone(), bytes) }
            .catch(&ctx)
            .map_err(|e| caught(&tr!("plugin_error.load"), e))?,
        Code::Source(source) => {
            let declared = Module::declare(ctx.clone(), "plugin", source)
                .catch(&ctx)
                .map_err(|e| caught(&tr!("plugin_error.syntax"), e))?;
            if let Ok(bytes) = declared.write(rquickjs::WriteOptions::default()) {
                bytecode::put(source, bytes);
            }
            declared
        }
    };
    let (module, loaded) = declared
        .eval()
        .catch(&ctx)
        .map_err(|e| caught(&tr!("plugin_error.load"), e))?;
    loaded
        .into_future::<()>()
        .await
        .catch(&ctx)
        .map_err(|e| caught(&tr!("plugin_error.load"), e))?;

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
    let what = tr!("plugin_error.call", export = export);
    let mut js_args = Vec::with_capacity(args.len());
    for arg in args {
        js_args.push(to_js(&ctx, arg).map_err(|e| failed(&tr!("plugin_error.arguments"), e))?);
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
    from_js(&ctx, value).map_err(|e| failed(&tr!("plugin_error.not_json"), e))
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

/// A call's failure as the user reads it: the plugin's `export` failed, and why.
fn call_failure(export: &str, reason: String) -> String {
    tr!(
        "plugin_error.detail",
        what = tr!("plugin_error.call", export = export),
        reason = reason
    )
}

fn failed(what: &str, detail: impl fmt::Display) -> ScriptError {
    log::warn!("ntv.plugin: {what}: {detail}");
    ScriptError::Failed(tr!("plugin_error.detail", what = what, reason = detail))
}

/// An exception a script threw: the full information (including the script's call stack) goes to the log and only the message is kept for the user.
fn caught(what: &str, error: CaughtError<'_>) -> ScriptError {
    let message = match &error {
        CaughtError::Exception(exception) => {
            let message = exception.message().unwrap_or_default();
            log::warn!(
                "ntv.plugin: {what}: {message}\n{}",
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
            log::warn!("ntv.plugin: {what}: {text}");
            text
        }
        CaughtError::Error(e) => {
            log::warn!("ntv.plugin: {what}: {e}");
            e.to_string()
        }
    };
    ScriptError::Failed(tr!("plugin_error.detail", what = what, reason = message))
}
