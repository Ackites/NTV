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
mod bridge;
mod bytecode;
pub mod cancel;
mod host;
#[cfg(test)]
mod host_tests;
mod memory;
#[cfg(test)]
mod tests;

use std::{
    cell::RefCell,
    fmt,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use crate::i18n::tr;
use rquickjs::{
    AsyncContext, AsyncRuntime, CatchResultExt, CaughtError, Ctx, Module, Value as JsValue,
    function::{Rest, This},
    promise::MaybePromise,
};
use serde_json::Value;

pub(crate) use bridge::{deserialize_js, from_js, to_js};
pub use bytecode::manifest;
#[cfg(test)]
pub use host::ThreadTimer;
pub use host::{
    CALL_DEADLINE, FetchFuture, Fetcher, HttpCache, Memo, NetworkShares, PluginStorage, Sandbox,
    Services, SleepFuture, Stop, Timer, allowed_url,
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

/// Maximum number of idle QuickJS runtimes retained per worker thread.
const MAX_POOLED_RUNTIMES: usize = 2;
/// Drop instead of pooling a runtime whose post-GC footprint exceeds this (QuickJS's atom table never shrinks).
const MAX_POOLED_RUNTIME_BYTES: i64 = 4 * 1024 * 1024;

/// Process-wide monotonic anchor for converting deadlines into atomic nanosecond timestamps.
fn monotonic_ns(at: Instant) -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    let origin = *EPOCH.get_or_init(Instant::now);
    at.saturating_duration_since(origin).as_nanos() as u64
}

/// Shared interrupt state reused across calls on a pooled `AsyncRuntime`.
struct InterruptState {
    count: AtomicU64,
    deadline_ns: AtomicU64,
    cancel: Mutex<Option<cancel::CancelToken>>,
}

impl InterruptState {
    fn new() -> Self {
        Self {
            count: AtomicU64::new(0),
            deadline_ns: AtomicU64::new(u64::MAX),
            cancel: Mutex::new(None),
        }
    }

    fn arm(&self, token: cancel::CancelToken, deadline: Instant) {
        self.count.store(0, Ordering::Relaxed);
        self.deadline_ns
            .store(monotonic_ns(deadline), Ordering::Relaxed);
        *self.cancel.lock().unwrap_or_else(|e| e.into_inner()) = Some(token);
    }

    fn disarm(&self) {
        *self.cancel.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.deadline_ns.store(u64::MAX, Ordering::Relaxed);
        self.count.store(0, Ordering::Relaxed);
    }

    #[inline]
    fn exhausted(&self) -> bool {
        self.count.load(Ordering::Relaxed) >= MAX_INTERRUPTS
    }

    #[inline]
    fn should_interrupt(&self) -> bool {
        if self.count.fetch_add(1, Ordering::Relaxed) >= MAX_INTERRUPTS {
            return true;
        }
        if monotonic_ns(Instant::now()) >= self.deadline_ns.load(Ordering::Relaxed) {
            return true;
        }
        self.cancel
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(cancel::CancelToken::is_cancelled)
    }
}

struct PooledRuntime {
    runtime: AsyncRuntime,
    interrupt: Arc<InterruptState>,
}

thread_local! {
    /// Per-thread idle `AsyncRuntime` pool: eliminates repeated C `JSRuntime` + standard-atom
    /// initialization while every call still runs in a brand-new `AsyncContext::full`.
    static RUNTIME_POOL: RefCell<Vec<PooledRuntime>> = const { RefCell::new(Vec::new()) };
}

async fn acquire_runtime(
    token: cancel::CancelToken,
    deadline: Instant,
) -> Result<PooledRuntime, rquickjs::Error> {
    let pooled = RUNTIME_POOL.with_borrow_mut(Vec::pop);
    let pooled = match pooled {
        Some(existing) => existing,
        None => {
            // The accounting allocator: the memory of all plugin calls together has a total (memory)
            let runtime = AsyncRuntime::new_with_alloc(memory::Budgeted)?;
            runtime.set_memory_limit(MEMORY_LIMIT).await;
            runtime.set_max_stack_size(STACK_LIMIT).await;
            let interrupt = Arc::new(InterruptState::new());
            let checker = interrupt.clone();
            runtime
                .set_interrupt_handler(Some(Box::new(move || checker.should_interrupt())))
                .await;
            PooledRuntime { runtime, interrupt }
        }
    };
    pooled.interrupt.arm(token, deadline);
    Ok(pooled)
}

async fn release_runtime(pooled: PooledRuntime, reusable: bool) {
    pooled.interrupt.disarm();
    // Never pool a runtime that still has pending JS microtasks or orphaned spawned Rust futures
    // (e.g. from `Promise.race` or early return on error); dropping tears down its spawner cleanly.
    if !reusable || pooled.runtime.is_job_pending().await {
        drop(pooled);
        return;
    }
    // Reclaim any cyclic JS garbage left after the call's context was dropped.
    pooled.runtime.run_gc().await;
    // QuickJS's internal atom table does not shrink on GC; drop oversized runtimes so a dynamic-key
    // heavy plugin cannot permanently pin bytes out of `memory::TOTAL`.
    if pooled.runtime.memory_usage().await.malloc_size > MAX_POOLED_RUNTIME_BYTES {
        drop(pooled);
        return;
    }
    RUNTIME_POOL.with_borrow_mut(|pool| {
        if pool.len() < MAX_POOLED_RUNTIMES {
            pool.push(pooled);
        }
    });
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
    call_with(source, sandbox, export, args, |ctx, value| {
        from_js(&ctx, value).map_err(|e| failed(&tr!("plugin_error.not_json"), e))
    })
    .await
}

/// Runs the plugin `source` and deserializes its JS return value directly into `T` in a single pass
/// (no intermediate `serde_json::Value` DOM). Deserialization errors are returned inside `Ok(Err(reason))`
/// so callers can format domain-specific `PluginError::Invalid` messages.
pub async fn call_typed<T: serde::de::DeserializeOwned + 'static>(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
) -> Result<Result<T, String>, ScriptError> {
    call_with(source, sandbox, export, args, |ctx, value| {
        Ok(deserialize_js::<T>(&ctx, value))
    })
    .await
}

