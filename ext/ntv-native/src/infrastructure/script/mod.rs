//! The plugin script runtime: executes ES modules inside a QuickJS sandbox and calls their exports.
//!
//! - Shares the same `quickjs-jit` engine nsh uses for TSX, so the app carries only one engine copy.
//! - Stateless per call: each invocation runs in a fresh `AsyncContext::full` (persistent state goes
//!   in `storage`; runtime initialization is amortized via per-thread `RUNTIME_POOL`).
//! - Budgets: [`MEMORY_LIMIT`] per call, [`memory::TOTAL`] across all concurrent calls, [`STACK_LIMIT`]
//!   of stack, and [`MAX_INTERRUPTS`] interrupt ticks so infinite loops terminate without counting I/O wait.
//! - Host globals (`http`, `util`, `crypto`, `html`, `storage`, `cache`, `smb`, `media`, `i18n`,
//!   `console`, `config`) live in [`host`]; network access is restricted to declared hosts.
//!   Arguments and return values cross JS/Rust through QuickJS's native C `JSON.parse` / `JSON.stringify`.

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

use rquickjs::{
    AsyncContext, AsyncRuntime, CatchResultExt, CaughtError, Ctx, Exception, Module,
    Value as JsValue,
    function::{Rest, This},
    promise::MaybePromise,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::i18n::tr;

pub use bytecode::manifest;
#[cfg(any(test, feature = "cli"))]
pub use host::DelayTimer;
pub use host::{
    CALL_DEADLINE, FetchFuture, Fetcher, HttpCache, Memo, NetworkShares, PluginStorage, Sandbox,
    Services, SleepFuture, Stop, Timer, allowed_url,
};
#[cfg(test)]
pub use host::{Shares, smb::ShareFuture};

/// Minimal busy-polling executor for unit tests using synchronous fakes.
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

/// Memory cap per call: enough for parsing API payloads while stopping runaway allocation.
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;
/// Stack cap: stops overly deep recursion.
const STACK_LIMIT: usize = 1024 * 1024;
/// Max QuickJS interrupt checks per call (~10k instructions per check => ~400M instructions total,
/// far beyond normal page parsing, while interrupting infinite loops within a second or two).
const MAX_INTERRUPTS: u64 = 40_000;
/// Maximum number of idle QuickJS runtimes retained per worker thread.
const MAX_POOLED_RUNTIMES: usize = 2;
/// Drop instead of pooling a runtime whose post-GC footprint exceeds this (QuickJS's internal atom
/// table never shrinks, so dynamic-key heavy plugins must not permanently pin `memory::TOTAL`).
const MAX_POOLED_RUNTIME_BYTES: i64 = 4 * 1024 * 1024;

/// Why plugin execution failed (localized for UI display).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScriptError {
    MissingExport(String),
    Cancelled,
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

/// Converts any `Serialize` value into a JS value via QuickJS's native C `JSON.parse`.
pub(crate) fn to_js<'js, T: Serialize + ?Sized>(
    ctx: &Ctx<'js>,
    value: &T,
) -> rquickjs::Result<JsValue<'js>> {
    let json =
        serde_json::to_string(value).map_err(|e| Exception::throw_message(ctx, &e.to_string()))?;
    ctx.json_parse(json)
}

/// Converts a JS return value into a JSON string via QuickJS's native C `JSON.stringify`
/// (`undefined`/function/symbol become `"null"`).
fn from_js_json<'js>(ctx: &Ctx<'js>, value: JsValue<'js>) -> Result<String, ScriptError> {
    let what = tr!("plugin_error.not_json");
    match ctx.json_stringify(value).catch(ctx) {
        Ok(Some(s)) => s.to_string().map_err(|e| failed(&what, e)),
        Ok(None) => Ok("null".to_owned()),
        Err(e) => Err(caught(&what, e)),
    }
}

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
        self.count.fetch_add(1, Ordering::Relaxed) >= MAX_INTERRUPTS
            || monotonic_ns(Instant::now()) >= self.deadline_ns.load(Ordering::Relaxed)
            || self
                .cancel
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
    /// Per-thread idle `AsyncRuntime` pool: avoids repeated C `JSRuntime` initialization while
    /// every call still executes in a fresh `AsyncContext::full`.
    static RUNTIME_POOL: RefCell<Vec<PooledRuntime>> = const { RefCell::new(Vec::new()) };
}

