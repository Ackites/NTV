//! Sidecar cover image pairing: matches directory image files (`.jpg`, `.jpeg`, `.png`, `.webp`)
//! to classified works in O(N + M) time using indexed stem lookup.
//!
//! Pairing order (most specific wins):
//! 1. Exact video stem match (`<stem>.<ext>`, `<stem>-poster.<ext>`, `<stem>-thumb.<ext>`,
//!    `<stem>-fanart.<ext>`) for movie/series works; `<folder_name>` (and `-poster`/`-thumb`/`-fanart`)
//!    for season-folder works (`work.folder`).
//! 2. Folder cover (`poster.*`, `cover.*`, `folder.*`, `thumb.*`, `backdrop.*`, `fanart.*`)
//!    for single-work directories and disc directories (`BDMV` / `VIDEO_TS`).

use std::collections::HashMap;

use super::classify::{ShelfEntry, Work};
use super::words::ascii_lower;

/// Sidecar suffixes matched after a video/folder stem, ordered by preference.
const STEM_SUFFIXES: &[&str] = &["", "-poster", "-thumb", "-fanart"];

/// Directory-level cover filenames matched for single-work or disc directories, ordered by preference.
const FOLDER_COVERS: &[&str] = &["poster", "cover", "folder", "thumb", "backdrop", "fanart"];

/// Pairs directory image files with recognized works in `works`.
pub(super) fn attach(works: &mut [Work], entries: &[ShelfEntry]) {
    if works.is_empty() {
        return;
    }

    // Index every eligible top-level image file by lowercase stem, keeping the highest-priority
    // extension (`jpg` > `jpeg` > `png` > `webp`) and earliest entry on ties.
    let mut by_stem: HashMap<String, (u8, usize)> = HashMap::new();
    for (index, entry) in entries.iter().enumerate() {
        if entry.dir || entry.folder.is_some() || entry.name.starts_with('.') {
            continue;
        }
        let Some((stem, ext)) = entry.name.rsplit_once('.') else {
            continue;
        };
        if stem.is_empty() {
            continue;
        }
        let Some(ext_rank) = image_ext_rank(ext) else {
            continue;
        };
        let key = stem.to_lowercase();
        match by_stem.get_mut(&key) {
            Some(best) => {
                if (ext_rank, index) < *best {
                    *best = (ext_rank, index);
                }
            }
            None => {
                by_stem.insert(key, (ext_rank, index));
            }
        }
    }

    if by_stem.is_empty() {
        return;
    }

    let mut probe = String::new();
    for work in works.iter_mut() {
        if let Some(dir_idx) = work.folder {
            let folder_name = entries[dir_idx].name.trim();
            if !folder_name.is_empty() {
                work.cover = best_for_stem(folder_name, &by_stem, &mut probe).map(|(_, idx)| idx);
            }
            continue;
        }

        let mut best: Option<(usize, usize, usize, u8, usize)> = None;
        for (line_idx, line) in work.lines.iter().enumerate() {
            for (file_idx, file) in line.files.iter().enumerate() {
                let name = entries[file.index].name.as_str();
                let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
                if stem.is_empty() {
                    continue;
                }
                if let Some((suffix_rank, ext_rank, img_idx)) =
                    best_with_ranks(stem, &by_stem, &mut probe)
                {
                    let candidate = (suffix_rank, line_idx, file_idx, ext_rank, img_idx);
                    if best.is_none_or(|cur| candidate < cur) {
                        best = Some(candidate);
                    }
                }
            }
        }
        work.cover = best.map(|(_, _, _, _, img_idx)| img_idx);
    }

    // Single-work and disc directories fall back to standard folder cover filenames.
    if works.len() == 1 && works[0].cover.is_none() {
        works[0].cover = FOLDER_COVERS
            .iter()
            .find_map(|&name| by_stem.get(name).map(|&(_, idx)| idx));
    }
}

/// Extension preference rank for supported sidecar cover image formats (case-insensitive).
#[inline]
fn image_ext_rank(ext: &str) -> Option<u8> {
    let mut buf = [0u8; 8];
    match ascii_lower(ext, &mut buf)? {
        "jpg" => Some(0),
        "jpeg" => Some(1),
        "png" => Some(2),
        "webp" => Some(3),
        _ => None,
    }
}

fn best_for_stem(
    stem: &str,
    by_stem: &HashMap<String, (u8, usize)>,
    probe: &mut String,
) -> Option<(u8, usize)> {
    best_with_ranks(stem, by_stem, probe).map(|(_, ext_rank, idx)| (ext_rank, idx))
}

/// Checks `<stem>`, `<stem>-poster`, `<stem>-thumb`, `<stem>-fanart` in preference order.
fn best_with_ranks(
    stem: &str,
    by_stem: &HashMap<String, (u8, usize)>,
    probe: &mut String,
) -> Option<(usize, u8, usize)> {
    probe.clear();
    for ch in stem.chars() {
        probe.extend(ch.to_lowercase());
    }
    let base_len = probe.len();
    for (suffix_rank, suffix) in STEM_SUFFIXES.iter().enumerate() {
        probe.truncate(base_len);
        probe.push_str(suffix);
        if let Some(&(ext_rank, idx)) = by_stem.get(probe.as_str()) {
            return Some((suffix_rank, ext_rank, idx));
        }
    }
    None
}
