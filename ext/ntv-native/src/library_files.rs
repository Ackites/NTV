//! The library index file: the films scanned and the scrape results, possibly thousands, kept out of the 5 MB Storage (read and written by `store/library-index.ts`).
//!
//! It lives in `<app data dir>/library/index.json` (from [`nsh_core::data_dir`], which is available in synchronous native module calls and timer callbacks alike),
//! written to a temporary file and then renamed (so an exit halfway leaves it intact). Without an app data directory (`None`, in the headless tests and on the web) it stays in memory.
//!
//! Writes are offloaded to a single ordered background writer thread with write coalescing, while [`LibraryFiles::load`] remains 100% linearizable by consulting pending/in-flight
//! snapshots before falling back to disk — keeping multi-MB saves off the UI thread with zero persistent memory overhead once flushed.

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
};

use crate::i18n::tr;
use nsh_core::prelude::*;

/// The index file's size limit in bytes: beyond it the data is wrong and nothing is written.
const MAX_BYTES: usize = 32 << 20;

/// The copy in memory when there is no app data directory.
static MEMORY: Mutex<Option<String>> = Mutex::new(None);

#[derive(Default)]
struct WriterState {
    /// Latest queued (not yet picked up by the writer thread) snapshot per file path.
    pending: HashMap<PathBuf, Arc<String>>,
    /// Snapshot currently being flushed to disk per file path (kept only during the write).
    writing: HashMap<PathBuf, Arc<String>>,
}

struct BackgroundWriter {
    state: Mutex<WriterState>,
    cv: Condvar,
    started: bool,
}