async fn acquire_runtime(
    token: cancel::CancelToken,
    deadline: Instant,
) -> Result<PooledRuntime, rquickjs::Error> {
    let pooled = match RUNTIME_POOL.with_borrow_mut(Vec::pop) {
        Some(existing) => existing,
        None => {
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
    // Never pool a runtime with pending JS microtasks or orphaned spawned Rust futures
    // (e.g. from `Promise.race` or early error return); dropping tears down its spawner cleanly.
    if !reusable || pooled.runtime.is_job_pending().await {
        return;
    }
    // Reclaim any cyclic JS garbage left after the call's context was dropped.
    pooled.runtime.run_gc().await;
    // QuickJS's internal atom table does not shrink on GC; drop oversized runtimes so a
    // dynamic-key heavy plugin cannot permanently pin bytes out of `memory::TOTAL`.
    if pooled.runtime.memory_usage().await.malloc_size > MAX_POOLED_RUNTIME_BYTES {
        return;
    }
    RUNTIME_POOL.with_borrow_mut(|pool| {
        if pool.len() < MAX_POOLED_RUNTIMES {
            pool.push(pooled);
        }
    });
}

/// Runs `source` in `sandbox`, calls `export` with `args`, and returns the JSON value.
pub async fn call(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
) -> Result<Value, ScriptError> {
    let json = call_json(source, sandbox, export, args).await?;
    serde_json::from_str(&json).map_err(|e| failed(&tr!("plugin_error.not_json"), e))
}

/// Runs `source` and deserializes its return value directly into `T`, reporting schema mismatches
/// inside `Ok(Err(reason))` for domain-level `PluginError::Invalid` formatting.
pub async fn call_typed<T: DeserializeOwned>(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
) -> Result<Result<T, String>, ScriptError> {
    let json = call_json(source, sandbox, export, args).await?;
    Ok(serde_json::from_str(&json).map_err(|e| e.to_string()))
}

async fn call_json(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
) -> Result<String, ScriptError> {
    let host = host::Host::new(sandbox);
    if host.stopped() == Some(Stop::Cancelled) {
        return Err(ScriptError::Cancelled);
    }
    let compiled = bytecode::get(source);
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
            let code = compiled
                .as_deref()
                .map_or(Code::Source(&source_owned), Code::Compiled);
            let value = run_raw(&ctx, host, &config, code, &export, &args).await?;
            from_js_json(&ctx, value)
        })
        .await;
    let exhausted = pooled.interrupt.exhausted();
    // The interruption cause is more precise than QuickJS's generic "interrupted" / "out of memory".
    let mut reusable = true;
    let result = match (result, checker.stopped()) {
        // Cancelled always wins: even if the script caught the interrupt exception and returned
        // normally, the caller has already abandoned this call.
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
    let declared = match code {
        // SAFETY: bytecode was compiled by the same QuickJS build inside this process.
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

    let missing = || ScriptError::MissingExport(export.to_owned());
    let (receiver, function) = match export.split_once('.') {
        None => {
            let func = module
                .get::<_, JsValue>(export)
                .ok()
                .and_then(JsValue::into_function)
                .ok_or_else(missing)?;
            (JsValue::new_undefined(ctx.clone()), func)
        }
        Some((namespace, name)) => {
            let object = module
                .get::<_, JsValue>(namespace)
                .ok()
                .and_then(JsValue::into_object)
                .ok_or_else(missing)?;
            let func = object
                .get::<_, JsValue>(name)
                .ok()
                .and_then(JsValue::into_function)
                .ok_or_else(missing)?;
            (object.into_value(), func)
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
    returned
        .into_future()
        .await
        .catch(ctx)
        .map_err(|e| caught(&what, e))
}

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

fn caught(what: &str, error: CaughtError<'_>) -> ScriptError {
    let message = match &error {
        CaughtError::Exception(exception) => {
            let message = exception.message().unwrap_or_default();
            log::warn!(
                "ntv.plugin: {what}: {message}\n{}",
                exception.stack().unwrap_or_default()
            );
            // Plain `Error` prints just its message for users; `SyntaxError`, `TypeError`, etc.
            // keep their name prefix to make diagnosis clearer.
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
