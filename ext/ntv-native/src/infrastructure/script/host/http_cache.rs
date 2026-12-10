//! Opt-in plugin HTTP response cache (`cache: seconds`) with lazy UTF-8 decoding and single-flight
//! coalescing of identical concurrent requests.
//!
//! - Shared across plugin worker threads in the app (fresh per unit test to avoid collisions).
//! - Isolated per plugin id; caches only 2xx responses within [`MAX_ENTRY`] / [`BUDGET`].
//! - Lazily caches decoded UTF-8 text (`Arc<str>`) on [`CachedResponse`] so cache hits skip decoding.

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

/// Total body-byte budget across all cached responses.
const BUDGET: usize = 16 * 1024 * 1024;
/// Largest single response body eligible for caching.
const MAX_ENTRY: usize = 2 * 1024 * 1024;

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

    pub fn text(&self) -> &str {
        self.decoded
            .get_or_init(|| {
                Arc::from(charset::decode(
                    &self.reply.body,
                    self.reply.header("content-type"),
                ))
            })
            .as_ref()
    }
}

pub type Hit = Arc<CachedResponse>;

struct Inner {
    cache: Mutex<TtlCache<Key, Hit>>,
    in_flight: Mutex<HashMap<Key, Vec<oneshot::Sender<Hit>>>>,
}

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

    pub fn get(&self, key: &Key) -> Option<Hit> {
        Self::lock(&self.0.cache).get(key)
    }

    pub fn put(&self, key: Key, hit: &Hit, ttl: Duration) {
        if (200..300).contains(&hit.reply.status) {
            Self::lock(&self.0.cache).put(key, hit.clone(), hit.reply.body.len(), ttl.min(MAX_TTL));
        }
    }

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

pub enum Turn {
    Leader(Leader),
    Follower(oneshot::Receiver<Hit>),
}

pub struct Leader {
    cache: HttpCache,
    key: Option<Key>,
}

impl Leader {
    pub fn finish(mut self, hit: &Hit, ttl: Duration) {
        let Some(key) = self.key.take() else {
            return;
        };
        self.cache.put(key.clone(), hit, ttl);
        for waiter in HttpCache::lock(&self.cache.0.in_flight)
            .remove(&key)
            .unwrap_or_default()
        {
            let _ = waiter.send(hit.clone());
        }
    }
}

impl Drop for Leader {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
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
        assert_eq!(cache.get(&k).unwrap().reply.body, b"ok");
        assert_eq!(cache.get(&k).unwrap().text(), "ok");
        assert!(cache.get(&key("b", "https://x.com/1")).is_none());
        let mk = |v: &str| {
            Key::new(
                "a",
                &Request::get("https://x.com/1", vec![("x-a".to_owned(), v.to_owned())]),
                true,
            )
        };
        assert!(cache.get(&mk("2")).is_none());
        assert!(cache.get(&mk("1")).is_some());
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
            panic!("first should lead");
        };
        let Turn::Follower(mut waiting) = cache.join(&k) else {
            panic!("second should follow");
        };
        leader.finish(&hit(200, b"dir"), MINUTE);
        assert_eq!(waiting.try_recv().unwrap().unwrap().reply.body, b"dir");
        assert!(cache.get(&k).is_some());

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
