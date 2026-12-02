//! An LRU cache with a time to live and a byte limit, shared by the HTTP response cache ([`super::http_cache`]) and the plugin's in-memory cache ([`super::memo`]),
//! which also share the rules for the time to live ([`ttl_of`], [`MAX_TTL`]).
//!
//! A lookup is one hash; beyond the total, expired entries go first and then the least recently used (one sort, dropping down to nine tenths of
//! the total so a full cache does not sort again on every store).
//! It does not lock itself: the places using it put it in a `Mutex` shared by all plugin threads.

use std::{
    collections::HashMap,
    hash::Hash,
    time::{Duration, Instant},
};

/// The time to live is at most a day.
pub const MAX_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// The time to live a plugin wrote (seconds): only a finite positive number counts and one beyond [`MAX_TTL`] is capped at it; anything else (0, a negative, NaN, infinity) is `None`.
/// Clamped before converting: `Duration::from_secs_f64` panics on an oversized number (a plugin writing `1e20`).
pub fn ttl_of(seconds: f64) -> Option<Duration> {
    (seconds.is_finite() && seconds > 0.0)
        .then(|| Duration::from_secs_f64(seconds.min(MAX_TTL.as_secs_f64())))
}

struct Slot<V> {
    value: V,
    size: usize,
    expires: Instant,
    /// The sequence number of its last use (higher is newer).
    used: u64,
}

pub struct TtlCache<K, V> {
    slots: HashMap<K, Slot<V>>,
    bytes: usize,
    tick: u64,
    /// The total limit (bytes).
    budget: usize,
    /// The limit of one item: larger ones are not cached.
    max_entry: usize,
}

impl<K: Hash + Eq + Clone, V: Clone> TtlCache<K, V> {
    pub fn new(budget: usize, max_entry: usize) -> Self {
        Self {
            slots: HashMap::new(),
            bytes: 0,
            tick: 0,
            budget,
            max_entry,
        }
    }

    /// The value while it is valid; an expired one is dropped on the way.
    pub fn get(&mut self, key: &K) -> Option<V> {
        let now = Instant::now();
        let slot = self.slots.get_mut(key)?;
        if slot.expires <= now {
            self.remove(key);
            return None;
        }
        self.tick += 1;
        slot.used = self.tick;
        Some(slot.value.clone())
    }

    /// Stores one item (`size` being its bytes); too large or with a zero `ttl` nothing is stored and `false` is returned.
    pub fn put(&mut self, key: K, value: V, size: usize, ttl: Duration) -> bool {
        if size > self.max_entry || ttl.is_zero() {
            return false;
        }
        self.remove(&key);
        if self.bytes + size > self.budget {
            // Down to nine tenths at once: dropping only what this item needs would sort the whole cache again on every store once it is full
            let room = self.budget - self.budget / 10;
            self.evict_to(room.saturating_sub(size));
        }
        self.tick += 1;
        self.bytes += size;
        self.slots.insert(
            key,
            Slot {
                value,
                size,
                expires: Instant::now() + ttl,
                used: self.tick,
            },
        );
        true
    }

    pub fn remove(&mut self, key: &K) {
        if let Some(slot) = self.slots.remove(key) {
            self.bytes -= slot.size;
        }
    }

    /// Drops entries until at most `target` bytes are left: expired ones first, then the least recently used.
    fn evict_to(&mut self, target: usize) {
        let now = Instant::now();
        let mut order: Vec<(bool, u64, K)> = self
            .slots
            .iter()
            .map(|(k, s)| (s.expires > now, s.used, k.clone()))
            .collect();
        // Expired ones (false) come first and each kind follows its order of use
        order.sort_unstable_by_key(|(alive, used, _)| (*alive, *used));
        for (_, _, key) in order {
            if self.bytes <= target {
                break;
            }
            self.remove(&key);
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.slots.len()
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
        // A number beyond Duration's range does not panic either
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
        assert!(!cache.put("big", 9, 51, MINUTE), "超过单项上限");
        assert!(!cache.put("zero", 9, 1, Duration::ZERO));
    }

    #[test]
    fn evicts_expired_then_least_recently_used() {
        // Ten items of 10 fill 100; the eleventh drops it to 90 - 10 = 80 at once: the expired item, then the least recently used
        let mut cache = TtlCache::new(100, 100);
        cache.put(0, 0, 10, Duration::from_millis(1));
        for key in 1..10 {
            cache.put(key, 0, 10, MINUTE);
        }
        std::thread::sleep(Duration::from_millis(5));
        // 1 is used again: now the newest
        cache.get(&1);
        cache.put(10, 0, 10, MINUTE);
        assert_eq!((cache.len(), cache.bytes), (9, 90));
        assert!(cache.get(&0).is_none(), "expired goes first");
        assert!(cache.get(&2).is_none(), "then the least recently used");
        assert!([1, 3, 10].iter().all(|k| cache.get(k).is_some()));
    }

    #[test]
    fn full_cache_frees_a_tenth_at_once() {
        let mut cache = TtlCache::new(100, 100);
        for key in 0..100 {
            cache.put(key, 0, 1, MINUTE);
        }
        // The 101st makes room down to 90: the ten stores after it fit without sorting again
        cache.put(100, 0, 1, MINUTE);
        assert_eq!(cache.len(), 90);
        for key in 101..111 {
            cache.put(key, 0, 1, MINUTE);
        }
        assert_eq!((cache.len(), cache.bytes), (100, 100));
    }
}
