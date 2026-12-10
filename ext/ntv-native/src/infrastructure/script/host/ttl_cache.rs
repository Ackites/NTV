//! Byte-budgeted TTL + LRU cache shared by the HTTP response cache ([`super::http_cache`]) and
//! the plugin in-memory cache ([`super::memo`]), along with shared TTL parsing ([`ttl_of`], [`MAX_TTL`]).

use std::{
    collections::HashMap,
    hash::Hash,
    time::{Duration, Instant},
};

/// Maximum TTL accepted from a plugin (24 hours).
pub const MAX_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Parses a plugin TTL in seconds: only finite positive values count, capped at [`MAX_TTL`];
/// anything else (0, negative, NaN, infinity) returns `None`.
/// Clamped before converting because `Duration::from_secs_f64` panics on oversized floats (e.g. `1e20`).
pub fn ttl_of(seconds: f64) -> Option<Duration> {
    (seconds.is_finite() && seconds > 0.0)
        .then(|| Duration::from_secs_f64(seconds.min(MAX_TTL.as_secs_f64())))
}

struct Entry<V> {
    value: V,
    size: usize,
    expires: Instant,
    used: u64,
}

pub struct TtlCache<K, V> {
    entries: HashMap<K, Entry<V>>,
    tick: u64,
    bytes: usize,
    budget: usize,
    max_entry: usize,
}

impl<K: Hash + Eq + Clone, V: Clone> TtlCache<K, V> {
    pub fn new(budget: usize, max_entry: usize) -> Self {
        Self {
            entries: HashMap::new(),
            tick: 0,
            bytes: 0,
            budget,
            max_entry,
        }
    }

    pub fn get(&mut self, key: &K) -> Option<V> {
        let now = Instant::now();
        let expired = self.entries.get(key)?.expires <= now;
        if expired {
            self.remove(key);
            return None;
        }
        self.tick += 1;
        let entry = self.entries.get_mut(key)?;
        entry.used = self.tick;
        Some(entry.value.clone())
    }

    /// Stores one item (`size` bytes); drops oversized or zero-TTL entries and returns `false`.
    pub fn put(&mut self, key: K, value: V, size: usize, ttl: Duration) -> bool {
        if size > self.max_entry || ttl.is_zero() {
            return false;
        }
        self.remove(&key);
        if self.bytes + size > self.budget {
            // Free down to nine tenths at once so a full cache does not sweep on every subsequent store.
            let room = self.budget - self.budget / 10;
            self.evict_to(room.saturating_sub(size));
        }
        self.tick += 1;
        self.entries.insert(
            key,
            Entry {
                value,
                size,
                expires: Instant::now() + ttl,
                used: self.tick,
            },
        );
        self.bytes += size;
        true
    }

    pub fn remove(&mut self, key: &K) {
        if let Some(old) = self.entries.remove(key) {
            self.bytes -= old.size;
        }
    }

    /// Drops expired entries first, then evicts least-recently-used entries until `bytes <= target`.
    fn evict_to(&mut self, target: usize) {
        let now = Instant::now();
        self.entries.retain(|_, e| {
            if e.expires <= now {
                self.bytes -= e.size;
                false
            } else {
                true
            }
        });
        if self.bytes <= target {
            return;
        }
        let mut by_age: Vec<(K, u64)> = self
            .entries
            .iter()
            .map(|(k, e)| (k.clone(), e.used))
            .collect();
        // `used` ticks are strictly monotonic and unique, so unstable sort avoids scratch allocation.
        by_age.sort_unstable_by_key(|&(_, used)| used);
        for (key, _) in by_age {
            if self.bytes <= target {
                break;
            }
            self.remove(&key);
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    #[test]
    fn ttl_accepts_finite_positive_and_caps() {
        assert_eq!(ttl_of(60.0), Some(MINUTE));
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(ttl_of(bad), None, "{bad}");
        }
        assert_eq!(ttl_of(1e9), Some(MAX_TTL));
        assert_eq!(ttl_of(1e300), Some(MAX_TTL));
    }

    #[test]
    fn hit_expiry_and_replace() {
        let mut cache = TtlCache::new(100, 50);
        assert!(cache.put("a", 1, 10, MINUTE));
        assert_eq!(cache.get(&"a"), Some(1));
        assert!(cache.put("a", 2, 10, MINUTE));
        assert_eq!((cache.get(&"a"), cache.bytes), (Some(2), 10));
        assert!(cache.put("b", 3, 10, Duration::from_millis(1)));
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(cache.get(&"b"), None);
        assert_eq!(cache.bytes, 10);
        assert!(!cache.put("big", 9, 51, MINUTE));
        assert!(!cache.put("zero", 9, 1, Duration::ZERO));
    }

    #[test]
    fn evicts_expired_then_least_recently_used() {
        let mut cache = TtlCache::new(100, 100);
        cache.put(0, 0, 10, Duration::from_millis(1));
        for key in 1..10 {
            cache.put(key, 0, 10, MINUTE);
        }
        std::thread::sleep(Duration::from_millis(5));
        cache.get(&1);
        cache.put(10, 0, 10, MINUTE);
        assert_eq!((cache.len(), cache.bytes), (9, 90));
        assert!(cache.get(&0).is_none());
        assert!(cache.get(&2).is_none());
        assert!([1, 3, 10].iter().all(|k| cache.get(k).is_some()));
    }

    #[test]
    fn full_cache_frees_a_tenth_at_once() {
        let mut cache = TtlCache::new(100, 100);
        for key in 0..100 {
            cache.put(key, 0, 1, MINUTE);
        }
        cache.put(100, 0, 1, MINUTE);
        assert_eq!(cache.len(), 90);
        for key in 101..111 {
            cache.put(key, 0, 1, MINUTE);
        }
        assert_eq!((cache.len(), cache.bytes), (100, 100));
    }
}
