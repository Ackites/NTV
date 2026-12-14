//! Cross-platform filesystem storage adapter for `librqbit` that sanitizes Windows-invalid
//! torrent file and directory names while preserving `librqbit`'s native sparse-file I/O.
//!
//! BitTorrent metainfo only rejects `..` traversal; real-world torrents frequently contain
//! characters or names rejected by Windows filesystems (`:`, `?`, `*`, `"`, `<`, `>`, `|`,
//! ASCII control bytes, trailing dots/spaces, or DOS device names such as `CON`/`NUL`/`AUX`).
//! Wrapping [`FilesystemStorageFactory`] remaps on-disk cache paths deterministically without
//! altering the display filenames reported in [`crate::TorrentInspection`] or playback URLs.

use std::{
    any::TypeId,
    collections::HashSet,
    io::IoSlice,
    path::{Component, Path, PathBuf},
    sync::Mutex,
};

use librqbit::{
    ManagedTorrentShared, TorrentMetadata,
    file_info::FileInfo,
    storage::{
        BoxStorageFactory, StorageFactory, StorageFactoryExt, TorrentStorage,
        filesystem::FilesystemStorageFactory,
    },
};

/// Upper bound on a single sanitized path component (UTF-8 characters), leaving ample headroom
/// below NTFS's 255-unit component limit and Windows `MAX_PATH`.
const MAX_COMPONENT_CHARS: usize = 180;

/// [`StorageFactory`] wrapper that remaps Windows-invalid torrent paths onto safe on-disk names.
#[derive(Default, Clone, Copy)]
pub struct SanitizingStorageFactory {
    inner: FilesystemStorageFactory,
}

impl StorageFactory for SanitizingStorageFactory {
    type Storage = SanitizingStorage;

