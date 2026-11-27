//! The capabilities the host gives plugin scripts (global objects), installed whenever a call creates an environment:
//!
//! | Global | Capability | Module |
//! |---|---|---|
//! | `http` | `get(url, headers?)` for text; `request({ method, url, headers, body, redirect, responseType })` for any request | [`http`] |
//! | `util` | Base64, hashes and HMAC, XML parsing, URL joining, waiting | [`util`] |
//! | `storage` | The plugin's own persistent key-values (a login state, a cache) | [`storage`] |
//! | `console` | Logging (`log` / `info` / `warn` / `error`) into the app log | [`console`] |
//! | `config` | The config items the user filled in (read-only, only the declared ones, given by type: switches as booleans) | this file |
//!

pub mod console;
pub mod http;
pub mod storage;
pub mod util;

use std::rc::Rc;

use rquickjs::{Ctx, Exception, JsLifetime, Object};
use serde_json::Value;

pub use http::{FetchFuture, Fetcher, allowed_url};
pub use storage::PluginStorage;

#[derive(Clone)]
pub struct Services {
    pub fetcher: Rc<dyn Fetcher>,
    pub storage: Rc<dyn PluginStorage>,
}

impl Services {
    #[cfg(test)]
    pub fn with_fetcher(fetcher: Rc<dyn Fetcher>) -> Self {
        Self {
            fetcher,
            storage: Rc::new(storage::MemoryStorage::default()),
        }
    }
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
        }
    }
}

/// Installs every global object on `ctx`.
pub(super) fn install<'js>(
    ctx: &Ctx<'js>,
    host: Host,
    config: &[(String, Value)],
) -> rquickjs::Result<()> {
    if ctx.store_userdata(host).is_err() {
        return Err(Exception::throw_internal(ctx, "宿主数据已安装"));
    }
    let values = Object::new(ctx.clone())?;
    for (name, value) in config {
        values.set(name.as_str(), super::to_js(ctx, value)?)?;
    }
    ctx.globals().set("config", values)?;
    // Config items are read-only: the object is frozen and the global name cannot be reassigned either (a module is in strict mode, so that throws a TypeError)
    ctx.eval::<(), _>(
        "Object.freeze(globalThis.config); Object.defineProperty(globalThis, 'config', { writable: false, configurable: false });",
    )?;
    http::install(ctx)?;
    util::install(ctx)?;
    storage::install(ctx)?;
    console::install(ctx)
}

/// Takes out the host data.
pub(super) fn host(ctx: &Ctx<'_>) -> rquickjs::Result<Host> {
    match ctx.userdata::<Host>() {
        Some(host) => Ok(host.clone()),
        None => Err(Exception::throw_internal(ctx, "宿主未初始化")),
    }
}

/// A JS `Error` carrying a Chinese message.
pub(super) fn js_error(ctx: &Ctx<'_>, message: impl AsRef<str>) -> rquickjs::Error {
    Exception::throw_message(ctx, message.as_ref())
}
