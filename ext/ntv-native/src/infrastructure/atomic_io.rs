//! Shared atomic file persistence with a single coalescing background writer thread.
//!
//! Used by both [`crate::library_files::LibraryFiles`] and [`super::script::PluginStorage`] so
//! multi-MB writes stay off UI/worker threads while reads remain linearizable via [`BackgroundWriter::latest`].

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
};

/// Writes `text` via a sibling `.tmp` file and atomically renames it into place.
pub fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text)?;
    fs::rename(&tmp, path)
}

/// Atomically writes `Some(text)` or removes the file for `None` (ignoring `NotFound`).
pub fn write_or_remove(path: &Path, text: Option<&str>) -> io::Result<()> {
    match text {
        Some(text) => write_atomic(path, text),
        None => fs::remove_file(path).or_else(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                Ok(())
            } else {
                Err(e)
            }
        }),
    }
}

/// Pending or in-flight file payload: `Some` to write atomically, `None` to remove.
type Entry = Arc<Option<String>>;

#[derive(Default)]
struct State {
    pending: HashMap<PathBuf, Entry>,
    writing: HashMap<PathBuf, Entry>,
}

/// Process-wide single-thread coalescing atomic file writer.
pub struct BackgroundWriter {
    state: Mutex<State>,
    cv: Condvar,
    started: bool,
}

impl BackgroundWriter {
    pub fn global() -> &'static Self {
        static WRITER: OnceLock<BackgroundWriter> = OnceLock::new();
        WRITER.get_or_init(|| {
            let started = thread::Builder::new()
                .name("ntv-file-io".into())
                .spawn(Self::run)
                .is_ok();
            Self {
                state: Mutex::default(),
                cv: Condvar::new(),
                started,
            }
        })
    }

    fn run() {
        let writer = Self::global();
        loop {
            let batch: Vec<(PathBuf, Entry)> = {
                let mut state = writer.state.lock().unwrap_or_else(|e| e.into_inner());
                while state.pending.is_empty() {
                    state = writer.cv.wait(state).unwrap_or_else(|e| e.into_inner());
                }
                let drained: Vec<_> = state.pending.drain().collect();
                for (path, entry) in &drained {
                    state.writing.insert(path.clone(), entry.clone());
                }
                drained
            };
            for (path, entry) in batch {
                if let Err(e) = write_or_remove(&path, entry.as_deref()) {
                    log::warn!("ntv.io: saving {} failed: {e}", path.display());
                }
                let mut state = writer.state.lock().unwrap_or_else(|e| e.into_inner());
                if matches!(state.writing.get(&path), Some(cur) if Arc::ptr_eq(cur, &entry)) {
                    state.writing.remove(&path);
                }
                writer.cv.notify_all();
            }
        }
    }

    /// Enqueues an atomic write (`Some`) or removal (`None`), coalescing with any unstarted entry.
    pub fn enqueue(&self, path: PathBuf, content: Option<String>) {
        if !self.started {
            if let Err(e) = write_or_remove(&path, content.as_deref()) {
                log::warn!("ntv.io: saving {} failed: {e}", path.display());
            }
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending.insert(path, Arc::new(content));
        self.cv.notify_all();
    }

    /// Returns the newest queued or in-flight operation for `path` (for linearizable reads).
    pub fn latest(&self, path: &Path) -> Option<Option<String>> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .pending
            .get(path)
            .or_else(|| state.writing.get(path))
            .map(|e| (**e).clone())
    }

    /// Waits until all queued and in-flight operations under `dir` have finished on disk.
    pub fn flush_dir(&self, dir: &Path) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while state.pending.keys().any(|p| p.starts_with(dir))
            || state.writing.keys().any(|p| p.starts_with(dir))
        {
            state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }

    #[cfg(test)]
    pub fn flush_all(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !state.pending.is_empty() || !state.writing.is_empty() {
            state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
}
