//! The plugin HTTP response cache: a response is only cached when the plugin writes `cache: seconds` on the request (`http.get(url, headers, { cache: 600 })`,
//! `http.request({ ..., cache: 600 })`), and an identical request within that window uses the previous response without going online.
//!
//! - Only 2xx responses are cached; they are isolated per plugin (the plugin id is part of the key), so plugins cannot see each other's cache;
//! - The key is the plugin, method, URL, headers (sorted), body and whether redirects are followed: any difference means no hit;
//! - It lives in memory, shared by all plugin threads, staying within [`BUDGET`] in total; a response over [`MAX_ENTRY`] is not cached and the least recently used go first;
//! - **An identical request in flight is sent once** ([`join`]): the first one requests and the rest wait for its result. While matching playback sources one plugin requesting
//!   the same directory from several calls at once (a WebDAV root, a resource site's categories) goes online once. When the leader is cancelled, times out
//!   or fails, the waiters each start over (one of them becoming the leader).
//!
//! Typical uses: fetching one directory several times during one playback session, and not refetching the home lists within a few minutes.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, MutexGuard},
    time::Duration,
};

use futures::channel::oneshot;

use super::ttl_cache::TtlCache;
use crate::infrastructure::http::{Reply, Request};

/// The total limit of the cache (body bytes).
const BUDGET: usize = 16 * 1024 * 1024;
/// A single response larger than this is not cached.
const MAX_ENTRY: usize = 2 * 1024 * 1024;
/// The time to live is at most a day.
pub const MAX_TTL: Duration = Duration::from_secs(24 * 60 * 60);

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

/// A response with its last hop's URL (shared, so a hit does not copy the body).
pub type Hit = Arc<(Reply, String)>;

static CACHE: LazyLock<Mutex<TtlCache<Key, Hit>>> =
    LazyLock::new(|| Mutex::new(TtlCache::new(BUDGET, MAX_ENTRY)));

/// The requests in flight → the parties waiting for their result.
static IN_FLIGHT: LazyLock<Mutex<HashMap<Key, Vec<oneshot::Sender<Hit>>>>> =
    LazyLock::new(Mutex::default);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Only in-memory work happens while holding the lock; even a poisoned one leaves the data intact
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The cache entry while it is valid; `None` when absent or expired.
pub fn get(key: &Key) -> Option<Hit> {
    lock(&CACHE).get(key)
}

/// Caches a response for `ttl` (capped at [`MAX_TTL`]); a non-2xx or an oversized body is not cached.
pub fn put(key: Key, hit: &Hit, ttl: Duration) {
    if !(200..300).contains(&hit.0.status) {
        return;
    }
    lock(&CACHE).put(key, hit.clone(), hit.0.body.len(), ttl.min(MAX_TTL));
}

/// The role of one cacheable request: request it as the leader or wait for someone else's result.
pub enum Turn {
    /// You request it: call [`Leader::finish`] on success; dropping it when giving up midway (cancellation, failure) makes the waiters start over.
    Leader(Leader),
    /// Someone is already requesting the same thing: wait for it (`Canceled` means the leader gave up and you start over).
    Follower(oneshot::Receiver<Hit>),
}

/// The leader's token: dropping it withdraws the request from "in flight".
pub struct Leader(Option<Key>);

impl Leader {
    /// The request finished: cache it (by the rules) and hand it to the waiters.
    pub fn finish(mut self, hit: &Hit, ttl: Duration) {
        let Some(key) = self.0.take() else {
            return;
        };
        // Cached before withdrawing, so a later one either waits for the result or hits the cache and never sends again
        put(key.clone(), hit, ttl);
        let waiting = lock(&IN_FLIGHT).remove(&key).unwrap_or_default();
        for waiter in waiting {
            let _ = waiter.send(hit.clone());
        }
    }
}

impl Drop for Leader {
    fn drop(&mut self) {
        if let Some(key) = self.0.take() {
            // The sender is dropped with it, so the waiters get `Canceled` and start over
            lock(&IN_FLIGHT).remove(&key);
        }
    }
}

/// Joins this request: you lead it when nobody else is requesting, otherwise you wait for the result.
pub fn join(key: &Key) -> Turn {
    let mut in_flight = lock(&IN_FLIGHT);
    match in_flight.get_mut(key) {
        Some(waiting) => {
            let (tx, rx) = oneshot::channel();
            waiting.push(tx);
            Turn::Follower(rx)
        }
        None => {
            in_flight.insert(key.clone(), Vec::new());
            Turn::Leader(Leader(Some(key.clone())))
        }
    }
}

pub fn ttl_of(seconds: Option<f64>) -> Option<Duration> {
    let seconds = seconds.filter(|s| s.is_finite() && *s > 0.0)?;
    Some(Duration::from_secs_f64(seconds).min(MAX_TTL))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(status: u16, body: &[u8]) -> Hit {
        Arc::new((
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
    fn 命中_过期_按插件隔开() {
        let k = key("a", "https://x.com/1");
        put(k.clone(), &hit(200, b"ok"), MINUTE);
        assert_eq!(get(&k).map(|h| h.0.body.clone()), Some(b"ok".to_vec()));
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
        put(short.clone(), &hit(200, b"x"), Duration::from_millis(1));
        std::thread::sleep(Duration::from_millis(5));
        assert!(get(&short).is_none());
    }

    #[test]
    fn 只缓存_2xx_且不超过单个上限() {
        let k = key("c", "https://x.com/404");
        put(k.clone(), &hit(404, b"no"), MINUTE);
        assert!(get(&k).is_none());
        let big = key("c", "https://x.com/big");
        put(big.clone(), &hit(200, &vec![0; MAX_ENTRY + 1]), MINUTE);
        assert!(get(&big).is_none());
        assert_eq!(ttl_of(Some(0.0)), None);
        assert_eq!(ttl_of(Some(-1.0)), None);
        assert_eq!(ttl_of(Some(1e9)), Some(MAX_TTL));
    }

    #[test]
    fn 同样的请求同时只发一次_领头的放弃时等着的重来() {
        let k = key("sf", "https://x.com/dir");
        let Turn::Leader(leader) = join(&k) else {
            panic!("第一个应当领头");
        };
        let Turn::Follower(mut waiting) = join(&k) else {
            panic!("第二个应当等");
        };
        leader.finish(&hit(200, b"dir"), MINUTE);
        assert_eq!(waiting.try_recv().unwrap().unwrap().0.body, b"dir");
        assert!(get(&k).is_some(), "结果同时进了缓存");

        // The leader gave up (cancellation, failure): the waiters get `Canceled` and the next one becomes the leader
        let k = key("sf", "https://x.com/gone");
        let Turn::Leader(leader) = join(&k) else {
            panic!()
        };
        let Turn::Follower(mut waiting) = join(&k) else {
            panic!()
        };
        drop(leader);
        assert!(waiting.try_recv().is_err());
        assert!(matches!(join(&k), Turn::Leader(_)));
    }
}
