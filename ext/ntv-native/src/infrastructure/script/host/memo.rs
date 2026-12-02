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
//! It is isolated per plugin and per language the app shows (both are part of the key), since what a plugin computes (titles, section names)
//! can be in that language. An entry may be evicted at any time, so a plugin has to be able to fetch its data without a hit.
//!
//! The store ([`Memo`]) is passed in through the host services: one instance shared by the plugin thread pool in the app and a new one per test (tests never affect each other).

use std::sync::{Arc, Mutex};

use rquickjs::{Coerced, Ctx, Exception, Function, Object, Value as JsValue};

use super::{
    host, js_error, string_or_null,
    ttl_cache::{TtlCache, ttl_of},
};
use crate::i18n::tr;

/// The limit across all plugins (the bytes of keys and values).
const BUDGET: usize = 8 * 1024 * 1024;
/// The limit of one item.
const MAX_ENTRY: usize = 1024 * 1024;
/// The memory one item takes besides the bytes of its plugin id, key and value (its table slot, the strings and the shared value): counted so
/// [`BUDGET`] bounds the real memory. By their bytes alone a plugin storing millions of one-byte items would hold hundreds of MB.
const ENTRY_BYTES: usize = 256;

/// The in-memory cache store: (scope, key) → value (shared, so taking it copies nothing). A clone is only one more reference.
#[derive(Clone)]
pub struct Memo(Arc<Mutex<Entries>>);

/// (scope: the plugin id and the language, key) → value.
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

/// What isolates a plugin's entries: its id and the language the app shows.
fn scope(plugin: &str) -> String {
    format!("{plugin}{}", ntv_i18n::language().code())
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let cache = Object::new(ctx.clone())?;
    cache.set("get", Function::new(ctx.clone(), get)?)?;
    cache.set("set", Function::new(ctx.clone(), set)?)?;
    cache.set("remove", Function::new(ctx.clone(), remove)?)?;
    ctx.globals().set("cache", cache)
}

fn get<'js>(ctx: Ctx<'js>, key: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    let host = host(&ctx)?;
    let value = host
        .services
        .memo
        .with(|memo| memo.get(&(scope(&host.plugin), key.0)));
    string_or_null(&ctx, value.as_deref())
}

fn set<'js>(
    ctx: Ctx<'js>,
    key: Coerced<String>,
    value: JsValue<'js>,
    seconds: Coerced<f64>,
) -> rquickjs::Result<()> {
    let Some(value) = value.as_string().map(|s| s.to_string()).transpose()? else {
        return Err(Exception::throw_type(&ctx, &tr!("host.cache_value")));
    };
    let Some(ttl) = ttl_of(seconds.0) else {
        return Err(js_error(&ctx, tr!("host.cache_ttl")));
    };
    let host = host(&ctx)?;
    let scope = scope(&host.plugin);
    let size = ENTRY_BYTES + scope.len() + key.0.len() + value.len();
    host.services
        .memo
        .with(|memo| memo.put((scope, key.0), value.into(), size, ttl));
    Ok(())
}

fn remove(ctx: Ctx<'_>, key: Coerced<String>) -> rquickjs::Result<()> {
    let host = host(&ctx)?;
    host.services
        .memo
        .with(|memo| memo.remove(&(scope(&host.plugin), key.0)));
    Ok(())
}
