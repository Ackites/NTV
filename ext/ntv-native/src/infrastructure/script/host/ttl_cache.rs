//! An O(1) LRU cache with a time to live and a byte limit, shared by the HTTP response cache ([`super::http_cache`]) and the plugin's in-memory cache ([`super::memo`]),
//! which also share the rules for the time to live ([`ttl_of`], [`MAX_TTL`]).
//!
//! Backed by a `HashMap<K, usize>` pointing into a slab of intrusive doubly-linked list nodes:
//! lookups, promotions, insertions, and LRU evictions are all O(1) with zero key cloning and zero sorting.
//! Supports borrowed key lookups (`K: Borrow<Q>`) so callers like `Memo` avoid heap allocations on cache hits/misses.

use std::{
    borrow::Borrow,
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

struct Node<K, V> {
    key: K,
    value: V,
    size: usize,
    expires: Instant,
    prev: Option<usize>,
    next: Option<usize>,
}

pub struct TtlCache<K, V> {
    index: HashMap<K, usize>,
    nodes: Vec<Option<Node<K, V>>>,
    free: Vec<usize>,
    /// Most recently used node.
    head: Option<usize>,
    /// Least recently used node.
    tail: Option<usize>,
    bytes: usize,
    /// The total limit (bytes).
    budget: usize,
    /// The limit of one item: larger ones are not cached.
    max_entry: usize,
}

impl<K: Hash + Eq + Clone, V: Clone> TtlCache<K, V> {
    pub fn new(budget: usize, max_entry: usize) -> Self {
        Self {
            index: HashMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
            bytes: 0,
            budget,
            max_entry,
        }
    }

    /// The value while it is valid; an expired one is dropped on the way in O(1).
    pub fn get<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        let idx = *self.index.get(key)?;
        let now = Instant::now();
        let expired = self.nodes[idx].as_ref().is_some_and(|n| n.expires <= now);
        if expired {
            self.remove_index(idx);
            return None;
        }
        self.move_to_front(idx);
        self.nodes[idx].as_ref().map(|n| n.value.clone())
    }

    /// Stores one item (`size` being its bytes); too large or with a zero `ttl` nothing is stored and `false` is returned.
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
        let idx = self.alloc_node(Node {
            key: key.clone(),
            value,
            size,
            expires: Instant::now() + ttl,
            prev: None,
            next: None,
        });
        self.push_front(idx);
        self.index.insert(key, idx);
        self.bytes += size;
        true
    }

    pub fn remove<Q>(&mut self, key: &Q)
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        if let Some(idx) = self.index.remove(key) {
            self.unlink_and_free(idx);
        }
    }

    fn alloc_node(&mut self, node: Node<K, V>) -> usize {
        if let Some(idx) = self.free.pop() {
            self.nodes[idx] = Some(node);
            idx
        } else {
            let idx = self.nodes.len();
            self.nodes.push(Some(node));
            idx
        }
    }

    fn push_front(&mut self, idx: usize) {
        let old_head = self.head;
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = None;
            node.next = old_head;
        }
        if let Some(h) = old_head {
            if let Some(head_node) = self.nodes[h].as_mut() {
                head_node.prev = Some(idx);
            }
        } else {
            self.tail = Some(idx);
        }
        self.head = Some(idx);
    }

    fn unlink(&mut self, idx: usize) {
        let (prev, next) = match self.nodes[idx].as_ref() {
            Some(n) => (n.prev, n.next),
            None => return,
        };
        if let Some(p) = prev {
            if let Some(pn) = self.nodes[p].as_mut() {
                pn.next = next;
            }
        } else {
            self.head = next;
        }
        if let Some(n) = next {
            if let Some(nn) = self.nodes[n].as_mut() {
                nn.prev = prev;
            }
        } else {
            self.tail = prev;
        }
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = None;
            node.next = None;
        }
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.unlink(idx);
        self.push_front(idx);
    }

    fn unlink_and_free(&mut self, idx: usize) {
        self.unlink(idx);
        if let Some(node) = self.nodes[idx].take() {
            self.bytes -= node.size;
            self.free.push(idx);
        }
    }

    fn remove_index(&mut self, idx: usize) {
        self.unlink(idx);
        if let Some(node) = self.nodes[idx].take() {
            self.index.remove(&node.key);
            self.bytes -= node.size;
            self.free.push(idx);
        }
    }

    /// Drops entries until at most `target` bytes are left: expired ones first (zero key clones, zero sorting),
    /// then O(1) pops from the LRU tail.
    fn evict_to(&mut self, target: usize) {
        let now = Instant::now();
        // Pass 1: sweep expired nodes walking from tail to head without cloning any keys.
        let mut cursor = self.tail;
        while let Some(idx) = cursor {
            let (prev, expired) = match self.nodes[idx].as_ref() {
                Some(n) => (n.prev, n.expires <= now),
                None => break,
            };
            if expired {
                self.remove_index(idx);
                if self.bytes <= target {
                    return;
                }
            }
            cursor = prev;
        }
        // Pass 2: pop least recently used entries from the tail in O(1) each.
        while self.bytes > target {
            let Some(tail) = self.tail else {
                break;
            };
            self.remove_index(tail);
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.index.len()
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
