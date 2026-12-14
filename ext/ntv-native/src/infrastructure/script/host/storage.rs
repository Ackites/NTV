//! Global `storage`: the plugin's own persistent key-values, isolated by plugin id so plugins
//! cannot see each other's. Holds login state, refreshed tokens, directory caches, and so on
//! (each call gets a fresh script environment, so top-level JS variables do not survive).
//!
//! - `storage.get(key)` -> string or `null`; `storage.set(key, value)` (value must be a string);
//!   `storage.remove(key)`; `storage.keys()` -> all keys.
//! - Each plugin has a total limit of [`MAX_BYTES`] and `set` throws beyond it.
//!
//! [`PluginStorage`] keeps one in-memory copy shared across all plugin threads, reading
//! `<app data dir>/plugin-storage/<plugin id>.json` lazily on first access. Writes mutate memory
//! first and mark the plugin dirty; when a call ends the worker triggers a background flush via
//! [`crate::infrastructure::atomic_io::BackgroundWriter`], writing once per call atomically
//! (temp file + rename) so a power cut midway leaves no broken file.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

use rquickjs::{Coerced, Ctx, Exception, Function, Object, Value as JsValue};

use super::{host, js_error};
use crate::i18n::tr;
use crate::infrastructure::atomic_io::BackgroundWriter;

/// Per-plugin byte quota (sum of all key and value byte lengths).
pub const MAX_BYTES: usize = 256 * 1024;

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
    buckets: HashMap<String, Bucket>,
    dirty: HashSet<String>,
}

struct Inner {
    dir: Option<PathBuf>,
    state: Mutex<State>,
    /// Serializes snapshot + enqueue so a later flush always enqueues a newer snapshot after an
    /// earlier one, and a synchronous flush waits for any in-flight async snapshot to enqueue
    /// before calling `flush_dir`.
    writer: Mutex<()>,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        // Only in-memory work runs under the lock; even after a panic elsewhere the data stays usable.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn take_dirty_entries(&self, dir: &Path) -> Vec<(PathBuf, Option<String>)> {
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
                // Manifest validation limits plugin ids to `[a-z0-9._-]` (no Windows device names).
                (dir.join(format!("{plugin}.json")), text)
            })
            .collect()
    }

    /// Enqueues all dirty plugin buckets to the shared background writer; waits for disk commit if `sync`.
    fn flush_dirty(&self, sync: bool) {
        let Some(dir) = &self.dir else {
            self.lock().dirty.clear();
            return;
        };
        if !sync && self.lock().dirty.is_empty() {
            return;
        }
        {
            // Hold `writer` while snapshotting and enqueueing: a concurrent `flush_async()` that
            // already drained `state.dirty` must finish enqueueing before `sync` calls `flush_dir`.
            let _writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
            for (path, text) in self.take_dirty_entries(dir) {
                BackgroundWriter::global().enqueue(path, text);
            }
        }
        if sync {
            BackgroundWriter::flush_dir_if_started(dir);
        }
    }

    /// Serializes with any in-flight `flush_async()` under `writer` and enqueues remaining dirty
    /// buckets without spawning `BackgroundWriter` when nothing is dirty.
    fn drain_dirty_for_shutdown(&self) {
        let Some(dir) = &self.dir else {
            self.lock().dirty.clear();
            return;
        };
        let _writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        for (path, text) in self.take_dirty_entries(dir) {
            BackgroundWriter::global().enqueue(path, text);
        }
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.flush_dirty(true);
    }
}

/// Shared plugin storage handle (`Clone` bumps an `Arc` refcount).
#[derive(Clone)]
pub struct PluginStorage(Arc<Inner>);

impl PluginStorage {
    pub fn new(data_dir: Option<PathBuf>) -> Self {
        Self(Arc::new(Inner {
            dir: data_dir.map(|d| d.join("plugin-storage")),
            state: Mutex::default(),
            writer: Mutex::default(),
        }))
    }

    #[cfg(test)]
    pub fn memory() -> Self {
        Self::new(None)
    }

    pub fn get(&self, plugin: &str, key: &str) -> Option<String> {
        self.with(plugin, |b, _| b.entries.get(key).cloned())
    }

    pub fn set(&self, plugin: &str, key: &str, value: &str) -> bool {
        self.with(plugin, |b, dirty| {
            let written = b.set(key, value);
            *dirty |= written;
            written
        })
    }

    pub fn remove(&self, plugin: &str, key: &str) {
        self.with(plugin, |b, dirty| *dirty |= b.remove(key));
    }

    pub fn keys(&self, plugin: &str) -> Vec<String> {
        self.with(plugin, |b, _| b.entries.keys().cloned().collect())
    }

    pub fn clear(&self, plugin: &str) {
        let mut state = self.0.lock();
        state.buckets.insert(plugin.to_owned(), Bucket::default());
        state.dirty.insert(plugin.to_owned());
    }

    /// Flushes dirty buckets and waits until all pending disk writes under this directory commit.
    #[cfg(any(test, feature = "cli"))]
    pub fn flush(&self) {
        self.0.flush_dirty(true);
    }