    fn create(
        &self,
        shared: &ManagedTorrentShared,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<Self::Storage> {
        let inner = self.inner.create(shared, metadata)?;
        let sanitized_paths = sanitize_file_paths(&metadata.file_infos);
        Ok(SanitizingStorage {
            inner: Box::new(inner),
            sanitized_paths,
            attempted_dirs: Mutex::new(HashSet::new()),
        })
    }

    fn is_type_id(&self, type_id: TypeId) -> bool {
        self.inner.is_type_id(type_id) || TypeId::of::<Self>() == type_id
    }

    fn clone_box(&self) -> BoxStorageFactory {
        self.boxed()
    }
}

/// [`TorrentStorage`] wrapper delegating all file I/O to `librqbit`'s filesystem storage under
/// sanitized relative paths.
pub struct SanitizingStorage {
    inner: Box<dyn TorrentStorage>,
    sanitized_paths: Vec<PathBuf>,
    /// Sanitized directories that have previously succeeded in `remove_directory_if_empty`.
    ///
    /// `FilesystemStorage::remove_directory_if_empty` returns `Ok(())` both when removing an empty
    /// directory and when skipping a still-non-empty directory. Always delegating ensures a
    /// collapsed directory (e.g. `Dir:1` and `Dir?1` -> `Dir_1`) is removed once its last file is
    /// gone, while suppressing the redundant "is not a directory" error on subsequent collapsed
    /// aliases after an earlier call already deleted it.
    attempted_dirs: Mutex<HashSet<PathBuf>>,
}

impl TorrentStorage for SanitizingStorage {
    fn init(
        &mut self,
        shared: &ManagedTorrentShared,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<()> {
        let sanitized_paths = sanitize_file_paths(&metadata.file_infos);
        let file_infos: Vec<FileInfo> = metadata
            .file_infos
            .iter()
            .zip(sanitized_paths.iter())
            .map(|(fi, mapped)| {
                let mut cloned = fi.clone();
                cloned.relative_filename = mapped.clone();
                cloned
            })
            .collect();
        let sanitized_meta = TorrentMetadata {
            info: metadata.info.clone(),
            torrent_bytes: metadata.torrent_bytes.clone(),
            info_bytes: metadata.info_bytes.clone(),
            file_infos,
        };
        self.sanitized_paths = sanitized_paths;
        self.inner.init(shared, &sanitized_meta)
    }

    fn pread_exact(&self, file_id: usize, offset: u64, buf: &mut [u8]) -> anyhow::Result<()> {
        self.inner.pread_exact(file_id, offset, buf)
    }

    fn pwrite_all(&self, file_id: usize, offset: u64, buf: &[u8]) -> anyhow::Result<()> {
        self.inner.pwrite_all(file_id, offset, buf)
    }

    fn pwrite_all_vectored(
        &self,
        file_id: usize,
        offset: u64,
        bufs: [IoSlice<'_>; 2],
    ) -> anyhow::Result<usize> {
        self.inner.pwrite_all_vectored(file_id, offset, bufs)
    }

    fn remove_file(&self, file_id: usize, filename: &Path) -> anyhow::Result<()> {
        let mapped = self
            .sanitized_paths
            .get(file_id)
            .cloned()
            .unwrap_or_else(|| sanitize_relative_path(filename, true));
        self.inner.remove_file(file_id, &mapped)
    }

    fn remove_directory_if_empty(&self, path: &Path) -> anyhow::Result<()> {
        if path.as_os_str().is_empty() {
            return self.inner.remove_directory_if_empty(path);
        }
        let mapped = sanitize_relative_path(path, false);
        match self.inner.remove_directory_if_empty(&mapped) {
            Ok(()) => {
                self.attempted_dirs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(mapped);
                Ok(())
            }
            Err(err) => {
                let already_seen = self
                    .attempted_dirs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(&mapped);
                if already_seen && err.to_string().contains("is not a directory") {
                    Ok(())
                } else {
                    Err(err)
                }
            }
        }
    }

    fn ensure_file_length(&self, file_id: usize, length: u64) -> anyhow::Result<()> {
        self.inner.ensure_file_length(file_id, length)
    }

    fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
        Ok(Box::new(Self {
            inner: self.inner.take()?,
            sanitized_paths: self.sanitized_paths.clone(),
            attempted_dirs: Mutex::new(HashSet::new()),
        }))
    }
}

/// Sanitizes every non-padding file's relative path in `file_infos`, disambiguating case-insensitive
/// collisions so distinct torrent files never alias on disk.
pub(crate) fn sanitize_file_paths(file_infos: &[FileInfo]) -> Vec<PathBuf> {
    let mut claimed: HashSet<String> = HashSet::with_capacity(file_infos.len());
    let mut result = Vec::with_capacity(file_infos.len());

    for (file_id, fi) in file_infos.iter().enumerate() {
        if fi.attrs.padding {
            result.push(fi.relative_filename.clone());
            continue;
        }
        let base = sanitize_relative_path(&fi.relative_filename, true);
        let mut candidate = base.clone();
        let mut attempt = 0usize;
        while !claimed.insert(case_insensitive_key(&candidate)) {
            candidate = disambiguate_path(&base, file_id, attempt);
            attempt += 1;
        }
        result.push(candidate);
    }
    result
}

/// Sanitizes every normal component of a relative torrent path.
pub(crate) fn sanitize_relative_path(path: &Path, last_is_file: bool) -> PathBuf {
    let raw_components: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();

    if raw_components.is_empty() {
        return PathBuf::from("_");
    }

    let last_idx = raw_components.len() - 1;
    let mut out = PathBuf::new();
    for (idx, part) in raw_components.iter().enumerate() {
        let is_file = last_is_file && idx == last_idx;
        out.push(sanitize_component(part, is_file));
    }
    out
}

/// Sanitizes a single path component so it is valid on Windows NTFS/FAT/exFAT as well as POSIX.
pub(crate) fn sanitize_component(raw: &str, is_file: bool) -> String {
    let replaced: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();

    // Windows strips/rejects trailing dots and spaces on both files and directories.
    let trimmed = replaced.trim_end_matches(['.', ' ']);
    let mut safe = if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "_".to_owned()
    } else {
        trimmed.to_owned()
    };

    // Windows treats reserved DOS device names (case-insensitive, with or without extension)
    // as device handles rather than regular files.
    let first_stem = safe.split('.').next().unwrap_or(&safe);
    if is_windows_reserved_name(first_stem) {
        safe.insert(0, '_');
    }

    clamp_component_len(safe, is_file)
}

fn clamp_component_len(name: String, is_file: bool) -> String {
    if name.chars().count() <= MAX_COMPONENT_CHARS {
        return name;
    }
    if is_file && let Some((stem, ext)) = split_short_extension(&name) {
        let ext_len = ext.chars().count();
        let budget = MAX_COMPONENT_CHARS.saturating_sub(ext_len + 1).max(1);
        let truncated: String = stem.chars().take(budget).collect();
        let clean_stem = truncated.trim_end_matches(['.', ' ']);
        let stem_out = if clean_stem.is_empty() {
            "_"
        } else {
            clean_stem
        };
        return format!("{stem_out}.{ext}");
    }
    let truncated: String = name.chars().take(MAX_COMPONENT_CHARS).collect();
    let cleaned = truncated.trim_end_matches(['.', ' ']);
    if cleaned.is_empty() {
        "_".to_owned()
    } else {
        cleaned.to_owned()
    }
}

fn disambiguate_path(base: &Path, file_id: usize, attempt: usize) -> PathBuf {
    let suffix = if attempt == 0 {
        format!("_{file_id}")
    } else {
        format!("_{file_id}_{attempt}")
    };
    let file_name = base
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "_".to_owned());

