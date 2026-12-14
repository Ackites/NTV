//! Bounded on-disk torrent cache accounting and LRU eviction.
//!
//! Each embedded torrent stores its files under `<cache_dir>/<info_hash>/`. Access timestamps are
//! recorded in `<cache_dir>/.ntv_lru.json` (with filesystem modification time as fallback),
//! allowing deterministic LRU eviction of inactive torrent directories while strictly protecting
//! active torrent handles.

use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::ErrorKind,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::{config::CacheUsage, i18n::tr};

const LRU_INDEX_FILE: &str = ".ntv_lru.json";

/// Summary of an LRU eviction pass.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EvictionReport {
    /// Folder names (infoHashes) deleted during this pass, oldest first.
    pub evicted: Vec<String>,
    /// Remaining cache bytes on disk after eviction.
    pub remaining_bytes: u64,
}

#[derive(Debug, Clone)]
struct CacheEntry {
    name: String,
    bytes: u64,
    last_used_ms: u64,
}

/// Computes total on-disk usage and entry count under `cache_dir`.
pub fn compute_cache_usage(cache_dir: &Path, limit_bytes: u64) -> Result<CacheUsage, String> {
    let entries = scan_entries(cache_dir)?;
    let bytes = entries
        .iter()
        .fold(0u64, |acc, e| acc.saturating_add(e.bytes));
    let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    Ok(CacheUsage {
        bytes,
        limit_bytes,
        entries: count,
    })
}

/// Records an access timestamp (milliseconds since Unix epoch) for `entry_name` in the LRU index.
pub fn touch_entry(cache_dir: &Path, entry_name: &str, now_ms: u64) -> Result<(), String> {
    fs::create_dir_all(cache_dir).map_err(|e| tr!("torrent.cache_io_failed", reason = e))?;
    let mut index = read_lru_index(cache_dir);
    index.insert(entry_name.to_owned(), now_ms);
    write_lru_index(cache_dir, &index)
}

