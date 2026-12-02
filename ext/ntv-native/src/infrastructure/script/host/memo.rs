//! The global `cache`: the plugin's in-memory cache with a time to live, shared across calls and plugin threads and empty after the app restarts.
//!
//! | Function | Description |
//! |---|---|
//! | `cache.get(key)` | The value (a string) while it is valid, `null` when absent or expired |
//! | `cache.set(key, value, seconds)` | Stores a string for `seconds` (at most a day); not stored when it does not fit (an item over [`MAX_ENTRY`]) |
//! | `cache.remove(key)` | Removes it |
//!
//! The division of labour with `storage`: `storage` goes to disk, survives restarts and gives each plugin 256 KB, which suits a login token; `cache` lives in memory only,
//! shares [`BUDGET`] across all plugins, drops the least recently used first and never touches the disk, which suits "a result just computed": the search results of Apple CMS
//! already carry every video's lines, so storing them in `cache` saves the `detail` that follows from requesting again.
//! It is isolated per plugin (the plugin id is part of the key). An entry may be evicted at any time, so a plugin has to be able to fetch its data without a hit.
//!
//! The store ([`Memo`]) is passed in through the host services: one instance shared by the plugin thread pool in the app and a new one per test (tests never affect each other).

use std::sync::{Arc, Mutex};

use rquickjs::{Coerced, Ctx, Exception, Function, Object, Value as JsValue};

use super::{
    host, js_error,
    ttl_cache::{TtlCache, ttl_of},
};

/// The limit across all plugins (the bytes of keys and values).
const BUDGET: usize = 8 * 1024 * 1024;
/// The limit of one item.
const MAX_ENTRY: usize = 1024 * 1024;
/// The memory one item takes besides the bytes of its plugin id, key and value (its table slot, the strings and the shared value): counted so
/// [`BUDGET`] bounds the real memory. By their bytes alone a plugin storing millions of one-byte items would hold hundreds of MB.
const ENTRY_BYTES: usize = 256;

/// The in-memory cache store: (plugin id, key) → value (shared, so taking it copies nothing). A clone is only one more reference.
#[derive(Clone)]
pub struct Memo(Arc<Mutex<Entries>>);

/// (plugin id, key) → value.
type Entries = TtlCache<(String, String), Arc<str>>;

impl Memo {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(TtlCache::new(BUDGET, MAX_ENTRY))))
    }

    fn with<T>(&self, f: impl FnOnce(&mut Entries) -> T) -> T {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

impl Default for Memo {
    fn default() -> Self {
        Self::new()
    }
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let cache = Object::new(ctx.clone())?;
    cache.set("get", Function::new(ctx.clone(), get)?)?;
    cache.set("set", Function::new(ctx.clone(), set)?)?;
    cache.set("remove", Function::new(ctx.clone(), remove)?)?;
    ctx.globals().set("cache", cache)
}

fn get<'js>(
    ctx: Ctx<'js>,
    key: Coerced<String>,
) -> rquickjs::Result<Option<rquickjs::String<'js>>> {
    let host = host(&ctx)?;
    let value = host
        .services
        .memo
        .with(|memo| memo.get(&(host.plugin.to_string(), key.0)));
    value
        .map(|v| rquickjs::String::from_str(ctx.clone(), &v))
        .transpose()
}

fn set<'js>(
    ctx: Ctx<'js>,
    key: Coerced<String>,
    value: JsValue<'js>,
    seconds: Coerced<f64>,
) -> rquickjs::Result<()> {
    let Some(value) = value.as_string().map(|s| s.to_string()).transpose()? else {
        return Err(Exception::throw_type(
            &ctx,
            "cache.set 的值应为字符串（对象请先 JSON.stringify）",
        ));
    };
    let Some(ttl) = ttl_of(seconds.0) else {
        return Err(js_error(&ctx, "cache.set 的有效期应为正数（秒）"));
    };
    let host = host(&ctx)?;
    let size = ENTRY_BYTES + host.plugin.len() + key.0.len() + value.len();
    host.services
        .memo
        .with(|memo| memo.put((host.plugin.to_string(), key.0), value.into(), size, ttl));
    Ok(())
}

fn remove(ctx: Ctx<'_>, key: Coerced<String>) -> rquickjs::Result<()> {
    let host = host(&ctx)?;
    host.services
        .memo
        .with(|memo| memo.remove(&(host.plugin.to_string(), key.0)));
    Ok(())
}
