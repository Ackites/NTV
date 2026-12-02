//! The library index file: the films scanned and the scrape results, possibly thousands, kept out of the 5 MB Storage (read and written by `store/library-index.ts`).
//!
//! It lives in `<app data dir>/library/index.json`, written to a temporary file and then renamed (so an exit halfway leaves it intact).
//! The app data directory is passed in by the caller (TSX's `process.dataDir`), since nsh's `data_dir()` only works while the engine is entering a component's reactive runtime
//! and fails in a timer callback, where the library writes after merging. Without an app data directory (`null`, in the headless tests and on the web) it stays in memory.
//! Reading and writing are quick (a few MB of JSON text) and done on the caller's thread.

use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};

use crate::i18n::tr;
use nsh_core::prelude::*;

/// The index file's size limit in bytes: beyond it the data is wrong and nothing is written.
const MAX_BYTES: usize = 32 << 20;

/// The copy in memory when there is no app data directory.
static MEMORY: Mutex<Option<String>> = Mutex::new(None);

/// The index file under the app data directory, an empty directory counting as none.
fn file(data_dir: Option<String>) -> Option<PathBuf> {
    data_dir
        .filter(|d| !d.is_empty())
        .map(|d| Path::new(&d).join("library").join("index.json"))
}

/// The library index file (the films scanned and the scrape results), read out and written whole. `data_dir` is the app data directory (`process.dataDir`).
#[module]
pub struct LibraryFiles;

#[module]
impl LibraryFiles {
    /// Reads the index (JSON text); null before there is one.
    pub fn load(data_dir: Option<String>) -> Result<Option<String>, String> {
        match file(data_dir) {
            Some(path) => match fs::read_to_string(&path) {
                Ok(text) => Ok(Some(text)),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(tr!("library.read_failed", reason = e)),
            },
            None => Ok(MEMORY
                .lock()
                .map_err(|_| tr!("library.memory_damaged"))?
                .clone()),
        }
    }

    /// Writes the index (replacing it whole).
    pub fn save(data_dir: Option<String>, text: String) -> Result<(), String> {
        if text.len() > MAX_BYTES {
            return Err(tr!("library.too_large"));
        }
        match file(data_dir) {
            Some(path) => {
                write_atomic(&path, &text).map_err(|e| tr!("library.save_failed", reason = e))
            }
            None => {
                *MEMORY.lock().map_err(|_| tr!("library.memory_damaged"))? = Some(text);
                Ok(())
            }
        }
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
        let data_dir = Some(dir.to_string_lossy().into_owned());
        assert_eq!(LibraryFiles::load(data_dir.clone()).unwrap(), None);
        LibraryFiles::save(data_dir.clone(), "{\"a\":1}".into()).unwrap();
        LibraryFiles::save(data_dir.clone(), "{\"a\":2}".into()).unwrap();
        assert_eq!(
            LibraryFiles::load(data_dir).unwrap().as_deref(),
            Some("{\"a\":2}")
        );
        assert!(!dir.join("library").join("index.json.tmp").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn falls_back_to_memory_without_data_dir() {
        LibraryFiles::save(Some(String::new()), "x".into()).unwrap();
        assert_eq!(LibraryFiles::load(None).unwrap().as_deref(), Some("x"));
    }
}
