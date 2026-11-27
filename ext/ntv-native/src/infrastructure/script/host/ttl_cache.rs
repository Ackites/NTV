//!
//! A lookup is one hash; beyond the total, expired entries go first and then the least recently used (one sort, dropping until it fits).
//! It does not lock itself: the places using it put it in a `Mutex` shared by all plugin threads.

use std::{
    collections::HashMap,
    hash::Hash,
    time::{Duration, Instant},
};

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
            self.evict(self.bytes + size - self.budget);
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

    /// Frees at least `needed` bytes: expired ones first, then the least recently used.
    fn evict(&mut self, needed: usize) {
        let now = Instant::now();
        let mut order: Vec<(bool, u64, K)> = self
            .slots
            .iter()
            .map(|(k, s)| (s.expires > now, s.used, k.clone()))
            .collect();
        // Expired ones (false) come first and each kind follows its order of use
        order.sort_unstable_by_key(|(alive, used, _)| (*alive, *used));
        let target = self.bytes.saturating_sub(needed);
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
    fn 命中_过期_替换() {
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
    fn 超出总量时先丢过期的_再丢最久没用的() {
        let mut cache = TtlCache::new(30, 30);
        cache.put("old", 0, 10, MINUTE);
        cache.put("short", 0, 10, Duration::from_millis(1));
        cache.put("new", 0, 10, MINUTE);
        std::thread::sleep(Duration::from_millis(5));
        // old was used: it is newer than new
        cache.get(&"old");
        cache.put("x", 0, 10, MINUTE);
        assert_eq!(cache.len(), 3, "丢的是过期的 short");
        cache.put("y", 0, 10, MINUTE);
        assert!(cache.get(&"new").is_none(), "再丢最久没用的 new");
        assert!(cache.get(&"old").is_some());
        assert!(cache.bytes <= 30);
    }
}
