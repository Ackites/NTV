//! The capabilities the host gives plugin scripts (global objects), installed whenever a call creates an environment:
//!
//! | Global | Capability | Module |
//! |---|---|---|
//! | `http` | `get(url, headers?)` for text; `request({ method, url, headers, body, redirect, responseType })` for any request | [`http`] |
//! | `util` | Base64, hashes and HMAC, XML parsing, URL joining, waiting | [`util`] |
//! | `storage` | The plugin's own persistent key-values (a login state, a cache) | [`storage`] |
//! | `cache` | The plugin's in-memory cache (with a time to live, shared across calls, never on disk) | [`memo`] |
//! | `console` | Logging (`log` / `info` / `warn` / `error`) into the app log | [`console`] |
//! | `smb` | `list(url, { username, password }?)` listing a directory in an SMB share | [`smb`] |
//! | `media` | `parseName(name)` recognizing the title, season and episode and version from a file name; `classify(folder, entries)` grouping one directory level into videos and subdirectories | [`media`] |
//! | `config` | The config items the user filled in (read-only, only the declared ones, given by type: switches as booleans) | this file |
//!
//! Going online only reaches the hosts a plugin declares (redirects in `http` are checked hop by hop and an `smb` host must be declared too); the other capabilities touch neither the network nor the file system.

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

use std::rc::Rc;

use std::{
    future::Future,
    pin::{Pin, pin},
    task::Poll,
    time::{Duration, Instant},
};

use rquickjs::{Ctx, Exception, Function, JsLifetime, Object, Value as JsValue, object::Property};
use serde_json::Value;

pub use http::{FetchFuture, Fetcher, allowed_url};
pub use http_cache::HttpCache;
pub use memo::Memo;
pub use smb::{NetworkShares, Shares};
pub use storage::PluginStorage;

use super::cancel::CancelToken;
use crate::i18n::tr;

/// The longest one call may take (network waiting included): beyond it the call is interrupted so a plugin cannot hold up the UI's loading state.
pub const CALL_DEADLINE: Duration = Duration::from_secs(30);

/// A future that waits for a while.
pub type SleepFuture = Pin<Box<dyn Future<Output = ()>>>;

/// The timer `util.sleep` uses: nsh's `timer` in the app (so a headless test's manual clock can skip it) and replaceable in tests.
/// The call's deadline does not use it: that is measured in real time ([`Host::guarded`]).
pub trait Timer {
    fn sleep(&self, duration: Duration) -> SleepFuture;
}

/// The external services the host depends on and this call's constraints: the network, SMB, plugin storage, the in-memory cache, timers, plus the cancellation token and the deadline.
/// In the app the network and timers go through the engine thread ([`crate::infrastructure::worker`]) and storage is a file on the device; in tests these are fakes.
#[derive(Clone)]
pub struct Services {
    pub fetcher: Rc<dyn Fetcher>,
    /// Lists an SMB directory (`smb.list`).
    pub shares: Rc<dyn Shares>,
    pub storage: PluginStorage,
    /// The plugin's in-memory cache (`cache`).
    pub memo: Memo,
    /// The HTTP response cache & single-flight coordinator (`http` `cache: seconds`).
    pub http_cache: HttpCache,
    pub timer: Rc<dyn Timer>,
    /// This call's cancellation token.
    pub cancel: CancelToken,
    /// The longest this call may take (usually [`CALL_DEADLINE`]).
    pub deadline: Duration,
}

#[cfg(test)]
impl Services {
    /// A thread that only replaces the network, keeps storage in memory and uses real timers (for tests).
    pub fn with_fetcher(fetcher: Rc<dyn Fetcher>) -> Self {
        Self {
            fetcher,
            shares: Rc::new(NetworkShares),
            storage: PluginStorage::memory(),
            memo: Memo::new(),
            http_cache: HttpCache::new(),
            timer: Rc::new(ThreadTimer),
            cancel: CancelToken::default(),
            deadline: CALL_DEADLINE,
        }
    }

    /// Services that cannot go online (for tests): a plugin request panics, which confirms a path never goes online.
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

/// A timer for tests: a separate thread sleeps and then wakes the caller.
#[cfg(test)]
pub struct ThreadTimer;

#[cfg(test)]
impl Timer for ThreadTimer {
    fn sleep(&self, duration: Duration) -> SleepFuture {
        let (tx, rx) = futures::channel::oneshot::channel::<()>();
        std::thread::spawn(move || {
            std::thread::sleep(duration);
            let _ = tx.send(());
        });
        Box::pin(async move {
            let _ = rx.await;
        })
    }
}

/// Why a call was interrupted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// The UI cancelled this call.
    Cancelled,
    /// It ran past the deadline.
    Deadline,
}

