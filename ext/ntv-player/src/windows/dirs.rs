//! App directory capture and resolution for the Windows player backend.
//!
//! `nsh_core::cache_dir()` and `nsh_core::data_dir()` are thread-local to NSH's engine thread and
//! return `None` on the Win32 UI thread where `NativeComponent` factories execute. Calling
//! [`record_engine_dirs`] from engine-thread module entrypoints (e.g. `Texts::set_language`) caches
//! the resolved paths so subtitle cache and captured covers match `crate::covers::CoverStore`.

use std::{
    path::PathBuf,
    sync::{Mutex, OnceLock},
};

const COVERS_SUBDIR: &str = "ntv-covers";

#[derive(Default, Clone)]
struct RecordedDirs {
    cache_dir: Option<PathBuf>,
    data_dir: Option<PathBuf>,
}

static ENGINE_DIRS: Mutex<RecordedDirs> = Mutex::new(RecordedDirs {
    cache_dir: None,
    data_dir: None,
});

/// Directory layout used by `WindowsPlayer` and `WindowsPlayerHost`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PlayerDirs {
    pub(super) cache_root: PathBuf,
    pub(super) cover_cache_dir: PathBuf,
    pub(super) cover_custom_dir: PathBuf,
}

/// Captures NSH's engine-thread `cache_dir` and `data_dir` for later Win32 UI-thread reads.
pub(crate) fn record_engine_dirs(cache_dir: Option<PathBuf>, data_dir: Option<PathBuf>) {
    let mut guard = ENGINE_DIRS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(dir) = cache_dir.filter(|p| !p.as_os_str().is_empty()) {
        guard.cache_dir = Some(dir);
    }
    if let Some(dir) = data_dir.filter(|p| !p.as_os_str().is_empty()) {
        guard.data_dir = Some(dir);
    }
}

/// Resolves player cache and cover storage directories for the active process.
pub(super) fn resolve_player_dirs() -> PlayerDirs {
    let recorded = ENGINE_DIRS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let cache_dir = recorded
        .cache_dir
        .or_else(|| nsh_core::cache_dir().filter(|p| !p.as_os_str().is_empty()));
    let data_dir = recorded
        .data_dir
        .or_else(|| nsh_core::data_dir().filter(|p| !p.as_os_str().is_empty()));
    dirs_from_inputs(cache_dir, data_dir, fallback_root())
}

fn fallback_root() -> PathBuf {
    static FALLBACK: OnceLock<PathBuf> = OnceLock::new();
    FALLBACK
        .get_or_init(|| std::env::temp_dir().join(format!("ntv-player-win-{}", std::process::id())))
        .clone()
}

/// Pure directory calculation matching `crate::covers`'s `host_store_from_dirs` layout.
fn dirs_from_inputs(
    cache_dir: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    fallback: PathBuf,
) -> PlayerDirs {
    let data_root = data_dir
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(fallback);
    let cache_root = cache_dir
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| data_root.join("cache"));
    let cover_cache_dir = cache_root.join(COVERS_SUBDIR);
    let cover_custom_dir = data_root.join("files").join(COVERS_SUBDIR);
    PlayerDirs {
        cache_root,
        cover_cache_dir,
        cover_custom_dir,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dirs_match_cover_store_layout_with_and_without_cache_dir() {
        let fb = PathBuf::from(r"C:\Temp\fb");
        let both = dirs_from_inputs(
            Some(PathBuf::from(r"C:\Users\u\AppData\Local\com.ntv.app")),
            Some(PathBuf::from(r"C:\Users\u\AppData\Roaming\com.ntv.app")),
            fb.clone(),
        );
        assert_eq!(
            both.cache_root,
            PathBuf::from(r"C:\Users\u\AppData\Local\com.ntv.app")
        );
        assert_eq!(
            both.cover_cache_dir,
            PathBuf::from(r"C:\Users\u\AppData\Local\com.ntv.app\ntv-covers")
        );
        assert_eq!(
            both.cover_custom_dir,
            PathBuf::from(r"C:\Users\u\AppData\Roaming\com.ntv.app\files\ntv-covers")
        );

        let data_only = dirs_from_inputs(
            None,
            Some(PathBuf::from(r"C:\Users\u\AppData\Roaming\com.ntv.app")),
            fb.clone(),
        );
        assert_eq!(
            data_only.cache_root,
            PathBuf::from(r"C:\Users\u\AppData\Roaming\com.ntv.app\cache")
        );
        assert_eq!(
            data_only.cover_cache_dir,
            PathBuf::from(r"C:\Users\u\AppData\Roaming\com.ntv.app\cache\ntv-covers")
        );

        let neither = dirs_from_inputs(None, None, fb.clone());
        assert_eq!(neither.cache_root, fb.join("cache"));
        assert_eq!(
            neither.cover_custom_dir,
            fb.join("files").join("ntv-covers")
        );
    }
}
