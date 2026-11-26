//!
//! - The host capabilities (`http`, `util`, `storage`, `console`, `config`) are in [`host`]; network access is limited to the hosts the plugin declares.

#[cfg(test)]
mod bench;
mod host;
#[cfg(test)]
mod host_tests;
mod net;
#[cfg(test)]
mod tests;

use std::{cell::RefCell, fmt, rc::Rc};

use boa_engine::{
    Context, JsString, JsValue, Module, Source,
    builtins::promise::PromiseState,
    context::ContextBuilder,
    job::{JobExecutor, SimpleJobExecutor},
    object::builtins::JsPromise,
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

const LOOP_ITERATION_LIMIT: u64 = 1_000_000;
const RECURSION_LIMIT: usize = 400;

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

fn fail(what: &str, detail: impl fmt::Display) -> ScriptError {
    let detail = detail.to_string();
    log::warn!("ntv.plugin: {what}：{detail}");
    ScriptError::Failed(format!("{what}：{}", user_message(&detail)))
}

fn user_message(detail: &str) -> &str {
    let first = detail.lines().next().unwrap_or_default().trim();
    let first = first.strip_prefix("Error: ").unwrap_or(first);
    match first.rfind(" (") {
        Some(i) if first.ends_with(')') && first[i..].contains(" at ") => &first[..i],
        _ => first,
    }
}

/// Runs the plugin `source` in the sandbox `sandbox` and calls the exported function `export` with `args` (the items of a JSON array passed in order).
pub async fn call(
    source: &str,
    sandbox: &Sandbox<'_>,
    export: &str,
    args: &[Value],
) -> Result<Value, ScriptError> {
    let executor = Rc::new(SimpleJobExecutor::new());
    let mut context = ContextBuilder::new()
        .job_executor(executor.clone())
        .build()
        .map_err(|e| fail("创建脚本环境失败", e))?;
    context
        .runtime_limits_mut()
        .set_loop_iteration_limit(LOOP_ITERATION_LIMIT);
    context
        .runtime_limits_mut()
        .set_recursion_limit(RECURSION_LIMIT);
    host::install(&mut context, sandbox).map_err(|e| fail("创建脚本环境失败", e))?;

    let module = Module::parse(Source::from_bytes(source), None, &mut context)
        .map_err(|e| fail("插件脚本有语法错误", e))?;
    let loaded = module.load_link_evaluate(&mut context);
    settle(&executor, &mut context, loaded, "插件加载失败").await?;

    let namespace = module.namespace(&mut context);
    let function = namespace
        .get(JsString::from(export), &mut context)
        .ok()
        .and_then(|v| v.as_callable())
        .ok_or_else(|| ScriptError::MissingExport(export.to_owned()))?;
    let mut js_args = Vec::with_capacity(args.len());
    for arg in args {
        js_args.push(JsValue::from_json(arg, &mut context).map_err(|e| fail("参数无效", e))?);
    }
    let what = format!("插件的 {export} 出错");
    let mut result = function
        .call(&JsValue::undefined(), &js_args, &mut context)
        .map_err(|e| fail(&what, e))?;
    if let Some(promise) = result
        .as_object()
        .and_then(|o| JsPromise::from_object(o).ok())
    {
        result = settle(&executor, &mut context, promise, &what).await?;
    }
    result
        .to_json(&mut context)
        .map(|v| v.unwrap_or(Value::Null))
        .map_err(|e| fail("插件返回的数据不是 JSON", e))
}

async fn settle(
    executor: &Rc<SimpleJobExecutor>,
    context: &mut Context,
    promise: JsPromise,
    what: &str,
) -> Result<JsValue, ScriptError> {
    {
        let cell = RefCell::new(&mut *context);
        executor
            .clone()
            .run_jobs_async(&cell)
            .await
            .map_err(|e| fail(what, e))?;
    }
    match promise.state() {
        PromiseState::Fulfilled(value) => Ok(value),
        PromiseState::Rejected(reason) => Err(fail(what, reason.display())),
        PromiseState::Pending => Err(ScriptError::Failed(format!(
            "{what}：没有完成（等待的操作没有结果）"
        ))),
    }
}
