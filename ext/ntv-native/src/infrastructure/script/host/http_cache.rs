//! The plugin HTTP response cache: a response is only cached when the plugin writes `cache: seconds` on the request (`http.get(url, headers, { cache: 600 })`,
//! `http.request({ ..., cache: 600 })`), and an identical request within that window uses the previous response without going online.
//!
//! - Scoped per [`HttpCache`] instance (shared across all plugin worker threads in the app, fresh per unit test so parallel tests never collide);
//! - Only 2xx responses are cached; isolated per plugin id;
//! - Lazily caches the charset-decoded UTF-8 text (`Arc<str>`) on [`CachedResponse`] so cache hits skip redundant body decoding;
//! - Deduplicates identical in-flight requests via [`HttpCache::join`] (single-flight).

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::Duration,
};

use futures::channel::oneshot;

use super::ttl_cache::{MAX_TTL, TtlCache};
use crate::infrastructure::{
    charset,
    http::{Reply, Request},
};

/// The total limit of the cache (body bytes).
const BUDGET: usize = 16 * 1024 * 1024;
/// A single response larger than this is not cached.
const MAX_ENTRY: usize = 2 * 1024 * 1024;

/// The cache key of one request.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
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
        let headers = if request.headers.is_empty() {
            Vec::new()
        } else {
            let mut h: Vec<(String, String)> = request
                .headers
                .iter()
                .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
                .collect();
            h.sort();
            h
        };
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

/// A cached HTTP response along with its final URL and lazily decoded UTF-8 body text.
pub struct CachedResponse {
    pub reply: Reply,
    pub url: String,
    decoded: OnceLock<Arc<str>>,
}

impl CachedResponse {
    pub fn new(reply: Reply, url: String) -> Self {
        Self {
            reply,
            url,
            decoded: OnceLock::new(),
        }
    }

    /// Returns the charset-decoded text, decoding once and reusing the shared `Arc<str>` on every subsequent hit.
    pub fn text(&self) -> &str {
        self.decoded
            .get_or_init(|| {
                let text = charset::decode(&self.reply.body, self.reply.header("content-type"));
                Arc::from(text)
            })
            .as_ref()
    }
}

/// A shared response hit (zero-copy across concurrent waiters and cache hits).
pub type Hit = Arc<CachedResponse>;

struct Inner {
    cache: Mutex<TtlCache<Key, Hit>>,
    in_flight: Mutex<HashMap<Key, Vec<oneshot::Sender<Hit>>>>,
}

/// Shared HTTP response cache and single-flight coordinator (`Clone` is a cheap `Arc` increment).
#[derive(Clone)]
pub struct HttpCache(Arc<Inner>);

impl HttpCache {
    pub fn new() -> Self {
        Self(Arc::new(Inner {
            cache: Mutex::new(TtlCache::new(BUDGET, MAX_ENTRY)),
            in_flight: Mutex::default(),
        }))
    }

    fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
        mutex.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The cache entry while it is valid; `None` when absent or expired.
    pub fn get(&self, key: &Key) -> Option<Hit> {
        Self::lock(&self.0.cache).get(key)
    }

    /// Caches a response for `ttl` (capped at [`MAX_TTL`]); a non-2xx or an oversized body is not cached.
    pub fn put(&self, key: Key, hit: &Hit, ttl: Duration) {
        if !(200..300).contains(&hit.reply.status) {
            return;
        }
        Self::lock(&self.0.cache).put(key, hit.clone(), hit.reply.body.len(), ttl.min(MAX_TTL));
    }

    /// Joins this request: leads when nobody else is requesting, otherwise waits for the leader's result.
    pub fn join(&self, key: &Key) -> Turn {
        let mut in_flight = Self::lock(&self.0.in_flight);
        match in_flight.get_mut(key) {
            Some(waiting) => {
                let (tx, rx) = oneshot::channel();
                waiting.push(tx);
                Turn::Follower(rx)
            }
            None => {
                in_flight.insert(key.clone(), Vec::new());
                Turn::Leader(Leader {
                    cache: self.clone(),
                    key: Some(key.clone()),
                })
            }
        }
    }
}

impl Default for HttpCache {
    fn default() -> Self {
        Self::new()
    }
}