/// One call's sandbox: the plugin id (which separates storage and log lines), the reachable hosts, the config items (already converted by type) and the external services.
pub struct Sandbox<'a> {
    pub plugin: &'a str,
    pub hosts: &'a [String],
    pub config: &'a [(String, Value)],
    pub services: Services,
}

/// The data kept in the runtime for the host functions to use.
#[derive(Clone)]
pub(super) struct Host {
    pub plugin: Rc<str>,
    pub allowed_hosts: Rc<[String]>,
    pub services: Services,
    /// When this call has to be over.
    pub deadline: Instant,
}

// SAFETY: Host holds no JS values, so it is unrelated to the 'js lifetime.
unsafe impl<'js> JsLifetime<'js> for Host {
    type Changed<'to> = Host;
}

impl Host {
    pub(super) fn new(sandbox: &Sandbox<'_>) -> Self {
        Self {
            plugin: sandbox.plugin.into(),
            allowed_hosts: sandbox.hosts.into(),
            services: sandbox.services.clone(),
            deadline: Instant::now() + sandbox.services.deadline,
        }
    }

    /// Whether it should stop now: cancelled or past the deadline.
    pub fn stopped(&self) -> Option<Stop> {
        if self.services.cancel.is_cancelled() {
            Some(Stop::Cancelled)
        } else if Instant::now() >= self.deadline {
            Some(Stop::Deadline)
        } else {
            None
        }
    }

    /// Waits for `work` to finish, giving it up on cancellation or at the deadline (dropping the request and the timer with it).
    pub async fn guarded<T>(&self, work: impl Future<Output = T>) -> Result<T, Stop> {
        if let Some(stop) = self.stopped() {
            return Err(stop);
        }
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        let mut work = pin!(work);
        let mut cancelled = pin!(self.services.cancel.cancelled());
        // The deadline is measured in real time (not through nsh's timers: a headless test's manual clock jumps straight to the next timer, which would reach the deadline at once)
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

/// The exception handed to the script after an interruption, code `CANCELLED` or `DEADLINE` (even when the script catches it, the next
/// instruction is interrupted too).
pub(super) fn stop_error(ctx: &Ctx<'_>, stop: Stop) -> rquickjs::Error {
    match stop {
        Stop::Cancelled => coded_error(ctx, &tr!("host.cancelled"), "CANCELLED", None),
        Stop::Deadline => coded_error(ctx, &tr!("host.deadline"), "DEADLINE", None),
    }
}

/// An `Error` for the script carrying a `code` and, for an HTTP status, the `status`: what plugins test, since the message is for
/// people and follows the app's language. The codes: `CANCELLED`, `DEADLINE`, `TIMEOUT`, `NETWORK`, `HTTP` (plugin-sdk's `HostError`).
pub(super) fn coded_error<'js>(
    ctx: &Ctx<'js>,
    message: &str,
    code: &str,
    status: Option<u16>,
) -> rquickjs::Error {
    let error = || -> rquickjs::Result<Exception<'js>> {
        let error = Exception::from_message(ctx.clone(), message)?;
        error.as_object().set("code", code)?;
        if let Some(status) = status {
            error.as_object().set("status", status)?;
        }
        Ok(error)
    };
    match error() {
        Ok(error) => error.throw(),
        Err(e) => e,
    }
}

/// Installs every global object on `ctx`.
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
    // Config items are read-only: freeze the object via native `Object.freeze` and define `globalThis.config`
    // as non-writable / non-configurable directly, avoiding `ctx.eval` JS parsing on every call.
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

/// Takes out the host data.
pub(super) fn host(ctx: &Ctx<'_>) -> rquickjs::Result<Host> {
    match ctx.userdata::<Host>() {
        Some(host) => Ok(host.clone()),
        None => Err(Exception::throw_internal(ctx, "the host is not set up")),
    }
}

/// A JS `Error` carrying a message for people (in the app's language).
/// A string for the script, or `null` when there is none: an `Option` would become `undefined`, while the documented contract (and the
/// SDK types, `string | null`) is `null`, so a plugin may check with `=== null`.
pub(super) fn string_or_null<'js>(
    ctx: &Ctx<'js>,
    value: Option<&str>,
) -> rquickjs::Result<rquickjs::Value<'js>> {
    match value {
        Some(text) => Ok(rquickjs::String::from_str(ctx.clone(), text)?.into_value()),
        None => Ok(rquickjs::Value::new_null(ctx.clone())),
    }
}

pub(super) fn js_error(ctx: &Ctx<'_>, message: impl AsRef<str>) -> rquickjs::Error {
    Exception::throw_message(ctx, message.as_ref())
}
