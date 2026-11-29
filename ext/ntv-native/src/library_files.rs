//! The library index file: the films scanned and the scrape results, possibly thousands, kept out of the 5 MB Storage (read and written by `store/library-index.ts`).
//!

use std::{fs, io, path::PathBuf, sync::Mutex};

use nsh_core::prelude::*;

/// The index file's size limit in bytes: beyond it the data is wrong and nothing is written.
const MAX_BYTES: usize = 32 << 20;

/// The copy in memory when there is no app data directory.
static MEMORY: Mutex<Option<String>> = Mutex::new(None);

fn file() -> Option<PathBuf> {
    data_dir().map(|d| d.join("library").join("index.json"))
}

#[module]
pub struct LibraryFiles;

#[module]
impl LibraryFiles {
    /// Reads the index (JSON text); null before there is one.
    pub fn load() -> Result<Option<String>, String> {
        match file() {
            Some(path) => match fs::read_to_string(&path) {
                Ok(text) => Ok(Some(text)),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(format!("读不了片库：{e}")),
            },
            None => Ok(MEMORY
                .lock()
                .map_err(|_| "片库内存数据损坏".to_owned())?
                .clone()),
        }
    }

    /// Writes the index (replacing it whole).
    pub fn save(text: String) -> Result<(), String> {
        if text.len() > MAX_BYTES {
            return Err("片库太大，没有保存".to_owned());
        }
        match file() {
            Some(path) => write_atomic(&path, &text).map_err(|e| format!("保存片库失败：{e}")),
            None => {
                *MEMORY.lock().map_err(|_| "片库内存数据损坏".to_owned())? = Some(text);
                Ok(())
            }
        }
    }
}

/// Writes a temporary file in the same directory and then renames it.
fn write_atomic(path: &PathBuf, text: &str) -> io::Result<()> {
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
    fn 先写临时文件再改名() {
        let dir = std::env::temp_dir().join(format!("ntv-library-{}", std::process::id()));
        let path = dir.join("library").join("index.json");
        write_atomic(&path, "{\"a\":1}").unwrap();
        write_atomic(&path, "{\"a\":2}").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\"a\":2}");
        assert!(!path.with_extension("json.tmp").exists());
        fs::remove_dir_all(&dir).unwrap();
    }
}
