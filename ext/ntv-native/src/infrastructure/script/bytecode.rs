//! Content-keyed plugin cache for compiled QuickJS bytecode and parsed manifests.
//!
//! All plugin worker threads share one cache: bytecode is independent of a runtime (QuickJS copies
//! it on `Module::load`) and unsuffixed [`PluginManifest`]s are immutable across calls.
//! Lookups hash `(len, fnv1a_64(source))` with exact string verification (zero hash-collision risk)
//! and evict least-recently-used entries when exceeding [`CAPACITY`].

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use crate::domain::{ManifestError, PluginManifest};

/// Maximum number of distinct plugin sources cached (usually fewer than a dozen are installed).
const CAPACITY: usize = 64;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Digest {
    len: usize,
    hash: u64,
}

#[inline]
fn digest(source: &str) -> Digest {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in source.as_bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    Digest {
        len: source.len(),
        hash: h,
    }
}

struct Entry {
    source: Arc<str>,
    bytecode: Option<Arc<[u8]>>,
    manifest: Option<Arc<PluginManifest>>,
    used: u64,
}

struct PluginCache {
    /// Bucketed by `(len, fnv1a_64)` so lookup is O(1) while verifying full string equality.
    buckets: HashMap<Digest, Vec<Entry>>,
    count: usize,
    tick: u64,
}

impl PluginCache {
    fn new() -> Self {
        Self {
            buckets: HashMap::new(),
            count: 0,
            tick: 0,
        }
    }

    fn find_mut(&mut self, source: &str) -> Option<&mut Entry> {
        let key = digest(source);
        let bucket = self.buckets.get_mut(&key)?;
        let entry = bucket.iter_mut().find(|e| e.source.as_ref() == source)?;
        self.tick += 1;
        entry.used = self.tick;
        Some(entry)
    }

    fn ensure_entry(&mut self, source: &str) -> &mut Entry {
        let key = digest(source);
        let exists = self
            .buckets
            .get(&key)
            .is_some_and(|b| b.iter().any(|e| e.source.as_ref() == source));
        if !exists {
            if self.count >= CAPACITY {
                self.evict_lru();
            }
            self.tick += 1;
            let tick = self.tick;
            self.buckets.entry(key).or_default().push(Entry {
                source: Arc::from(source),
                bytecode: None,
                manifest: None,
                used: tick,
            });
            self.count += 1;
        }
        self.find_mut(source).expect("entry just ensured")
    }

    fn evict_lru(&mut self) {
        let mut oldest: Option<(Digest, usize, u64)> = None;
        for (&d, bucket) in &self.buckets {
            for (idx, entry) in bucket.iter().enumerate() {
                if oldest.is_none_or(|(_, _, tick)| entry.used < tick) {
                    oldest = Some((d, idx, entry.used));
                }
            }
        }
        if let Some((d, idx, _)) = oldest
            && let Some(bucket) = self.buckets.get_mut(&d)
        {
            bucket.swap_remove(idx);
            if bucket.is_empty() {
                self.buckets.remove(&d);
            }
            self.count -= 1;
        }
    }

    fn get_bytecode(&mut self, source: &str) -> Option<Arc<[u8]>> {
        self.find_mut(source).and_then(|e| e.bytecode.clone())
    }

    fn put_bytecode(&mut self, source: &str, bytes: Vec<u8>) {
        self.ensure_entry(source).bytecode = Some(bytes.into());
    }

    fn get_manifest(&mut self, source: &str) -> Option<Arc<PluginManifest>> {
        self.find_mut(source).and_then(|e| e.manifest.clone())
    }

    fn put_manifest(&mut self, source: &str, manifest: Arc<PluginManifest>) {
        self.ensure_entry(source).manifest = Some(manifest);
    }
}

static CACHE: std::sync::LazyLock<Mutex<PluginCache>> =
    std::sync::LazyLock::new(|| Mutex::new(PluginCache::new()));

fn with<T>(f: impl FnOnce(&mut PluginCache) -> T) -> T {
    f(&mut CACHE.lock().unwrap_or_else(|e| e.into_inner()))
}

/// The compiled bytecode of this source; `None` without one.
pub fn get(source: &str) -> Option<Arc<[u8]>> {
    with(|cache| cache.get_bytecode(source))
}

/// Stores this source's bytecode (when two threads compiled the same one, the later store replaces the earlier with identical content).
pub fn put(source: &str, bytes: Vec<u8>) {
    with(|cache| cache.put_bytecode(source, bytes));
}

/// Returns the cached default-language [`PluginManifest`] for `source`, parsing it once on miss.
/// Invalid manifests are never cached so errors always format in the active UI language.
pub fn manifest(source: &str) -> Result<Arc<PluginManifest>, ManifestError> {
    if let Some(cached) = with(|cache| cache.get_manifest(source)) {
        return Ok(cached);
    }
    let parsed = Arc::new(PluginManifest::parse(source)?);
    with(|cache| cache.put_manifest(source, parsed.clone()));
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn least_recently_used_is_evicted_first() {
        let mut cache = PluginCache::new();
        for i in 0..CAPACITY {
            cache.put_bytecode(&format!("s{i}"), vec![i as u8]);
        }
        // s0 was used, so it becomes the most recent; storing another one drops s1
        assert_eq!(cache.get_bytecode("s0").as_deref(), Some(&[0u8][..]));
        cache.put_bytecode("new", vec![9]);
        assert!(cache.get_bytecode("s1").is_none());
        assert!(cache.get_bytecode("s0").is_some() && cache.get_bytecode("new").is_some());
        // The same source stored again: replaced
        cache.put_bytecode("new", vec![7]);
        assert_eq!(cache.get_bytecode("new").as_deref(), Some(&[7u8][..]));
    }
}