async fn call_with<R: 'static>(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
    convert: impl for<'js> FnOnce(Ctx<'js>, JsValue<'js>) -> Result<R, ScriptError>,
) -> Result<R, ScriptError> {
    let host = host::Host::new(sandbox);
    if host.stopped() == Some(Stop::Cancelled) {
        return Err(ScriptError::Cancelled);
    }
    // The compiled bytecode (QuickJS copies it while reading it in and no longer references that memory afterwards)
    let compiled: Option<Arc<[u8]>> = bytecode::get(source);
    let setup = |e: rquickjs::Error| failed(&tr!("plugin_error.setup"), e);
    let pooled = acquire_runtime(sandbox.services.cancel.clone(), host.deadline)
        .await
        .map_err(setup)?;
    let context = AsyncContext::full(&pooled.runtime).await.map_err(setup)?;
    let config = sandbox.config.to_vec();
    let checker = host.clone();
    let (source_owned, export, args) = (source.to_owned(), export.to_owned(), args.to_vec());
    let result = context
        .async_with(async |ctx| {
            let code = match compiled.as_deref() {
                Some(bytes) => Code::Compiled(bytes),
                None => Code::Source(&source_owned),
            };
            let value = run_raw(&ctx, host, &config, code, &export, &args).await?;
            convert(ctx, value)
        })
        .await;
    let exhausted = pooled.interrupt.exhausted();
    // The reason for the interruption is more precise than the exception the script sees: cancelled, timed out, ran too long (QuickJS only says "interrupted")
    let mut reusable = true;
    let result = match (result, checker.stopped()) {
        // Cancelled is cancelled: even if the script catches the exception interrupting it and returns as usual, nobody wants the result
        (_, Some(Stop::Cancelled)) => {
            reusable = false;
            Err(ScriptError::Cancelled)
        }
        (Err(_), Some(Stop::Deadline)) => {
            reusable = false;
            Err(ScriptError::Failed(call_failure(
                &export,
                tr!(
                    "plugin_error.timed_out",
                    seconds = sandbox.services.deadline.as_secs()
                ),
            )))
        }
        (Err(ScriptError::Failed(_)), None) if exhausted => {
            reusable = false;
            Err(ScriptError::Failed(call_failure(
                &export,
                tr!("plugin_error.too_long"),
            )))
        }
        // Beyond this call's limit or the total of all plugin calls (QuickJS only says "out of memory")
        (Err(ScriptError::Failed(m)), None) if m.contains("out of memory") => {
            reusable = false;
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
    release_runtime(pooled, reusable).await;
    result
}

/// The code to run: the source (the first time, storing the bytecode after compiling) or compiled bytecode.
enum Code<'a> {
    Source(&'a str),
    Compiled(&'a [u8]),
}

async fn run_raw<'js>(
    ctx: &Ctx<'js>,
    host: host::Host,
    config: &[(String, Value)],
    code: Code<'_>,
    export: &str,
    args: &[Value],
) -> Result<JsValue<'js>, ScriptError> {
    host::install(ctx, host, config).map_err(|e| failed(&tr!("plugin_error.setup"), e))?;

    // Parse (or read in the compiled bytecode) and run the module's top level
    let declared = match code {
        // SAFETY: the bytecode was compiled by the same QuickJS in this process (the bytecode cache only holds what is written here), not data from outside
        Code::Compiled(bytes) => unsafe { Module::load(ctx.clone(), bytes) }
            .catch(ctx)
            .map_err(|e| caught(&tr!("plugin_error.load"), e))?,
        Code::Source(source) => {
            let declared = Module::declare(ctx.clone(), "plugin", source)
                .catch(ctx)
                .map_err(|e| caught(&tr!("plugin_error.syntax"), e))?;
            if let Ok(bytes) = declared.write(rquickjs::WriteOptions::default()) {
                bytecode::put(source, bytes);
            }
            declared
        }
    };
    let (module, loaded) = declared
        .eval()
        .catch(ctx)
        .map_err(|e| caught(&tr!("plugin_error.load"), e))?;
    loaded
        .into_future::<()>()
        .await
        .catch(ctx)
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
        js_args.push(to_js(ctx, arg).map_err(|e| failed(&tr!("plugin_error.arguments"), e))?);
    }
    let returned: MaybePromise = function
        .call((This(receiver), Rest(js_args)))
        .catch(ctx)
        .map_err(|e| caught(&what, e))?;
    // An async function returns a Promise: wait for it (driving the host's network requests here while waiting)
    returned
        .into_future()
        .await
        .catch(ctx)
        .map_err(|e| caught(&what, e))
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
