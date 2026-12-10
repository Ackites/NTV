//! Global `smb`: lists SMB 2/3 share directories asynchronously via `ntv_smb::list_async`.

use std::{future::Future, pin::Pin};

use ntv_smb::{Credentials, Entry, SmbAddress, SmbError};
use rquickjs::{
    Coerced, Ctx, Function, Object, Value as JsValue,
    function::{Async, Opt},
};
use serde::Serialize;

use super::{host, http::host_allowed, js_error, opt_str, plain_object, stop_error};
use crate::i18n::tr;

pub type ShareFuture = Pin<Box<dyn Future<Output = Result<Vec<Entry>, SmbError>>>>;

/// Lists an SMB directory (`NetworkShares` in production; fake in unit tests).
pub trait Shares {
    fn list(&self, address: SmbAddress, credentials: Credentials) -> ShareFuture;
}

pub struct NetworkShares;

impl Shares for NetworkShares {
    fn list(&self, address: SmbAddress, credentials: Credentials) -> ShareFuture {
        Box::pin(async move { ntv_smb::list_async(&address, &credentials).await })
    }
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let smb = Object::new(ctx.clone())?;
    smb.set("list", Function::new(ctx.clone(), Async(list))?)?;
    ctx.globals().set("smb", smb)
}

#[derive(Serialize)]
struct JsEntry {
    name: String,
    dir: bool,
    size: u64,
}

async fn list<'js>(
    ctx: Ctx<'js>,
    url: Coerced<String>,
    options: Opt<JsValue<'js>>,
) -> rquickjs::Result<JsValue<'js>> {
    let host = host(&ctx)?;
    let address = SmbAddress::parse(&url.0).map_err(|e| js_error(&ctx, e.to_string()))?;
    if !host_allowed(address.host(), &host.allowed_hosts) {
        return Err(js_error(&ctx, tr!("host.not_allowed", url = url.0.trim())));
    }
    let credentials = match options.0.and_then(plain_object) {
        Some(obj) => Credentials::new(
            &opt_str(&obj, "username").unwrap_or_default(),
            &opt_str(&obj, "password").unwrap_or_default(),
        ),
        None => Credentials::guest(),
    };
    let entries: Vec<JsEntry> = host
        .guarded(host.services.shares.list(address, credentials))
        .await
        .map_err(|stop| stop_error(&ctx, stop))?
        .map_err(|e| js_error(&ctx, e.to_string()))?
        .into_iter()
        .map(|e| JsEntry {
            name: e.name,
            dir: e.dir,
            size: e.size,
        })
        .collect();
    super::super::to_js(&ctx, &entries)
}
