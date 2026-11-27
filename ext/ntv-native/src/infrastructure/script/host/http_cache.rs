//! The plugin HTTP response cache: a response is only cached when the plugin writes `cache: seconds` on the request (`http.get(url, headers, { cache: 600 })`,
//! `http.request({ ..., cache: 600 })`), and an identical request within that window uses the previous response without going online.
//!
//! - Only 2xx responses are cached; they are isolated per plugin (the plugin id is part of the key), so plugins cannot see each other's cache;
//! - The key is the plugin, method, URL, headers (sorted), body and whether redirects are followed: any difference means no hit;
//!

use std::{
    cell::RefCell,
    collections::VecDeque,
    time::{Duration, Instant},
};

use crate::infrastructure::http::{Reply, Request};

/// The total limit of the cache (body bytes).
const BUDGET: usize = 16 * 1024 * 1024;
/// A single response larger than this is not cached.
const MAX_ENTRY: usize = 2 * 1024 * 1024;
/// The time to live is at most a day.
pub const MAX_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// The cache key of one request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Key {
    plugin: String,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<Vec<u8>>,
    follow: bool,
}

impl Key {
    pub fn new(plugin: &str, request: &Request, follow: bool) -> Self {
        let mut headers: Vec<(String, String)> = request
            .headers
            .iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
            .collect();
        headers.sort();
        Self {
            plugin: plugin.to_owned(),
            method: request.method.clone(),
            url: request.url.clone(),
            headers,
            body: request.body.clone(),
            follow,
        }
    }
}

struct Entry {
    key: Key,
    reply: Reply,
    url: String,
    expires: Instant,
}

#[derive(Default)]
struct Cache {
    entries: VecDeque<Entry>,
    bytes: usize,
}

thread_local! {
    static CACHE: RefCell<Cache> = RefCell::default();
}

pub fn get(key: &Key) -> Option<(Reply, String)> {
    CACHE.with_borrow_mut(|cache| {
        let index = cache.entries.iter().position(|e| e.key == *key)?;
        let entry = cache.entries.remove(index)?;
        if entry.expires <= Instant::now() {
            cache.bytes -= entry.reply.body.len();
            return None;
        }
        let hit = (entry.reply.clone(), entry.url.clone());
        cache.entries.push_back(entry);
        Some(hit)
    })
}

/// Caches a response for `ttl` (capped at [`MAX_TTL`]); a non-2xx or an oversized body is not cached.
pub fn put(key: Key, reply: &Reply, url: &str, ttl: Duration) {
    let size = reply.body.len();
    if !(200..300).contains(&reply.status) || size > MAX_ENTRY || ttl.is_zero() {
        return;
    }
    CACHE.with_borrow_mut(|cache| {
        if let Some(index) = cache.entries.iter().position(|e| e.key == key)
            && let Some(old) = cache.entries.remove(index)
        {
            cache.bytes -= old.reply.body.len();
        }
        while cache.bytes + size > BUDGET {
            let Some(oldest) = cache.entries.pop_front() else {
                break;
            };
            cache.bytes -= oldest.reply.body.len();
        }
        cache.bytes += size;
        cache.entries.push_back(Entry {
            key,
            reply: reply.clone(),
            url: url.to_owned(),
            expires: Instant::now() + ttl.min(MAX_TTL),
        });
    });
}

pub fn ttl_of(seconds: Option<f64>) -> Option<Duration> {
    let seconds = seconds.filter(|s| s.is_finite() && *s > 0.0)?;
    Some(Duration::from_secs_f64(seconds).min(MAX_TTL))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(status: u16, body: &[u8]) -> Reply {
        Reply {
            status,
            headers: Vec::new(),
            body: body.to_vec(),
        }
    }

    fn key(plugin: &str, url: &str) -> Key {
        Key::new(
            plugin,
            &Request::get(url, vec![("X-A".to_owned(), "1".to_owned())]),
            true,
        )
    }

    #[test]
    fn 命中_过期_按插件隔开() {
        let k = key("a", "https://x.com/1");
        put(
            k.clone(),
            &reply(200, b"ok"),
            "https://x.com/1",
            Duration::from_secs(60),
        );
        assert_eq!(get(&k).map(|(r, _)| r.body), Some(b"ok".to_vec()));
        assert!(get(&key("b", "https://x.com/1")).is_none());
        // Different headers do not hit (a difference in name case does not count)
        let other = Key::new(
            "a",
            &Request::get("https://x.com/1", vec![("x-a".to_owned(), "2".to_owned())]),
            true,
        );
        assert!(get(&other).is_none());
        let same = Key::new(
            "a",
            &Request::get("https://x.com/1", vec![("x-a".to_owned(), "1".to_owned())]),
            true,
        );
        assert!(get(&same).is_some());
        // Expired
        let short = key("a", "https://x.com/2");
        put(
            short.clone(),
            &reply(200, b"x"),
            "u",
            Duration::from_millis(1),
        );
        std::thread::sleep(Duration::from_millis(5));
        assert!(get(&short).is_none());
    }

    #[test]
    fn 只缓存_2xx_且不超过单个上限() {
        let k = key("c", "https://x.com/404");
        put(k.clone(), &reply(404, b"no"), "u", Duration::from_secs(60));
        assert!(get(&k).is_none());
        let big = key("c", "https://x.com/big");
        put(
            big.clone(),
            &reply(200, &vec![0; MAX_ENTRY + 1]),
            "u",
            Duration::from_secs(60),
        );
        assert!(get(&big).is_none());
        assert_eq!(ttl_of(Some(0.0)), None);
        assert_eq!(ttl_of(Some(-1.0)), None);
        assert_eq!(ttl_of(Some(1e9)), Some(MAX_TTL));
    }

    #[test]
    fn 超出总量时丢最久没用的() {
        let chunk = vec![0u8; MAX_ENTRY];
        let keys: Vec<Key> = (0..BUDGET / MAX_ENTRY + 1)
            .map(|i| key("d", &format!("https://x.com/{i}")))
            .collect();
        for k in &keys {
            put(k.clone(), &reply(200, &chunk), "u", Duration::from_secs(60));
        }
        assert!(get(&keys[0]).is_none());
        assert!(get(keys.last().unwrap()).is_some());
    }
}
