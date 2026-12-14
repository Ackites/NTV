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
    time::Duration,
};

/// Backoff schedule for transient Windows rename/delete collisions (antivirus / search indexer).
const RETRY_DELAYS_MS: [u64; 3] = [10, 30, 80];

fn is_retryable_fs_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33)
        matches!(err.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn retry_transient<F>(mut op: F) -> io::Result<()>
where
    F: FnMut() -> io::Result<()>,
{
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(()) => return Ok(()),
            Err(err) if attempt < RETRY_DELAYS_MS.len() && is_retryable_fs_error(&err) => {
                thread::sleep(Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

/// Atomically renames `from` over `to`, retrying up to 3 times on transient Windows access-denied
/// or sharing-violation errors.
pub fn rename_atomic(from: &Path, to: &Path) -> io::Result<()> {
    retry_transient(|| fs::rename(from, to))
}

/// Writes `text` via a sibling `.tmp` file and atomically renames it into place.
pub fn write_atomic(path: &Path, text: &str) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text)?;
    if let Err(err) = rename_atomic(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// Atomically writes `Some(text)` or removes the file for `None` (ignoring `NotFound`).
pub fn write_or_remove(path: &Path, text: Option<&str>) -> io::Result<()> {
    match text {
        Some(text) => write_atomic(path, text),
        None => retry_transient(|| {
            fs::remove_file(path).or_else(|e| {
                if e.kind() == io::ErrorKind::NotFound {
                    Ok(())
                } else {
                    Err(e)
                }
            })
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

static WRITER: OnceLock<BackgroundWriter> = OnceLock::new();

impl BackgroundWriter {
    pub fn global() -> &'static Self {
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

    /// Waits until all queued and in-flight writes finish on disk without spawning the writer
    /// thread if no writes have ever been enqueued.
    pub fn flush_all_if_started() {
        if let Some(writer) = WRITER.get() {
            writer.flush_all();
        }
    }

    /// Waits until all queued and in-flight writes under `dir` finish on disk without spawning
    /// the writer thread if no writes have ever been enqueued.
    pub fn flush_dir_if_started(dir: &Path) {
        if let Some(writer) = WRITER.get() {
            writer.flush_dir(dir);
        }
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

    /// Waits until all queued and in-flight operations across all directories finish on disk.
    pub fn flush_all(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !state.pending.is_empty() || !state.writing.is_empty() {
            state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_transient_retries_up_to_three_times_and_stops_on_non_retryable() {
        let mut calls = 0usize;
        retry_transient(|| {
            calls += 1;
            if calls <= 3 {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "busy"))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(calls, 4);

        let mut exhausted = 0usize;
        let err = retry_transient(|| {
            exhausted += 1;
            Err(io::Error::new(io::ErrorKind::PermissionDenied, "locked"))
        })
        .unwrap_err();
        assert_eq!(exhausted, 4);
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        let mut immediate = 0usize;
        let err = retry_transient(|| {
            immediate += 1;
            Err(io::Error::new(io::ErrorKind::NotFound, "missing"))
        })
        .unwrap_err();
        assert_eq!(immediate, 1);
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
    }

    #[cfg(windows)]
    #[test]
    fn windows_sharing_and_lock_violations_are_retryable() {
        assert!(is_retryable_fs_error(&io::Error::from_raw_os_error(5)));
        assert!(is_retryable_fs_error(&io::Error::from_raw_os_error(32)));
        assert!(is_retryable_fs_error(&io::Error::from_raw_os_error(33)));
        assert!(!is_retryable_fs_error(&io::Error::from_raw_os_error(2)));
    }
}
