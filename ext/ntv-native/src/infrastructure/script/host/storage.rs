//! The global `storage`: the plugin's own persistent key-values, isolated by plugin id so plugins cannot see each other's.
//! It holds a login state, a refreshed token, a directory cache and so on (every call gets a new script environment, so top-level variables do not survive).
//!
//! - `storage.get(key)` → a string or `null`; `storage.set(key, value)` (the value must be a string);
//!   `storage.remove(key)`; `storage.keys()` → every key.
//! - Each plugin has a total limit of [`MAX_BYTES`] and `set` throws beyond it.
//!
//! The store ([`PluginStorage`]): one in-memory copy shared by all plugin threads (locking only briefly and never copying the whole thing),
//! reading `<app data dir>/plugin-storage/<plugin id>.json` the first time a plugin is used.
//! A write changes memory first and records that it changed; when a call ends the plugin thread flushes it all ([`PluginStorage::flush`]):
//! however many writes one call makes, the file is written once, and it is written as a temp file then renamed, so a power cut midway leaves no broken file.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, MutexGuard, Weak},
};

use rquickjs::{Coerced, Ctx, Exception, Function, Object, Value as JsValue};

use super::{host, js_error};
use crate::i18n::tr;

/// Each plugin's storage limit (the bytes of keys and values together).
pub const MAX_BYTES: usize = 256 * 1024;

/// One plugin's key-values with their total byte count.
#[derive(Debug, Default)]
struct Bucket {
    entries: BTreeMap<String, String>,
    bytes: usize,
}

impl Bucket {
    fn new(entries: BTreeMap<String, String>) -> Self {
        let bytes = entries.iter().map(|(k, v)| k.len() + v.len()).sum();
        Self { entries, bytes }
    }

    /// Writes one entry; beyond the limit nothing is written and `false` is returned.
    fn set(&mut self, key: &str, value: &str) -> bool {
        let old = self.entries.get(key).map_or(0, |v| key.len() + v.len());
        let bytes = self.bytes - old + key.len() + value.len();
        if bytes > MAX_BYTES {
            return false;
        }
        self.bytes = bytes;
        self.entries.insert(key.to_owned(), value.to_owned());
        true
    }

    /// Removes one entry, returning whether it existed.
    fn remove(&mut self, key: &str) -> bool {
        match self.entries.remove(key) {
            Some(value) => {
                self.bytes -= key.len() + value.len();
                true
            }
            None => false,
        }
    }
}

#[derive(Default)]
struct State {
    /// The plugins already read into memory (no entry means the file has not been read yet).
    buckets: HashMap<String, Bucket>,
    /// The plugins changed but not yet written to disk.
    dirty: HashSet<String>,
}

struct FlushWake {
    pending: bool,
    started: bool,
    closed: bool,
}

struct Inner {
    /// `<app data dir>/plugin-storage`; when empty everything stays in memory (tests, the command line).
    dir: Option<PathBuf>,
    state: Mutex<State>,
    /// Held while writing: two flushes never interleave and a later snapshot is always written later.
    writer: Mutex<()>,
    /// Coordinates lazy background flushing without pinning `Arc<Inner>` across `Condvar::wait`.
    flusher: Arc<(Mutex<FlushWake>, Condvar)>,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        // Only in-memory work happens while holding the lock; even a poisoned one (a panic elsewhere) leaves the data intact and usable
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn flush_dirty(&self) {
        let Some(dir) = &self.dir else {
            self.lock().dirty.clear();
            return;
        };
        if self.lock().dirty.is_empty() {
            return;
        }
        let _writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        // The snapshot is taken while holding the flush lock, so a later flush always gets a newer snapshot and the file is never overwritten with old content
        let pending: Vec<(String, Option<String>)> = {
            let mut state = self.lock();
            let dirty: Vec<String> = state.dirty.drain().collect();
            dirty
                .into_iter()
                .map(|plugin| {
                    let text = state
                        .buckets
                        .get(&plugin)
                        .filter(|b| !b.entries.is_empty())
                        .map(|b| serde_json::to_string(&b.entries).unwrap_or_default());
                    (plugin, text)
                })
                .collect()
        };
        for (plugin, text) in pending {
            // A plugin id only holds lowercase letters, digits and -_. (the manifest is validated), so it can be a file name directly
            let path = dir.join(format!("{plugin}.json"));
            let result = match text {
                None => std::fs::remove_file(&path).or_else(|e| match e.kind() {
                    std::io::ErrorKind::NotFound => Ok(()),
                    _ => Err(e),
                }),
                Some(text) => {
                    let temp = dir.join(format!("{plugin}.json.tmp"));
                    std::fs::create_dir_all(dir)
                        .and_then(|()| std::fs::write(&temp, text))
                        .and_then(|()| std::fs::rename(&temp, &path))
                }
            };
            if let Err(e) = result {
                log::warn!("ntv.plugin[{plugin}]: saving the plugin storage failed: {e}");
            }
        }
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        // Persist any dirty writes that were queued right before the last handle dropped,
        // then wake the background thread so it exits without ever holding a strong Arc.
        self.flush_dirty();
        let (lock, cv) = &*self.flusher;
        let mut wake = lock.lock().unwrap_or_else(|e| e.into_inner());
        wake.closed = true;
        cv.notify_all();
    }
}

