//! Global `cache`: per-plugin, per-language in-memory TTL cache shared across plugin calls.

use std::sync::{Arc, Mutex};

use rquickjs::{Coerced, Ctx, Exception, Function, Object, Value as JsValue};

use super::{
    host, js_error, string_or_null,
    ttl_cache::{TtlCache, ttl_of},
};
use crate::i18n::tr;

const BUDGET: usize = 8 * 1024 * 1024;
const MAX_ENTRY: usize = 1024 * 1024;
const ENTRY_BYTES: usize = 256;

#[derive(Clone, PartialEq, Eq, Hash)]
struct MemoKey(Arc<str>, u8, String);

type Entries = TtlCache<MemoKey, Arc<str>>;

/// Shared in-memory cache store (`Clone` bumps an `Arc` refcount).
#[derive(Clone)]
pub struct Memo(Arc<Mutex<Entries>>);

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
    let lookup = MemoKey(host.plugin.clone(), ntv_i18n::language() as u8, key.0);
    let value = host.services.memo.with(|m| m.get(&lookup));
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
    let size = ENTRY_BYTES + host.plugin.len() + key.0.len() + value.len();
    let entry_key = MemoKey(host.plugin.clone(), ntv_i18n::language() as u8, key.0);
    host.services
        .memo
        .with(|m| m.put(entry_key, value.into(), size, ttl));
    Ok(())
}

fn remove(ctx: Ctx<'_>, key: Coerced<String>) -> rquickjs::Result<()> {
    let host = host(&ctx)?;
    let lookup = MemoKey(host.plugin.clone(), ntv_i18n::language() as u8, key.0);
    host.services.memo.with(|m| m.remove(&lookup));
    Ok(())
}
