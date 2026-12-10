//! Host capabilities installed into each plugin QuickJS context:
//! `http`, `i18n`, `crypto`, `html`, `util`, `storage`, `cache`, `smb`, `media`, `console`, `config`.

pub mod console;
mod crypto;
mod html;
pub mod http;
mod http_cache;
mod language;
mod media;
pub mod memo;
pub mod smb;
pub mod storage;
mod ttl_cache;
pub mod util;

use std::{
    future::Future,
    pin::{Pin, pin},
    rc::Rc,
    sync::Arc,
    task::Poll,
    time::{Duration, Instant},
};

use rquickjs::{
    CString, Coerced, Ctx, Exception, FromJs, Function, JsLifetime, Object, Value as JsValue,
    object::Property,
};
use serde_json::Value;

pub use http::{FetchFuture, Fetcher, allowed_url};
pub use http_cache::HttpCache;
pub use memo::Memo;
pub use smb::{NetworkShares, Shares};
pub use storage::PluginStorage;

use super::cancel::CancelToken;
use crate::i18n::tr;

/// Maximum wall-clock duration of a single plugin call (including network waits).
pub const CALL_DEADLINE: Duration = Duration::from_secs(30);

pub type SleepFuture = Pin<Box<dyn Future<Output = ()>>>;

/// Timer backend used by `util.sleep` (nsh's timer in the app; [`DelayTimer`] in CLI/tests).
pub trait Timer {
    fn sleep(&self, duration: Duration) -> SleepFuture;
}

/// Real-time timer backed by `futures_timer::Delay` (zero OS threads spawned per sleep).
#[cfg(any(test, feature = "cli"))]
pub struct DelayTimer;

#[cfg(any(test, feature = "cli"))]
impl Timer for DelayTimer {
    fn sleep(&self, duration: Duration) -> SleepFuture {
        Box::pin(futures_timer::Delay::new(duration))
    }
}

/// External services and call constraints supplied to the QuickJS sandbox.
#[derive(Clone)]
pub struct Services {
    pub fetcher: Rc<dyn Fetcher>,
    pub shares: Rc<dyn Shares>,
    pub storage: PluginStorage,
    pub memo: Memo,
    pub http_cache: HttpCache,
    pub timer: Rc<dyn Timer>,
    pub cancel: CancelToken,
    pub deadline: Duration,
}

#[cfg(test)]
impl Services {
    pub fn with_fetcher(fetcher: Rc<dyn Fetcher>) -> Self {
        Self {
            fetcher,
            shares: Rc::new(NetworkShares),
            storage: PluginStorage::memory(),
            memo: Memo::new(),
            http_cache: HttpCache::new(),
            timer: Rc::new(DelayTimer),
            cancel: CancelToken::default(),
            deadline: CALL_DEADLINE,
        }
    }

    /// Panics on any HTTP call to assert a code path stays offline.
    pub fn offline() -> Self {
        struct NoNetwork;
        impl Fetcher for NoNetwork {
            fn send(&self, request: crate::infrastructure::http::Request) -> FetchFuture {
                panic!("no network expected: {}", request.url)
            }
        }
        Self::with_fetcher(Rc::new(NoNetwork))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    Cancelled,
    Deadline,
}

/// Per-call sandbox configuration.
pub struct Sandbox<'a> {
    pub plugin: &'a str,
    pub hosts: &'a [String],
    pub config: &'a [(String, Value)],
    pub services: Services,
}

#[derive(Clone)]
pub(super) struct Host {
    pub plugin: Arc<str>,
    pub allowed_hosts: Rc<[String]>,
    pub services: Services,
    pub deadline: Instant,
}

// SAFETY: Host holds no JS values, so it is invariant to `'js`.
unsafe impl<'js> JsLifetime<'js> for Host {
    type Changed<'to> = Host;
}

impl Host {
    pub(super) fn new(sandbox: &Sandbox<'_>) -> Self {
        Self {
            plugin: Arc::from(sandbox.plugin),
            allowed_hosts: sandbox.hosts.into(),
            services: sandbox.services.clone(),
            deadline: Instant::now() + sandbox.services.deadline,
        }
    }

    pub fn stopped(&self) -> Option<Stop> {
        if self.services.cancel.is_cancelled() {
            Some(Stop::Cancelled)
        } else if Instant::now() >= self.deadline {
            Some(Stop::Deadline)
        } else {
            None
        }
    }

    /// Races `work` against cancellation and the real-time call deadline.
    pub async fn guarded<T>(&self, work: impl Future<Output = T>) -> Result<T, Stop> {
        if let Some(stop) = self.stopped() {
            return Err(stop);
        }
        // Use wall-clock `Delay` rather than nsh's `Timer`: headless UI tests fast-forward
        // simulated clocks straight to the next timer, which would trigger the deadline at once.
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        let mut work = pin!(work);
        let mut cancelled = pin!(self.services.cancel.cancelled());
        let mut expired = pin!(futures_timer::Delay::new(remaining));
        std::future::poll_fn(|cx| {
            if let Poll::Ready(value) = work.as_mut().poll(cx) {
                return Poll::Ready(Ok(value));
            }
            if cancelled.as_mut().poll(cx).is_ready() {
                return Poll::Ready(Err(Stop::Cancelled));
            }
            expired.as_mut().poll(cx).map(|()| Err(Stop::Deadline))
        })
        .await
    }
}

