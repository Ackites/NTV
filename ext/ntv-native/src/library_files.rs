//! Library index file (`<app data dir>/library/index.json`): keeps large scan/scrape indices
//! outside the 5 MiB web Storage quota. Writes coalesce off the UI thread through
//! [`BackgroundWriter`] via atomic temp-file + rename so a crash mid-write never corrupts the
//! index, while [`load_from`] reads pending in-flight writes first for read-your-writes consistency.

use std::{fs, io, path::PathBuf, sync::Mutex};

use nsh_core::prelude::*;

use crate::i18n::tr;
use crate::infrastructure::atomic_io::BackgroundWriter;

const MAX_BYTES: usize = 32 << 20;

/// In-memory fallback when no app data directory is configured (headless tests / web).
static MEMORY: Mutex<Option<String>> = Mutex::new(None);

fn file(data_dir: Option<PathBuf>) -> Option<PathBuf> {
    data_dir
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join("library").join("index.json"))
}

fn load_from(data_dir: Option<PathBuf>) -> Result<Option<String>, String> {
    match file(data_dir) {
        Some(path) => {
            if let Some(latest) = BackgroundWriter::global().latest(&path) {
                return Ok(latest);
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
            BackgroundWriter::global().enqueue(path, Some(text));
            Ok(())
        }
        None => {
            *MEMORY.lock().map_err(|_| tr!("library.memory_damaged"))? = Some(text);
            Ok(())
        }
    }
}

/// Library index file exported to TSX.
#[module]
pub struct LibraryFiles;

#[module]
impl LibraryFiles {
    /// Reads the library index JSON text, or null before any index has been saved.
    pub fn load() -> Result<Option<String>, String> {
        load_from(nsh_core::data_dir())
    }

    /// Atomically replaces the library index JSON text.
    pub fn save(text: String) -> Result<(), String> {
        save_to(nsh_core::data_dir(), text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_temp_file_then_renames() {
        let dir = crate::test_support::ScratchDir::empty("library");
        let p = Some(dir.0.clone());
        assert_eq!(load_from(p.clone()).unwrap(), None);
        save_to(p.clone(), "{\"a\":1}".into()).unwrap();
        save_to(p.clone(), "{\"a\":2}".into()).unwrap();
        assert_eq!(load_from(p.clone()).unwrap().as_deref(), Some("{\"a\":2}"));
        BackgroundWriter::global().flush_all();
        assert_eq!(
            fs::read_to_string(dir.path().join("library").join("index.json")).unwrap(),
            "{\"a\":2}"
        );
        assert!(!dir.path().join("library").join("index.json.tmp").exists());
        assert_eq!(load_from(p).unwrap().as_deref(), Some("{\"a\":2}"));
    }

    #[test]
    fn falls_back_to_memory_without_data_dir() {
        save_to(Some(PathBuf::new()), "x".into()).unwrap();
        assert_eq!(load_from(None).unwrap().as_deref(), Some("x"));
    }
}
