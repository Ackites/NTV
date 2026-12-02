//! The plugin bytecode cache: one source is compiled once. Every call still creates a new runtime (plugins and calls never affect each other),
//! only the parsing and compiling is skipped (about 0.3 ms for a plugin of a dozen KB such as Apple CMS, and tapping play once calls every playback source).
//!
//! All plugin threads share one copy: bytecode is independent of a runtime (QuickJS copies it while reading it in and no longer references that memory afterwards),
//! so bytecode compiled on any thread can serve another. The whole source is the key (not a hash: no collisions; the length is compared first and different plugins already differ at the
//! `@id` at the top, so comparing is quick), at most [`CAPACITY`] entries are kept and the least recently used go first. Nothing is written to disk, so an engine upgrade never reads an old format.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

/// At most this many plugins' bytecode is cached (usually no more than a dozen are installed).
const CAPACITY: usize = 32;

/// (source, bytecode), the most recently used last.
struct Lru(VecDeque<(Arc<str>, Arc<[u8]>)>);

impl Lru {
    const fn new() -> Self {
        Self(VecDeque::new())
    }

    fn position(&self, source: &str) -> Option<usize> {
        self.0
            .iter()
            .position(|(s, _)| s.len() == source.len() && **s == *source)
    }

    fn get(&mut self, source: &str) -> Option<Arc<[u8]>> {
        let entry = self.0.remove(self.position(source)?)?;
        let bytes = entry.1.clone();
        self.0.push_back(entry);
        Some(bytes)
    }

    fn put(&mut self, source: &str, bytes: Vec<u8>) {
        if let Some(index) = self.position(source) {
            self.0.remove(index);
        }
        if self.0.len() >= CAPACITY {
            self.0.pop_front();
        }
        self.0.push_back((source.into(), bytes.into()));
    }
}

static CACHE: Mutex<Lru> = Mutex::new(Lru::new());

fn with<T>(f: impl FnOnce(&mut Lru) -> T) -> T {
    f(&mut CACHE.lock().unwrap_or_else(|e| e.into_inner()))
}

/// The compiled bytecode of this source; `None` without one.
pub fn get(source: &str) -> Option<Arc<[u8]>> {
    with(|cache| cache.get(source))
}

/// Stores this source's bytecode (when two threads compiled the same one, the later store replaces the earlier with identical content).
pub fn put(source: &str, bytes: Vec<u8>) {
    with(|cache| cache.put(source, bytes));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn least_recently_used_is_evicted_first() {
        let mut cache = Lru::new();
        for i in 0..CAPACITY {
            cache.put(&format!("s{i}"), vec![i as u8]);
        }
        // s0 was used, so it becomes the most recent; storing another one drops s1
        assert_eq!(cache.get("s0").as_deref(), Some(&[0u8][..]));
        cache.put("new", vec![9]);
        assert!(cache.get("s1").is_none());
        assert!(cache.get("s0").is_some() && cache.get("new").is_some());
        // The same source stored again: replaced
        cache.put("new", vec![7]);
        assert_eq!(cache.get("new").as_deref(), Some(&[7u8][..]));
    }
}