    /// Enqueues dirty buckets onto the background writer without blocking the caller.
    pub fn flush_async(&self) {
        self.0.flush_dirty(false);
    }

    /// Serializes with any concurrent [`Self::flush_async`] and enqueues remaining dirty buckets
    /// so a subsequent [`BackgroundWriter::flush_all_if_started`] waits for every write.
    pub fn drain_dirty_for_shutdown(&self) {
        self.0.drain_dirty_for_shutdown();
    }

    fn with<T>(&self, plugin: &str, f: impl FnOnce(&mut Bucket, &mut bool) -> T) -> T {
        let mut loaded = None;
        loop {
            let mut state = self.0.lock();
            if let Some(bucket) = state.buckets.get_mut(plugin) {
                let mut dirty = false;
                let value = f(bucket, &mut dirty);
                if dirty {
                    state.dirty.insert(plugin.to_owned());
                }
                return value;
            }
            if let Some(from_file) = loaded.take() {
                state.buckets.insert(plugin.to_owned(), from_file);
                continue;
            }
            drop(state);
            loaded = Some(Bucket::new(self.read(plugin)));
        }
    }

    fn read(&self, plugin: &str) -> BTreeMap<String, String> {
        let Some(dir) = &self.0.dir else {
            return BTreeMap::new();
        };
        let path = dir.join(format!("{plugin}.json"));
        let text = match BackgroundWriter::global().latest(&path) {
            Some(latest) => latest,
            None => std::fs::read_to_string(&path).ok(),
        };
        text.and_then(|t| serde_json::from_str(&t).ok())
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
    use crate::test_support::ScratchDir;

    #[test]
    fn writes_persist_on_flush_and_reload() {
        let dir = ScratchDir::empty("storage-flush");
        let storage = PluginStorage::new(Some(dir.0.clone()));
        assert!(storage.set("p", "a", "1"));
        assert!(storage.set("p", "b", "2"));
        storage.remove("p", "b");
        let file = dir.path().join("plugin-storage/p.json");
        assert!(!file.exists(), "must not write before flush");
        storage.flush();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"a":"1"}"#);
        assert!(!dir.path().join("plugin-storage/p.json.tmp").exists());
        let again = PluginStorage::new(Some(dir.0.clone()));
        assert_eq!(again.get("p", "a").as_deref(), Some("1"));
        assert_eq!(again.keys("p"), ["a"]);
        again.clear("p");
        again.flush();
        assert!(!file.exists());
    }

    #[test]
    fn quota_counts_bytes_once_per_key() {
        let storage = PluginStorage::memory();
        let half = "x".repeat(MAX_BYTES / 2 - 1);
        assert!(storage.set("p", "k", &half));
        assert!(storage.set("p", "k", &half));
        assert!(!storage.set("p", "k2", &half));
        assert_eq!(storage.keys("p"), ["k"]);
        storage.remove("p", "k");
        assert!(storage.set("p", "k2", &half));
        assert!(storage.get("q", "k2").is_none());
    }

    #[test]
    fn concurrent_writers_lose_nothing() {
        let dir = ScratchDir::empty("storage-threads");
        let storage = PluginStorage::new(Some(dir.0.clone()));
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
        let again = PluginStorage::new(Some(dir.0.clone()));
        assert_eq!(again.keys("p").len(), 400);
    }

    #[test]
    fn flush_async_persists_and_exits_cleanly_on_drop() {
        let dir = ScratchDir::empty("storage-async-drop");
        let storage = PluginStorage::new(Some(dir.0.clone()));
        let weak = Arc::downgrade(&storage.0);
        assert!(storage.set("p", "k", "v"));
        storage.flush_async();
        let file = dir.path().join("plugin-storage/p.json");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !file.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"k":"v"}"#);
        drop(storage);
        assert_eq!(weak.strong_count(), 0, "Inner leaked after drop");
    }

    #[test]
    fn drain_dirty_for_shutdown_waits_for_concurrent_flush_before_background_flush() {
        let dir = ScratchDir::empty("storage-shutdown-race");
        let storage = PluginStorage::new(Some(dir.0.clone()));
        let file = dir.path().join("plugin-storage").join("p.json");

        // Simulate a worker thread mid-`flush_async()`: holding `writer`, already drained `dirty`,
        // about to enqueue onto `BackgroundWriter`.
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let worker_storage = storage.clone();
        let worker_file = file.clone();
        let worker = std::thread::spawn(move || {
            let _guard = worker_storage.0.writer.lock().unwrap();
            locked_tx.send(()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(40));
            BackgroundWriter::global().enqueue(worker_file, Some(r#"{"from":"worker"}"#.into()));
        });

        locked_rx.recv().unwrap();
        // `dirty` is empty here, yet `drain_dirty_for_shutdown` must serialize on `writer` so
        // `flush_all_if_started` cannot return before the worker's write is enqueued and committed.
        storage.drain_dirty_for_shutdown();
        BackgroundWriter::flush_all_if_started();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            r#"{"from":"worker"}"#
        );
        worker.join().unwrap();
    }
}
