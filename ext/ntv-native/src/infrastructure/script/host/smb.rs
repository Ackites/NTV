//! The global `smb`: listing directories in an SMB share (ntv-smb), used by playback source plugins such as "SMB share" when finding videos and scanning the library.
//!
//! | Function | Description |
//! |---|---|
//! | `list(url, { username?, password? }?)` | Lists the directory `smb://host[:port]/share/path`: `[{ name, dir, size }]`, sorted by name, without `.` and `..`, at most ten thousand entries; a guest without a user name |
//!
//! The host must be among the plugin's declared `@hosts` (the same rules as `http`). Listings run
//! asynchronously via `ntv_smb::list_async` (polled directly on the worker's `LocalPool` via `smb2`'s
//! `smol` reactor, spawning zero OS threads and cancelling cleanly on drop).

use std::{future::Future, pin::Pin};

use ntv_smb::{Credentials, Entry, SmbAddress, SmbError};
use rquickjs::{
    Array, Atom, Coerced, Ctx, Function, Object, Value as JsValue,
    function::{Async, Opt},
};

use super::{host, http::host_allowed, js_error, stop_error};
use crate::i18n::tr;

pub type ShareFuture = Pin<Box<dyn Future<Output = Result<Vec<Entry>, SmbError>>>>;

/// Lists an SMB directory: through ntv-smb in the app ([`NetworkShares`]) and with a fake in tests.
pub trait Shares {
    fn list(&self, address: SmbAddress, credentials: Credentials) -> ShareFuture;
}

/// Real SMB: polls `ntv_smb::list_async` directly on the worker executor (zero OS threads spawned).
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

fn opt_str(obj: &Object<'_>, key: &str) -> String {
    obj.get::<_, JsValue>(key)
        .ok()
        .and_then(JsValue::into_string)
        .and_then(|s| s.to_cstring().ok())
        .map(|c| c.as_str().to_owned())
        .unwrap_or_default()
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
        return Err(js_error(&ctx, tr!("host.not_allowed", url = url.0.trim())));
    }
    let credentials = match options
        .0
        .and_then(JsValue::into_object)
        .filter(|o| !o.is_array())
    {
        Some(obj) => Credentials::new(&opt_str(&obj, "username"), &opt_str(&obj, "password")),
        None => Credentials::guest(),
    };
    let entries = host
        .guarded(host.services.shares.list(address, credentials))
        .await
        .map_err(|stop| stop_error(&ctx, stop))?
        .map_err(|e| js_error(&ctx, e.to_string()))?;

    // Build the JS entry array directly with pre-interned Atoms (zero JSON roundtrip).
    let a_name = Atom::from_str(ctx.clone(), "name")?;
    let a_dir = Atom::from_str(ctx.clone(), "dir")?;
    let a_size = Atom::from_str(ctx.clone(), "size")?;
    let out = Array::new(ctx.clone())?;
    for (i, e) in entries.into_iter().enumerate() {
        let obj = Object::new(ctx.clone())?;
        obj.set(a_name.clone(), e.name)?;
        obj.set(a_dir.clone(), e.dir)?;
        if let Ok(small) = i32::try_from(e.size) {
            obj.set(a_size.clone(), small)?;
        } else {
            obj.set(a_size.clone(), e.size as f64)?;
        }
        out.set(i, obj)?;
    }
    Ok(out.into_value())
}