/// The plugin storage: shared by all plugin threads (a clone is only one more reference).
#[derive(Clone)]
pub struct PluginStorage(Arc<Inner>);

impl PluginStorage {
    /// Stored under `<data_dir>/plugin-storage/`; in memory only when `None`.
    pub fn new(data_dir: Option<PathBuf>) -> Self {
        Self(Arc::new(Inner {
            dir: data_dir.map(|d| d.join("plugin-storage")),
            state: Mutex::default(),
            writer: Mutex::default(),
            flusher: Arc::new((
                Mutex::new(FlushWake {
                    pending: false,
                    started: false,
                    closed: false,
                }),
                Condvar::new(),
            )),
        }))
    }

    /// Storage that stays in memory (for tests).
    #[cfg(test)]
    pub fn memory() -> Self {
        Self::new(None)
    }

    pub fn get(&self, plugin: &str, key: &str) -> Option<String> {
        self.with(plugin, |bucket, _| bucket.entries.get(key).cloned())
    }

    /// Writes one entry; beyond the plugin's limit nothing is written and `false` is returned.
    pub fn set(&self, plugin: &str, key: &str, value: &str) -> bool {
        self.with(plugin, |bucket, dirty| {
            let written = bucket.set(key, value);
            *dirty |= written;
            written
        })
    }

    pub fn remove(&self, plugin: &str, key: &str) {
        self.with(plugin, |bucket, dirty| *dirty |= bucket.remove(key));
    }

    pub fn keys(&self, plugin: &str) -> Vec<String> {
        self.with(plugin, |bucket, _| bucket.entries.keys().cloned().collect())
    }

    /// Removes all of a plugin's key-values (when the plugin is uninstalled).
    pub fn clear(&self, plugin: &str) {
        let mut state = self.lock();
        state.buckets.insert(plugin.to_owned(), Bucket::default());
        state.dirty.insert(plugin.to_owned());
    }

    /// Writes the changed plugins to disk (the plugin thread calls it when a call ends); it does nothing when nothing changed.
    pub fn flush(&self) {
        self.0.flush_dirty();
    }

    /// Signals a background writer thread to flush dirty plugin buckets off the worker `LocalPool`.
    /// Returns immediately with zero I/O when nothing changed (the common case).
    pub fn flush_async(&self) {
        if self.0.dir.is_none() {
            let mut st = self.lock();
            if !st.dirty.is_empty() {
                st.dirty.clear();
            }
            return;
        }
        if self.lock().dirty.is_empty() {
            return;
        }
        let (lock, cv) = &*self.0.flusher;
        let mut wake = lock.lock().unwrap_or_else(|e| e.into_inner());
        wake.pending = true;
        if !wake.started {
            wake.started = true;
            let flusher = self.0.flusher.clone();
            let weak: Weak<Inner> = Arc::downgrade(&self.0);
            let spawn_res = std::thread::Builder::new()
                .name("ntv-storage-io".into())
                .spawn(move || {
                    loop {
                        {
                            let (lock, cv) = &*flusher;
                            let mut wake = lock.lock().unwrap_or_else(|e| e.into_inner());
                            while !wake.pending && !wake.closed {
                                wake = cv.wait(wake).unwrap_or_else(|e| e.into_inner());
                            }
                            if wake.closed && !wake.pending {
                                break;
                            }
                            wake.pending = false;
                        }
                        // Upgrade only after waking and drop strong Arc before waiting again.
                        let Some(inner) = weak.upgrade() else {
                            break;
                        };
                        inner.flush_dirty();
                    }
                });
            if spawn_res.is_err() {
                wake.started = false;
                wake.pending = false;
                drop(wake);
                self.flush();
                return;
            }
        }
        cv.notify_one();
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock()
    }

    /// Does one thing to a plugin's key-values (reading the file first when the plugin is first used, without holding the lock while reading); the second argument of `f` being set means it changed.
    fn with<T>(&self, plugin: &str, f: impl FnOnce(&mut Bucket, &mut bool) -> T) -> T {
        // Fast path: bucket is already loaded in memory (single mutex lock, zero extra lookup).
        {
            let mut guard = self.lock();
            let state = &mut *guard;
            if let Some(bucket) = state.buckets.get_mut(plugin) {
                let mut dirty = false;
                let value = f(bucket, &mut dirty);
                if dirty {
                    state.dirty.insert(plugin.to_owned());
                }
                return value;
            }
        }
        // Cold path: read file without holding lock, then insert if another thread didn't win.
        let from_file = Bucket::new(self.read(plugin));
        let mut guard = self.lock();
        let state = &mut *guard;
        let bucket = state.buckets.entry(plugin.to_owned()).or_insert(from_file);
        let mut dirty = false;
        let value = f(bucket, &mut dirty);
        if dirty {
            state.dirty.insert(plugin.to_owned());
        }
        value
    }