/// The role of one cacheable request: request it as the leader or wait for someone else's result.
pub enum Turn {
    /// You request it: call [`Leader::finish`] on success; dropping it when giving up midway (cancellation, failure) makes the waiters start over.
    Leader(Leader),
    /// Someone is already requesting the same thing: wait for it (`Canceled` means the leader gave up and you start over).
    Follower(oneshot::Receiver<Hit>),
}

/// The leader's token: dropping it withdraws the request from "in flight".
pub struct Leader {
    cache: HttpCache,
    key: Option<Key>,
}

impl Leader {
    /// The request finished: cache it (by the rules) and hand it to the waiters.
    pub fn finish(mut self, hit: &Hit, ttl: Duration) {
        let Some(key) = self.key.take() else {
            return;
        };
        // Cached before withdrawing, so a later one either waits for the result or hits the cache and never sends again
        self.cache.put(key.clone(), hit, ttl);
        let waiting = HttpCache::lock(&self.cache.0.in_flight)
            .remove(&key)
            .unwrap_or_default();
        for waiter in waiting {
            let _ = waiter.send(hit.clone());
        }
    }
}

impl Drop for Leader {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            // The sender is dropped with it, so the waiters get `Canceled` and start over
            HttpCache::lock(&self.cache.0.in_flight).remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(status: u16, body: &[u8]) -> Hit {
        Arc::new(CachedResponse::new(
            Reply {
                status,
                headers: Vec::new(),
                body: body.to_vec(),
            },
            "u".to_owned(),
        ))
    }

    fn key(plugin: &str, url: &str) -> Key {
        Key::new(
            plugin,
            &Request::get(url, vec![("X-A".to_owned(), "1".to_owned())]),
            true,
        )
    }

    const MINUTE: Duration = Duration::from_secs(60);

    #[test]
    fn hits_expiry_and_plugin_isolation() {
        let cache = HttpCache::new();
        let k = key("a", "https://x.com/1");
        cache.put(k.clone(), &hit(200, b"ok"), MINUTE);
        assert_eq!(
            cache.get(&k).map(|h| h.reply.body.clone()),
            Some(b"ok".to_vec())
        );
        assert_eq!(cache.get(&k).unwrap().text(), "ok");
        assert!(cache.get(&key("b", "https://x.com/1")).is_none());
        // Different headers do not hit (a difference in name case does not count)
        let other = Key::new(
            "a",
            &Request::get("https://x.com/1", vec![("x-a".to_owned(), "2".to_owned())]),
            true,
        );
        assert!(cache.get(&other).is_none());
        let same = Key::new(
            "a",
            &Request::get("https://x.com/1", vec![("x-a".to_owned(), "1".to_owned())]),
            true,
        );
        assert!(cache.get(&same).is_some());
        // Expired
        let short = key("a", "https://x.com/2");
        cache.put(short.clone(), &hit(200, b"x"), Duration::from_millis(1));
        std::thread::sleep(Duration::from_millis(5));
        assert!(cache.get(&short).is_none());
    }

    #[test]
    fn caches_only_2xx_within_entry_limit() {
        let cache = HttpCache::new();
        let k = key("c", "https://x.com/404");
        cache.put(k.clone(), &hit(404, b"no"), MINUTE);
        assert!(cache.get(&k).is_none());
        let big = key("c", "https://x.com/big");
        cache.put(big.clone(), &hit(200, &vec![0; MAX_ENTRY + 1]), MINUTE);
        assert!(cache.get(&big).is_none());
    }

    #[test]
    fn concurrent_identical_requests_are_joined() {
        let cache = HttpCache::new();
        let k = key("sf", "https://x.com/dir");
        let Turn::Leader(leader) = cache.join(&k) else {
            panic!("第一个应当领头");
        };
        let Turn::Follower(mut waiting) = cache.join(&k) else {
            panic!("第二个应当等");
        };
        leader.finish(&hit(200, b"dir"), MINUTE);
        assert_eq!(waiting.try_recv().unwrap().unwrap().reply.body, b"dir");
        assert!(cache.get(&k).is_some(), "结果同时进了缓存");

        // The leader gave up (cancellation, failure): the waiters get `Canceled` and the next one becomes the leader
        let k = key("sf", "https://x.com/gone");
        let Turn::Leader(leader) = cache.join(&k) else {
            panic!()
        };
        let Turn::Follower(mut waiting) = cache.join(&k) else {
            panic!()
        };
        drop(leader);
        assert!(waiting.try_recv().is_err());
        assert!(matches!(cache.join(&k), Turn::Leader(_)));
    }
}