/// Current wall-clock time in milliseconds since Unix epoch.
pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Plans which least-recently-used inactive torrent folders should be evicted to bring total
/// disk usage `<= max_bytes`, without modifying the filesystem.
///
/// Callers that hold an active `librqbit::Session` should delete the returned infoHashes from
/// the session first (releasing open file handles) before calling [`remove_entries`].
pub fn plan_lru_eviction(
    cache_dir: &Path,
    max_bytes: u64,
    protected: &HashSet<String>,
) -> Result<Vec<String>, String> {
    let mut entries = scan_entries(cache_dir)?;
    let mut total_bytes = entries
        .iter()
        .fold(0u64, |acc, e| acc.saturating_add(e.bytes));
    if total_bytes <= max_bytes {
        return Ok(Vec::new());
    }

    // Oldest first; deterministic tie-breaker on folder name.
    entries.sort_by(|a, b| {
        a.last_used_ms
            .cmp(&b.last_used_ms)
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut candidates = Vec::new();
    for entry in entries {
        if total_bytes <= max_bytes {
            break;
        }
        if protected.contains(&entry.name) {
            continue;
        }
        total_bytes = total_bytes.saturating_sub(entry.bytes);
        candidates.push(entry.name);
    }
    Ok(candidates)
}

/// Removes the specified torrent cache subdirectories and prunes their timestamps from the LRU index.
pub fn remove_entries(cache_dir: &Path, names: &[String]) -> Result<EvictionReport, String> {
    if names.is_empty() {
        let usage = compute_cache_usage(cache_dir, 0)?;
        return Ok(EvictionReport {
            evicted: Vec::new(),
            remaining_bytes: usage.bytes,
        });
    }

    let mut index = read_lru_index(cache_dir);
    let mut evicted = Vec::with_capacity(names.len());
    let mut index_dirty = false;

    for name in names {
        let path = cache_dir.join(name);
        if let Err(err) = fs::remove_dir_all(&path)
            && err.kind() != ErrorKind::NotFound
        {
            log::warn!("ntv-torrent: failed to evict cache entry {:?}: {err}", path);
            continue;
        }
        if index.remove(name).is_some() {
            index_dirty = true;
        }
        evicted.push(name.clone());
    }

    if index_dirty {
        let _ = write_lru_index(cache_dir, &index);
    }

    let remaining_bytes = scan_entries(cache_dir)?
        .iter()
        .fold(0u64, |acc, e| acc.saturating_add(e.bytes));
    Ok(EvictionReport {
        evicted,
        remaining_bytes,
    })
}

/// Removes the least-recently-used inactive torrent folders until total bytes `<= max_bytes`.
///
/// Any folder name present in `protected` is never removed, even if it alone exceeds `max_bytes`.
#[cfg(test)]
pub fn evict_lru(
    cache_dir: &Path,
    max_bytes: u64,
    protected: &HashSet<String>,
) -> Result<EvictionReport, String> {
    let candidates = plan_lru_eviction(cache_dir, max_bytes, protected)?;
    remove_entries(cache_dir, &candidates)
}

/// Deletes a single torrent cache folder and forgets its LRU timestamp.
pub fn remove_entry(cache_dir: &Path, entry_name: &str) -> Result<(), String> {
    let path = cache_dir.join(entry_name);
    match fs::remove_dir_all(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(tr!("torrent.cache_io_failed", reason = e)),
    }
    let mut index = read_lru_index(cache_dir);
    if index.remove(entry_name).is_some() {
        let _ = write_lru_index(cache_dir, &index);
    }
    Ok(())
}

/// Removes all torrent cache subdirectories not in `protected`.
pub fn clear_cache_dir(
    cache_dir: &Path,
    protected: &HashSet<String>,
) -> Result<Vec<String>, String> {
    let entries = scan_entries(cache_dir)?;
    let mut index = read_lru_index(cache_dir);
    let mut removed = Vec::new();

    for entry in entries {
        if protected.contains(&entry.name) {
            continue;
        }
        let path = cache_dir.join(&entry.name);
        match fs::remove_dir_all(&path) {
            Ok(()) => {
                index.remove(&entry.name);
                removed.push(entry.name);
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                index.remove(&entry.name);
            }
            Err(e) => return Err(tr!("torrent.cache_io_failed", reason = e)),
        }
    }

    if cache_dir.exists() {
        if index.is_empty() {
            let _ = fs::remove_file(cache_dir.join(LRU_INDEX_FILE));
        } else {
            let _ = write_lru_index(cache_dir, &index);
        }
    }

    Ok(removed)
}

fn scan_entries(cache_dir: &Path) -> Result<Vec<CacheEntry>, String> {
    let read_dir = match fs::read_dir(cache_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(tr!("torrent.cache_io_failed", reason = e)),
    };

    let index = read_lru_index(cache_dir);
    let mut entries = Vec::new();
    for item in read_dir {
        let Ok(item) = item else { continue };
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let name = item.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = item.path();
        let (bytes, latest_mtime) = dir_size_and_mtime(&path);
        let last_used_ms = index.get(&name).copied().unwrap_or(latest_mtime);
        entries.push(CacheEntry {
            name,
            bytes,
            last_used_ms,
        });
    }
    Ok(entries)
}

fn dir_size_and_mtime(dir: &Path) -> (u64, u64) {
    let mut total_bytes = 0u64;
    let mut latest_mtime = path_mtime_ms(dir);
    let mut stack = vec![dir.to_path_buf()];

    while let Some(current) = stack.pop() {
        let Ok(rd) = fs::read_dir(&current) else {
            continue;
        };
        for item in rd.flatten() {
            let path = item.path();
            let Ok(meta) = item.metadata() else { continue };
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
                .unwrap_or(0);
            if mtime > latest_mtime {
                latest_mtime = mtime;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                total_bytes = total_bytes.saturating_add(meta.len());
            }
        }
    }
    (total_bytes, latest_mtime)
}

fn path_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn read_lru_index(cache_dir: &Path) -> BTreeMap<String, u64> {
    let path = cache_dir.join(LRU_INDEX_FILE);
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_lru_index(cache_dir: &Path, index: &BTreeMap<String, u64>) -> Result<(), String> {
    let path = cache_dir.join(LRU_INDEX_FILE);
    let tmp = cache_dir.join(".ntv_lru.json.tmp");
    let data =
        serde_json::to_string(index).map_err(|e| tr!("torrent.cache_io_failed", reason = e))?;
    fs::write(&tmp, data).map_err(|e| tr!("torrent.cache_io_failed", reason = e))?;
    if let Err(err) = fs::rename(&tmp, &path) {
        let _ = fs::remove_file(&tmp);
        return Err(tr!("torrent.cache_io_failed", reason = err));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let mut rnd = [0u8; 8];
            getrandom::fill(&mut rnd).unwrap();
            let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
            let dir = std::env::temp_dir().join(format!("ntv-torrent-{tag}-{suffix}"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_entry(root: &Path, hash: &str, bytes: usize, ts: u64) {
        let dir = root.join(hash);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("video.mkv"), vec![0xAB; bytes]).unwrap();
        touch_entry(root, hash, ts).unwrap();
    }

    #[test]
    fn lru_eviction_removes_oldest_inactive_and_protects_active_handle() {
        let tmp = TempDir::new("lru");
        let oldest_active = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let second_oldest = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let third_oldest = "cccccccccccccccccccccccccccccccccccccccc";
        let newest = "dddddddddddddddddddddddddddddddddddddddd";

        write_entry(&tmp.0, oldest_active, 400, 100);
        write_entry(&tmp.0, second_oldest, 400, 200);
        write_entry(&tmp.0, third_oldest, 400, 300);
        write_entry(&tmp.0, newest, 400, 400);

        let before = compute_cache_usage(&tmp.0, 900).unwrap();
        assert_eq!(before.bytes, 1600);
        assert_eq!(before.entries, 4);

        // Protect the oldest entry (active playback) and enforce 900-byte cap.
        let protected = HashSet::from([oldest_active.to_owned()]);
        let report = evict_lru(&tmp.0, 900, &protected).unwrap();

        assert_eq!(
            report.evicted,
            vec![second_oldest.to_owned(), third_oldest.to_owned()]
        );
        assert_eq!(report.remaining_bytes, 800);
        assert!(tmp.0.join(oldest_active).exists());
        assert!(!tmp.0.join(second_oldest).exists());
        assert!(!tmp.0.join(third_oldest).exists());
        assert!(tmp.0.join(newest).exists());

        let after = compute_cache_usage(&tmp.0, 900).unwrap();
        assert_eq!(after.bytes, 800);
        assert_eq!(after.entries, 2);
    }

    #[test]
    fn lru_eviction_never_deletes_protected_entry_even_when_exceeding_budget() {
        let tmp = TempDir::new("lru-protect");
        let active = "1111111111111111111111111111111111111111";
        let inactive = "2222222222222222222222222222222222222222";

        write_entry(&tmp.0, active, 1000, 100);
        write_entry(&tmp.0, inactive, 500, 200);

        let protected = HashSet::from([active.to_owned()]);
        let report = evict_lru(&tmp.0, 200, &protected).unwrap();

        assert_eq!(report.evicted, vec![inactive.to_owned()]);
        assert_eq!(report.remaining_bytes, 1000);
        assert!(tmp.0.join(active).exists());
        assert!(!tmp.0.join(inactive).exists());
    }

    #[test]
    fn plan_lru_eviction_is_read_only_and_overwrite_index_is_atomic() {
        let tmp = TempDir::new("lru-plan");
        let a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        write_entry(&tmp.0, a, 500, 100);
        write_entry(&tmp.0, b, 500, 200);
        // Repeated touches overwrite `.ntv_lru.json` atomically without leaving `.tmp`.
        touch_entry(&tmp.0, b, 250).unwrap();
        assert!(!tmp.0.join(".ntv_lru.json.tmp").exists());

        let candidates = plan_lru_eviction(&tmp.0, 600, &HashSet::new()).unwrap();
        assert_eq!(candidates, vec![a.to_owned()]);
        assert!(tmp.0.join(a).exists(), "planning must not remove dirs");

        let report = remove_entries(&tmp.0, &candidates).unwrap();
        assert_eq!(report.evicted, vec![a.to_owned()]);
        assert_eq!(report.remaining_bytes, 500);
        assert!(!tmp.0.join(a).exists());
        assert!(tmp.0.join(b).exists());
    }
}