impl BackgroundWriter {
    fn global() -> &'static Self {
        static WRITER: OnceLock<BackgroundWriter> = OnceLock::new();
        WRITER.get_or_init(|| {
            // Spawn the persistent single writer thread on first disk save.
            let started = thread::Builder::new()
                .name("ntv-library-io".into())
                .spawn(Self::run)
                .is_ok();
            BackgroundWriter {
                state: Mutex::default(),
                cv: Condvar::new(),
                started,
            }
        })
    }

    fn run() {
        let writer = Self::global();
        loop {
            let batch: Vec<(PathBuf, Arc<String>)> = {
                let mut state = writer.state.lock().unwrap_or_else(|e| e.into_inner());
                while state.pending.is_empty() {
                    state = writer.cv.wait(state).unwrap_or_else(|e| e.into_inner());
                }
                let drained: Vec<(PathBuf, Arc<String>)> = state.pending.drain().collect();
                for (path, text) in &drained {
                    state.writing.insert(path.clone(), text.clone());
                }
                drained
            };

            for (path, text) in batch {
                if let Err(e) = write_atomic(&path, &text) {
                    log::warn!("ntv.library: saving {} failed: {e}", path.display());
                }
                let mut state = writer.state.lock().unwrap_or_else(|e| e.into_inner());
                // Remove from `writing` only if this exact snapshot is still the active one.
                if matches!(state.writing.get(&path), Some(cur) if Arc::ptr_eq(cur, &text)) {
                    state.writing.remove(&path);
                }
                writer.cv.notify_all();
            }
        }
    }

    /// Enqueues `text` for atomic disk persistence, coalescing with any unstarted write for `path`.
    fn enqueue(&self, path: PathBuf, text: String) {
        if !self.started {
            if let Err(e) = write_atomic(&path, &text) {
                log::warn!("ntv.library: saving {} failed: {e}", path.display());
            }
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending.insert(path, Arc::new(text));
        self.cv.notify_all();
    }

    /// Returns the newest in-flight or queued snapshot for `path`, if any (linearizable read).
    fn latest(&self, path: &Path) -> Option<String> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .pending
            .get(path)
            .or_else(|| state.writing.get(path))
            .map(|s| (**s).clone())
    }

    /// Waits until all pending and in-flight writes have been committed to disk.
    #[cfg(test)]
    fn flush_all(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !state.pending.is_empty() || !state.writing.is_empty() {
            state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// The index file under the app data directory, an empty path counting as none.
fn file(data_dir: Option<PathBuf>) -> Option<PathBuf> {
    data_dir
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join("library").join("index.json"))
}

fn load_from(data_dir: Option<PathBuf>) -> Result<Option<String>, String> {
    match file(data_dir) {
        Some(path) => {
            if let Some(latest) = BackgroundWriter::global().latest(&path) {
                return Ok(Some(latest));
            }
            match fs::read_to_string(&path) {
                Ok(text) => Ok(Some(text)),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(tr!("library.read_failed", reason = e)),
            }
        }
        None => Ok(MEMORY
            .lock()
            .map_err(|_| tr!("library.memory_damaged"))?
            .clone()),
    }
}

fn save_to(data_dir: Option<PathBuf>, text: String) -> Result<(), String> {
    if text.len() > MAX_BYTES {
        return Err(tr!("library.too_large"));
    }
    match file(data_dir) {
        Some(path) => {
            BackgroundWriter::global().enqueue(path, text);
            Ok(())
        }
        None => {
            *MEMORY.lock().map_err(|_| tr!("library.memory_damaged"))? = Some(text);
            Ok(())
        }
    }
}

/// The library index file (the films scanned and the scrape results), read out and written whole.
#[module]
pub struct LibraryFiles;

#[module]
impl LibraryFiles {
    /// Reads the index (JSON text); null before there is one.
    pub fn load() -> Result<Option<String>, String> {
        load_from(nsh_core::data_dir())
    }

    /// Writes the index (replacing it whole).
    pub fn save(text: String) -> Result<(), String> {
        save_to(nsh_core::data_dir(), text)
    }
}

/// Writes a temporary file in the same directory and then renames it.
fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text)?;
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_temp_file_then_renames() {
        let dir = std::env::temp_dir().join(format!("ntv-library-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(load_from(Some(dir.clone())).unwrap(), None);
        save_to(Some(dir.clone()), "{\"a\":1}".into()).unwrap();
        save_to(Some(dir.clone()), "{\"a\":2}".into()).unwrap();
        // Linearizable immediate read before flush completes:
        assert_eq!(
            load_from(Some(dir.clone())).unwrap().as_deref(),
            Some("{\"a\":2}")
        );
        // After background writer flushes, disk matches and temp file is gone:
        BackgroundWriter::global().flush_all();
        assert_eq!(
            fs::read_to_string(dir.join("library").join("index.json")).unwrap(),
            "{\"a\":2}"
        );
        assert!(!dir.join("library").join("index.json.tmp").exists());
        assert_eq!(
            load_from(Some(dir.clone())).unwrap().as_deref(),
            Some("{\"a\":2}")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn falls_back_to_memory_without_data_dir() {
        save_to(Some(PathBuf::new()), "x".into()).unwrap();
        assert_eq!(load_from(None).unwrap().as_deref(), Some("x"));
    }

    #[test]
    #[ignore = "timing measurements, run by hand"]
    fn bench_library_files() {
        use std::time::Instant;
        let dir = std::env::temp_dir().join(format!("ntv-library-bench-{}", std::process::id()));
        let payload = "x".repeat(4 << 20); // 4 MiB JSON-sized payload
        let rounds = 20u32;
        save_to(Some(dir.clone()), payload.clone()).unwrap();
        let start = Instant::now();
        for _ in 0..rounds {
            save_to(Some(dir.clone()), payload.clone()).unwrap();
        }
        let each = start.elapsed() / rounds;
        println!(
            "{:<36} {:>8.3} ms",
            "LibraryFiles.save (4 MiB, caller)",
            each.as_secs_f64() * 1000.0
        );
        // Verify linearizable read right after save.
        assert_eq!(
            load_from(Some(dir.clone())).unwrap().map(|s| s.len()),
            Some(payload.len())
        );
        BackgroundWriter::global().flush_all();
        let _ = fs::remove_dir_all(&dir);
    }
}
