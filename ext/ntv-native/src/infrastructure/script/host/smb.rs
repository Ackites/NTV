//! The global `smb`: listing directories in an SMB share (ntv-smb), used by playback source plugins such as "SMB share" when finding videos and scanning the library.
//!
//! | Function | Description |
//! |---|---|
//! | `list(url, { username?, password? }?)` | Lists the directory `smb://host[:port]/share/path`: `[{ name, dir, size }]`, sorted by name, without `.` and `..`, at most ten thousand entries; a guest without a user name |
//!
//! The host must be among the plugin's declared `@hosts` (the same rules as `http`). Reading files does not happen here: an episode writes an `smb://` URL and
//! an `Authorization: Basic` header and the player reads it itself (ntv-player's `SmbDataSource`).
//!
//! SMB is synchronous (blocking), so every listing runs on its own thread while the plugin thread only waits for the result; on cancellation or at the deadline it stops waiting
//! (that thread ends by itself within ntv-smb's timeout).

use std::{future::Future, pin::Pin};

use ntv_smb::{Credentials, Entry, SmbAddress, SmbError};
use rquickjs::{
    Coerced, Ctx, Function, Object, Value as JsValue,
    function::{Async, Opt},
};
use serde_json::{Value, json};

use super::{host, http::host_allowed, js_error, stop_error};
use crate::infrastructure::script::{from_js, to_js};

pub type ShareFuture = Pin<Box<dyn Future<Output = Result<Vec<Entry>, SmbError>>>>;

/// Lists an SMB directory: through ntv-smb in the app ([`NetworkShares`]) and with a fake in tests.
pub trait Shares {
    fn list(&self, address: SmbAddress, credentials: Credentials) -> ShareFuture;
}

/// Real SMB: a separate thread calls ntv-smb.
pub struct NetworkShares;

impl Shares for NetworkShares {
    fn list(&self, address: SmbAddress, credentials: Credentials) -> ShareFuture {
        let (tx, rx) = futures::channel::oneshot::channel();
        let spawned = std::thread::Builder::new()
            .name("ntv-smb-list".to_owned())
            .spawn(move || {
                let _ = tx.send(ntv_smb::list(&address, &credentials));
            });
        Box::pin(async move {
            if let Err(e) = spawned {
                return Err(SmbError::Other(format!("开不了线程：{e}")));
            }
            rx.await
                .unwrap_or_else(|_| Err(SmbError::Other("列目录的线程意外结束".to_owned())))
        })
    }
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let smb = Object::new(ctx.clone())?;
    smb.set("list", Function::new(ctx.clone(), Async(list))?)?;
    ctx.globals().set("smb", smb)
}

/// `smb.list(url, { username?, password? }?)`.
async fn list<'js>(
    ctx: Ctx<'js>,
    url: Coerced<String>,
    options: Opt<JsValue<'js>>,
) -> rquickjs::Result<JsValue<'js>> {
    let host = host(&ctx)?;
    let address = SmbAddress::parse(&url.0).map_err(|e| js_error(&ctx, e.to_string()))?;
    if !host_allowed(address.host(), &host.allowed_hosts) {
        return Err(js_error(
            &ctx,
            format!("不允许访问 {}：不在插件声明的域名内", url.0.trim()),
        ));
    }
    let credentials = match options.0.map(|v| from_js(&ctx, v)) {
        Some(Ok(Value::Object(map))) => {
            let text = |key: &str| {
                map.get(key)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            Credentials::new(&text("username"), &text("password"))
        }
        _ => Credentials::guest(),
    };
    let entries = host
        .guarded(host.services.shares.list(address, credentials))
        .await
        .map_err(|stop| stop_error(&ctx, stop))?
        .map_err(|e| js_error(&ctx, e.to_string()))?;
    let value: Vec<Value> = entries
        .into_iter()
        .map(|e| json!({ "name": e.name, "dir": e.dir, "size": e.size }))
        .collect();
    to_js(&ctx, &Value::Array(value))
}
