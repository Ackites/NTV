//! The capabilities the host gives plugin scripts (global objects), installed whenever a call creates an environment:
//!
//! | Global | Capability | Module |
//! |---|---|---|
//! | `http` | `get(url, headers?)` for text; `request({ method, url, headers, body, redirect, responseType })` for any request | [`http`] |
//! | `util` | Base64, hashes and HMAC, XML parsing, URL joining, waiting | [`util`] |
//! | `storage` | The plugin's own persistent key-values (a login state, a cache) | [`storage`] |
//! | `console` | Logging (`log` / `info` / `warn` / `error`) into the app log | [`console`] |
//!

pub mod console;
pub mod http;
mod json;
pub mod storage;
pub mod util;

use std::rc::Rc;

use boa_engine::{
    Context, JsNativeError, JsResult, JsString, js_string, object::ObjectInitializer,
    property::Attribute,
};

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

pub struct Sandbox<'a> {
    pub plugin: &'a str,
    pub hosts: &'a [String],
    pub config: &'a [(String, String)],
    pub services: Services,
}

#[derive(Clone)]
pub(super) struct Host {
    pub plugin: Rc<str>,
    pub allowed_hosts: Rc<[String]>,
    pub services: Services,
}

pub(super) fn install(context: &mut Context, sandbox: &Sandbox<'_>) -> JsResult<()> {
    let mut config = ObjectInitializer::new(context);
    for (name, value) in sandbox.config {
        config.property(
            JsString::from(name.as_str()),
            JsString::from(value.as_str()),
            Attribute::READONLY | Attribute::ENUMERABLE,
        );
    }
    let config = config.build();
    config.set_integrity_level(boa_engine::object::IntegrityLevel::Frozen, context)?;
    context.register_global_property(js_string!("config"), config, Attribute::READONLY)?;

    context.insert_data(Host {
        plugin: sandbox.plugin.into(),
        allowed_hosts: sandbox.hosts.into(),
        services: sandbox.services.clone(),
    });
    json::install(context)?;
    http::install(context)?;
    util::install(context)?;
    storage::install(context)?;
    console::install(context)
}

/// Takes out the host data.
pub(super) fn host(context: &Context) -> JsResult<Host> {
    context
        .get_data::<Host>()
        .cloned()
        .ok_or_else(|| JsNativeError::error().with_message("宿主未初始化").into())
}

pub(super) fn string_arg(
    args: &[boa_engine::JsValue],
    index: usize,
    context: &mut Context,
) -> JsResult<String> {
    match args.get(index) {
        Some(value) if !value.is_undefined() => {
            Ok(value.to_string(context)?.to_std_string_escaped())
        }
        _ => Ok(String::new()),
    }
}

pub(super) fn js_error(message: impl Into<String>) -> boa_engine::JsError {
    JsNativeError::error().with_message(message.into()).into()
}