    let new_name = if let Some((stem, ext)) = split_short_extension(&file_name) {
        let ext_len = ext.chars().count();
        let suffix_len = suffix.chars().count();
        let budget = MAX_COMPONENT_CHARS
            .saturating_sub(ext_len + suffix_len + 1)
            .max(1);
        let kept_stem: String = stem.chars().take(budget).collect();
        format!("{kept_stem}{suffix}.{ext}")
    } else {
        let budget = MAX_COMPONENT_CHARS
            .saturating_sub(suffix.chars().count())
            .max(1);
        let kept: String = file_name.chars().take(budget).collect();
        format!("{kept}{suffix}")
    };

    match base.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(new_name),
        _ => PathBuf::from(new_name),
    }
}

fn split_short_extension(name: &str) -> Option<(&str, &str)> {
    let (stem, ext) = name.rsplit_once('.')?;
    let ext_len = ext.chars().count();
    (!stem.is_empty() && (1..=16).contains(&ext_len)).then_some((stem, ext))
}

fn case_insensitive_key(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn is_windows_reserved_name(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

#[cfg(test)]
mod tests {
    use librqbit::FileDetailsAttrs;

    use super::*;

    fn file_info(rel: &str, padding: bool) -> FileInfo {
        FileInfo {
            relative_filename: PathBuf::from(rel),
            offset_in_torrent: 0,
            piece_range: 0..1,
            attrs: FileDetailsAttrs {
                symlink: false,
                hidden: false,
                padding,
                executable: false,
            },
            len: 1024,
        }
    }

    #[test]
    fn valid_filenames_and_cjk_paths_are_unchanged() {
        assert_eq!(
            sanitize_relative_path(Path::new("Season 01/中文片名 [1080p].mkv"), true),
            PathBuf::from("Season 01").join("中文片名 [1080p].mkv")
        );
        assert_eq!(
            sanitize_component("Movie.2024.WEB-DL.mkv", true),
            "Movie.2024.WEB-DL.mkv"
        );
    }

    #[test]
    fn sanitizes_windows_invalid_chars_trailing_dots_and_reserved_names() {
        assert_eq!(
            sanitize_component("Show: Part 1? <HD> | \"Cut\"*.mkv", true),
            "Show_ Part 1_ _HD_ _ _Cut__.mkv"
        );
        assert_eq!(
            sanitize_component("clip\t\x01\x1f.mp4", true),
            "clip___.mp4"
        );
        assert_eq!(sanitize_component("trailing...", false), "trailing");
        assert_eq!(sanitize_component("trailing   ", false), "trailing");
        assert_eq!(sanitize_component("...", false), "_");

        for (raw, expected) in [
            ("CON", "_CON"),
            ("con.mkv", "_con.mkv"),
            ("nul.part1.mp4", "_nul.part1.mp4"),
            ("AUX", "_AUX"),
            ("prn.txt", "_prn.txt"),
            ("COM1.srt", "_COM1.srt"),
            ("lpt9", "_lpt9"),
        ] {
            assert_eq!(sanitize_component(raw, true), expected, "raw={raw}");
        }
    }

    #[test]
    fn clamps_overlong_components_while_preserving_extension() {
        let long = format!("{}.mkv", "a".repeat(260));
        let out = sanitize_component(&long, true);
        assert!(out.chars().count() <= MAX_COMPONENT_CHARS);
        assert!(out.ends_with(".mkv"), "got {out}");
    }

    #[test]
    fn disambiguates_sanitization_and_case_insensitive_collisions() {
        let infos = vec![
            file_info("Season:1/ep:1.mkv", false),
            file_info("Season?1/ep?1.mkv", false),
            file_info("Season_1/EP_1.MKV", false),
            file_info(".pad/0", true),
        ];
        let mapped = sanitize_file_paths(&infos);
        assert_eq!(mapped.len(), 4);
        assert_eq!(mapped[0], PathBuf::from("Season_1").join("ep_1.mkv"));
        assert_eq!(mapped[1], PathBuf::from("Season_1").join("ep_1_1.mkv"));
        assert_eq!(mapped[2], PathBuf::from("Season_1").join("EP_1_2.MKV"));
        assert_eq!(mapped[3], PathBuf::from(".pad/0"));

        let keys: HashSet<String> = mapped[..3]
            .iter()
            .map(|p| case_insensitive_key(p))
            .collect();
        assert_eq!(keys.len(), 3);
    }

    #[test]
    fn preserves_filesystem_storage_factory_type_id() {
        let factory = SanitizingStorageFactory::default().boxed();
        assert!(factory.is_type_id(TypeId::of::<FilesystemStorageFactory>()));
        assert!(factory.is_type_id(TypeId::of::<SanitizingStorageFactory>()));
    }

    #[test]
    fn sequential_and_batch_removal_of_collapsed_subdirs_cleans_up_empty_dir() {
        use std::fs;

        // Minimal TorrentStorage mirroring librqbit's FilesystemStorage::remove_directory_if_empty.
        struct LocalDirStorage {
            root: PathBuf,
        }

        impl TorrentStorage for LocalDirStorage {
            fn init(
                &mut self,
                _: &ManagedTorrentShared,
                _: &TorrentMetadata,
            ) -> anyhow::Result<()> {
                Ok(())
            }
            fn pread_exact(&self, _: usize, _: u64, _: &mut [u8]) -> anyhow::Result<()> {
                Ok(())
            }
            fn pwrite_all(&self, _: usize, _: u64, _: &[u8]) -> anyhow::Result<()> {
                Ok(())
            }
            fn remove_file(&self, _: usize, filename: &Path) -> anyhow::Result<()> {
                fs::remove_file(self.root.join(filename))?;
                Ok(())
            }
            fn remove_directory_if_empty(&self, path: &Path) -> anyhow::Result<()> {
                let full = self.root.join(path);
                if !full.is_dir() {
                    anyhow::bail!("cannot remove dir: {full:?} is not a directory");
                }
                if fs::read_dir(&full)?.count() == 0 {
                    fs::remove_dir(&full)?;
                }
                Ok(())
            }
            fn ensure_file_length(&self, _: usize, _: u64) -> anyhow::Result<()> {
                Ok(())
            }
            fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
                Ok(Box::new(Self {
                    root: self.root.clone(),
                }))
            }
        }

        let mut rnd = [0u8; 8];
        getrandom::fill(&mut rnd).unwrap();
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let root = std::env::temp_dir().join(format!("ntv-torrent-collapse-{suffix}"));
        let collapsed = root.join("Dir_1");
        fs::create_dir_all(&collapsed).unwrap();
        fs::write(collapsed.join("a.mkv"), b"1").unwrap();
        fs::write(collapsed.join("b.mkv"), b"2").unwrap();

        let infos = vec![
            file_info("Dir:1/a.mkv", false),
            file_info("Dir?1/b.mkv", false),
        ];
        let storage = SanitizingStorage {
            inner: Box::new(LocalDirStorage { root: root.clone() }),
            sanitized_paths: sanitize_file_paths(&infos),
            attempted_dirs: Mutex::new(HashSet::new()),
        };

        // Never-seen missing directory still errors out.
        assert!(
            storage
                .remove_directory_if_empty(Path::new("Missing:Dir"))
                .is_err()
        );

        // Sequential removal: removing Dir:1 while b.mkv still resides in Dir_1 succeeds as a
        // non-empty no-op, and removing Dir?1 after b.mkv is deleted must actually delete Dir_1.
        storage.remove_file(0, Path::new("Dir:1/a.mkv")).unwrap();
        storage
            .remove_directory_if_empty(Path::new("Dir:1"))
            .unwrap();
        assert!(
            collapsed.exists(),
            "non-empty collapsed dir must stay until last file goes"
        );

        storage.remove_file(1, Path::new("Dir?1/b.mkv")).unwrap();
        storage
            .remove_directory_if_empty(Path::new("Dir?1"))
            .unwrap();
        assert!(
            !collapsed.exists(),
            "empty collapsed dir must be removed after last file goes"
        );

        // A third collapsed alias after Dir_1 was already removed succeeds idempotently.
        storage
            .remove_directory_if_empty(Path::new("Dir*1"))
            .unwrap();

        let _ = fs::remove_dir_all(&root);
    }
}
