//! The global `cache`: the plugin's in-memory cache with a time to live, shared across calls and plugin threads and empty after the app restarts.
//!
//! | Function | Description |
//! |---|---|
//! | `cache.get(key)` | The value (a string) while it is valid, `null` when absent or expired |
//! | `cache.set(key, value, seconds)` | Stores a string for `seconds` (at most a day); not stored when it does not fit (an item over [`MAX_ENTRY`]) |
//! | `cache.remove(key)` | Removes it |
//!
//! Isolated per plugin id and active UI language via a structured key (`(plugin, lang, key)`),
//! supporting zero-allocation lookups via `Borrow<dyn MemoLookup>`.

use std::{
    borrow::Borrow,
    hash::{Hash, Hasher},
    sync::{Arc, Mutex},
};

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
/// Per-entry fixed metadata overhead counted toward [`BUDGET`].
const ENTRY_BYTES: usize = 256;

/// Trait object enabling zero-allocation `HashMap` lookups against owned [`MemoKey`] entries.
trait MemoLookup {
    fn parts(&self) -> (&str, u8, &str);
}

impl PartialEq for dyn MemoLookup + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.parts() == other.parts()
    }
}

impl Eq for dyn MemoLookup + '_ {}

impl Hash for dyn MemoLookup + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

#[derive(Clone, Eq)]
struct MemoKey {
    plugin: Box<str>,
    lang: u8,
    key: Box<str>,
}

impl PartialEq for MemoKey {
    fn eq(&self, other: &Self) -> bool {
        self.parts() == other.parts()
    }
}

impl Hash for MemoKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

impl MemoLookup for MemoKey {
    #[inline]
    fn parts(&self) -> (&str, u8, &str) {
        (&self.plugin, self.lang, &self.key)
    }
}

impl<'a> Borrow<dyn MemoLookup + 'a> for MemoKey {
    #[inline]
    fn borrow(&self) -> &(dyn MemoLookup + 'a) {
        self
    }
}

struct MemoKeyRef<'a>(&'a str, u8, &'a str);

impl MemoLookup for MemoKeyRef<'_> {
    #[inline]
    fn parts(&self) -> (&str, u8, &str) {
        (self.0, self.1, self.2)
    }
}

/// The in-memory cache store: (plugin, lang, key) → value (shared, so taking it copies nothing).
#[derive(Clone)]
pub struct Memo(Arc<Mutex<Entries>>);

type Entries = TtlCache<MemoKey, Arc<str>>;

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

fn get<'js>(ctx: Ctx<'js>, key: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    let host = host(&ctx)?;
    let lang = ntv_i18n::language() as u8;
    let lookup = MemoKeyRef(&host.plugin, lang, &key.0);
    let value = host
        .services
        .memo
        .with(|memo| memo.get(&lookup as &dyn MemoLookup));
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
    let lang = ntv_i18n::language() as u8;
    let size = ENTRY_BYTES + host.plugin.len() + key.0.len() + value.len();
    let entry_key = MemoKey {
        plugin: Box::from(host.plugin.as_ref()),
        lang,
        key: key.0.into_boxed_str(),
    };
    host.services
        .memo
        .with(|memo| memo.put(entry_key, value.into(), size, ttl));
    Ok(())
}

fn remove(ctx: Ctx<'_>, key: Coerced<String>) -> rquickjs::Result<()> {
    let host = host(&ctx)?;
    let lang = ntv_i18n::language() as u8;
    let lookup = MemoKeyRef(&host.plugin, lang, &key.0);
    host.services
        .memo
        .with(|memo| memo.remove(&lookup as &dyn MemoLookup));
    Ok(())
}