    fn read(&self, plugin: &str) -> BTreeMap<String, String> {
        self.0
            .dir
            .as_ref()
            .and_then(|dir| std::fs::read_to_string(dir.join(format!("{plugin}.json"))).ok())
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }
}

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let storage = Object::new(ctx.clone())?;
    storage.set("get", Function::new(ctx.clone(), get)?)?;
    storage.set("set", Function::new(ctx.clone(), set)?)?;
    storage.set("remove", Function::new(ctx.clone(), remove)?)?;
    storage.set("keys", Function::new(ctx.clone(), keys)?)?;
    ctx.globals().set("storage", storage)
}

fn get<'js>(ctx: Ctx<'js>, key: Coerced<String>) -> rquickjs::Result<JsValue<'js>> {
    let host = host(&ctx)?;
    let value = host.services.storage.get(&host.plugin, &key.0);
    super::string_or_null(&ctx, value.as_deref())
}

fn set<'js>(ctx: Ctx<'js>, key: Coerced<String>, value: JsValue<'js>) -> rquickjs::Result<()> {
    let Some(value) = value.as_string().map(|s| s.to_string()).transpose()? else {
        return Err(Exception::throw_type(&ctx, &tr!("host.storage_value")));
    };
    let host = host(&ctx)?;
    if !host.services.storage.set(&host.plugin, &key.0, &value) {
        return Err(js_error(
            &ctx,
            tr!("host.storage_full", max = MAX_BYTES / 1024),
        ));
    }
    Ok(())
}

fn remove(ctx: Ctx<'_>, key: Coerced<String>) -> rquickjs::Result<()> {
    let host = host(&ctx)?;
    host.services.storage.remove(&host.plugin, &key.0);
    Ok(())
}

fn keys(ctx: Ctx<'_>) -> rquickjs::Result<Vec<String>> {
    let host = host(&ctx)?;
    Ok(host.services.storage.keys(&host.plugin))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ntv-storage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn writes_persist_on_flush_and_reload() {
        let dir = temp_dir("flush");
        let storage = PluginStorage::new(Some(dir.clone()));
        assert!(storage.set("p", "a", "1"));
        assert!(storage.set("p", "b", "2"));
        storage.remove("p", "b");
        let file = dir.join("plugin-storage/p.json");
        assert!(!file.exists(), "flush 之前不写盘");
        storage.flush();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"a":"1"}"#);
        assert!(!dir.join("plugin-storage/p.json.tmp").exists());
        // A new instance (after an app restart) reads it back from the file
        let again = PluginStorage::new(Some(dir.clone()));
        assert_eq!(again.get("p", "a").as_deref(), Some("1"));
        assert_eq!(again.keys("p"), ["a"]);
        // The file is deleted once emptied
        again.clear("p");
        again.flush();
        assert!(!file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn quota_counts_bytes_once_per_key() {
        let storage = PluginStorage::memory();
        let half = "x".repeat(MAX_BYTES / 2 - 1);
        assert!(storage.set("p", "k", &half));
        // Overwriting the same key: the old value no longer counts
        assert!(storage.set("p", "k", &half));
        assert!(!storage.set("p", "k2", &half), "两份合计超出上限");
        assert_eq!(storage.keys("p"), ["k"]);
        storage.remove("p", "k");
        assert!(storage.set("p", "k2", &half));
        // Plugins never affect each other
        assert!(storage.get("q", "k2").is_none());
    }

    #[test]
    fn concurrent_writers_lose_nothing() {
        let dir = temp_dir("threads");
        let storage = PluginStorage::new(Some(dir.clone()));
        let threads: Vec<_> = (0..8)
            .map(|t| {
                let storage = storage.clone();
                std::thread::spawn(move || {
                    for i in 0..50 {
                        storage.set("p", &format!("{t}-{i}"), "v");
                        storage.flush();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let again = PluginStorage::new(Some(dir.clone()));
        assert_eq!(again.keys("p").len(), 400);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flush_async_persists_and_exits_cleanly_on_drop() {
        let dir = temp_dir("async-drop");
        let storage = PluginStorage::new(Some(dir.clone()));
        let weak = Arc::downgrade(&storage.0);
        let flusher = storage.0.flusher.clone();
        assert!(storage.set("p", "k", "v"));
        storage.flush_async();
        // Wait for the background thread to persist while `storage` is still alive.
        let file = dir.join("plugin-storage/p.json");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !file.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"k":"v"}"#);
        // Dropping `storage` must not leak `Inner` or the background thread.
        drop(storage);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while (weak.strong_count() > 0 || Arc::strong_count(&flusher) > 1)
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(weak.strong_count(), 0, "Inner leaked after drop");
        assert_eq!(
            Arc::strong_count(&flusher),
            1,
            "background flush thread did not exit after drop"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