pub(super) fn stop_error(ctx: &Ctx<'_>, stop: Stop) -> rquickjs::Error {
    match stop {
        Stop::Cancelled => coded_error(ctx, &tr!("host.cancelled"), "CANCELLED", None),
        Stop::Deadline => coded_error(ctx, &tr!("host.deadline"), "DEADLINE", None),
    }
}

/// Throws a JS `Error` carrying stable `code` (`CANCELLED`, `DEADLINE`, `TIMEOUT`, `NETWORK`,
/// `HTTP`) and optional HTTP `status` so plugins branch on `code` while `message` stays localized.
pub(super) fn coded_error<'js>(
    ctx: &Ctx<'js>,
    message: &str,
    code: &str,
    status: Option<u16>,
) -> rquickjs::Error {
    let build = || -> rquickjs::Result<Exception<'js>> {
        let error = Exception::from_message(ctx.clone(), message)?;
        error.as_object().set("code", code)?;
        if let Some(status) = status {
            error.as_object().set("status", status)?;
        }
        Ok(error)
    };
    match build() {
        Ok(error) => error.throw(),
        Err(e) => e,
    }
}

pub(super) fn install<'js>(
    ctx: &Ctx<'js>,
    host: Host,
    config: &[(String, Value)],
) -> rquickjs::Result<()> {
    if ctx.store_userdata(host).is_err() {
        return Err(Exception::throw_internal(
            ctx,
            "the host data is already installed",
        ));
    }
    let values = Object::new(ctx.clone())?;
    for (name, value) in config {
        values.prop(
            name.as_str(),
            Property::from(super::to_js(ctx, value)?).enumerable(),
        )?;
    }
    // Freeze `config` via native `Object.freeze` and define it non-writable/non-configurable
    // directly, avoiding `ctx.eval` JS parsing on every call.
    let freeze: Function<'js> = ctx.globals().get::<_, Object>("Object")?.get("freeze")?;
    let _: JsValue<'js> = freeze.call((values.clone(),))?;
    ctx.globals()
        .prop("config", Property::from(values).enumerable())?;
    http::install(ctx)?;
    language::install(ctx)?;
    crypto::install(ctx)?;
    html::install(ctx)?;
    util::install(ctx)?;
    storage::install(ctx)?;
    memo::install(ctx)?;
    smb::install(ctx)?;
    media::install(ctx)?;
    console::install(ctx)
}

pub(super) fn host(ctx: &Ctx<'_>) -> rquickjs::Result<Host> {
    ctx.userdata::<Host>()
        .map(|h| h.clone())
        .ok_or_else(|| Exception::throw_internal(ctx, "the host is not set up"))
}

/// Returns a JS string or explicit `null` (`Option::None` would serialize as `undefined`, whereas
/// the plugin SDK contract specifies `string | null` so scripts can check `=== null`).
pub(super) fn string_or_null<'js>(
    ctx: &Ctx<'js>,
    value: Option<&str>,
) -> rquickjs::Result<JsValue<'js>> {
    match value {
        Some(text) => Ok(rquickjs::String::from_str(ctx.clone(), text)?.into_value()),
        None => Ok(JsValue::new_null(ctx.clone())),
    }
}

pub(super) fn js_error(ctx: &Ctx<'_>, message: impl AsRef<str>) -> rquickjs::Error {
    Exception::throw_message(ctx, message.as_ref())
}

// ---------- Shared JS argument readers ----------

/// Borrows a JS string directly when already a string, avoiding heap allocation on hot host calls.
pub(super) enum JsStr<'js> {
    Borrowed(CString<'js>),
    Owned(String),
}

impl<'js> JsStr<'js> {
    pub(super) fn from_value(ctx: &Ctx<'js>, val: JsValue<'js>) -> rquickjs::Result<Self> {
        if let Some(s) = val.as_string() {
            return Ok(Self::Borrowed(s.clone().to_cstring()?));
        }
        Ok(Self::Owned(Coerced::<String>::from_js(ctx, val)?.0))
    }

    #[inline]
    pub(super) fn as_str(&self) -> &str {
        match self {
            Self::Borrowed(c) => c.as_str(),
            Self::Owned(s) => s.as_str(),
        }
    }
}

/// Extracts a non-array JS object, returning `None` for primitives, null, undefined, or arrays.
pub(super) fn plain_object<'js>(val: JsValue<'js>) -> Option<Object<'js>> {
    val.into_object().filter(|o| !o.is_array())
}

/// Reads an optional string property from a JS object without coercing non-strings.
pub(super) fn opt_str(obj: &Object<'_>, key: &str) -> Option<String> {
    obj.get::<_, JsValue>(key)
        .ok()?
        .into_string()?
        .to_cstring()
        .ok()
        .map(|c| c.as_str().to_owned())
}

/// Reads an optional numeric property from a JS object.
pub(super) fn opt_f64(obj: &Object<'_>, key: &str) -> Option<f64> {
    let val: JsValue<'_> = obj.get(key).ok()?;
    val.as_int().map(f64::from).or_else(|| val.as_float())
}
