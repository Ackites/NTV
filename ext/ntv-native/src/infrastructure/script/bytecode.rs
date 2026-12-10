//! Process-wide LRU cache of compiled QuickJS bytecode and parsed default-language manifests.
//!
//! Shared across all plugin worker threads: QuickJS bytecode is runtime-independent (`Module::load`
//! copies it) and unsuffixed [`PluginManifest`]s are immutable. Invalid manifests are never cached
//! so parse errors always format in the active UI language. Evicts LRU entries past [`CAPACITY`].

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
};

use crate::domain::{ManifestError, PluginManifest};

const CAPACITY: usize = 64;

#[derive(Default)]
struct Entry {
    bytecode: Option<Arc<[u8]>>,
    manifest: Option<Arc<PluginManifest>>,
    used: u64,
}

#[derive(Default)]
struct PluginCache {
    entries: HashMap<Arc<str>, Entry>,
    tick: u64,
}

impl PluginCache {
    fn touch(&mut self, source: &str) -> Option<&mut Entry> {
        let entry = self.entries.get_mut(source)?;
        self.tick += 1;
        entry.used = self.tick;
        Some(entry)
    }

    fn ensure(&mut self, source: &str) -> &mut Entry {
        if !self.entries.contains_key(source) {
            if self.entries.len() >= CAPACITY
                && let Some(oldest) = self
                    .entries
                    .iter()
                    .min_by_key(|(_, e)| e.used)
                    .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
            self.entries.insert(Arc::from(source), Entry::default());
        }
        self.touch(source).expect("entry just ensured")
    }
}

static CACHE: LazyLock<Mutex<PluginCache>> = LazyLock::new(Mutex::default);

fn with<T>(f: impl FnOnce(&mut PluginCache) -> T) -> T {
    f(&mut CACHE.lock().unwrap_or_else(|e| e.into_inner()))
}

pub fn get(source: &str) -> Option<Arc<[u8]>> {
    with(|c| c.touch(source).and_then(|e| e.bytecode.clone()))
}

pub fn put(source: &str, bytes: Vec<u8>) {
    with(|c| c.ensure(source).bytecode = Some(bytes.into()));
}

/// Returns the cached default-language [`PluginManifest`] for `source` (invalid manifests are never cached).
pub fn manifest(source: &str) -> Result<Arc<PluginManifest>, ManifestError> {
    if let Some(cached) = with(|c| c.touch(source).and_then(|e| e.manifest.clone())) {
        return Ok(cached);
    }
    let parsed = Arc::new(PluginManifest::parse(source)?);
    with(|c| c.ensure(source).manifest = Some(parsed.clone()));
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn least_recently_used_is_evicted_first() {
        let mut cache = PluginCache::default();
        for i in 0..CAPACITY {
            cache.ensure(&format!("s{i}")).bytecode = Some(vec![i as u8].into());
        }
        assert_eq!(
            cache.touch("s0").and_then(|e| e.bytecode.as_deref()),
            Some(&[0u8][..])
        );
        cache.ensure("new").bytecode = Some(vec![9].into());
        assert!(cache.touch("s1").is_none());
        assert!(cache.touch("s0").is_some() && cache.touch("new").is_some());
        cache.ensure("new").bytecode = Some(vec![7].into());
        assert_eq!(
            cache.touch("new").and_then(|e| e.bytecode.as_deref()),
            Some(&[7u8][..])
        );
    }
}
