//! External subtitle pairing: matches directory subtitle files (.srt, .ass, .ssa, .vtt, .sup,
//! .sub, .idx, .smi, .sami, .ttml, .dfxp, .lrc) to classified videos using indexed stem prefix
//! lookup and episode/movie fallbacks.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::classify::{ShelfEntry, Work, WorkKind};
use super::parse::parse_name;
use super::subtitle_label::{describe, is_label_word, is_separator};
use super::words::normalize;
use crate::domain::subtitle::SubtitleFormat;

/// One subtitle paired with a video.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkSubtitle {
    /// Index of the subtitle file in `entries`.
    pub index: usize,
    pub format: SubtitleFormat,
    /// Display name ("简体中文", "英语 SDH"); absent when the filename conveys no tag.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// BCP 47 language code (zh-Hans, en); absent when unrecognized.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<&'static str>,
}

/// Position of a video inside `works`: `(work, line, file)`.
type Position = (usize, usize, usize);

/// Pairs directory subtitles with recognized videos in `works` (Chinese tracks ordered first).
pub(super) fn attach(works: &mut [Work], entries: &[ShelfEntry]) {
    let raw_candidates: Vec<(usize, Option<usize>, &str, SubtitleFormat)> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| !e.dir)
        .filter_map(|(index, e)| {
            let (stem, ext) = e.name.rsplit_once('.')?;
            if stem.is_empty() {
                return None;
            }
            Some((index, e.folder, stem, SubtitleFormat::from_extension(ext)?))
        })
        .collect();
    if raw_candidates.is_empty() {
        return;
    }
    // VobSub subtitles consist of a matched `.idx` index + `.sub` binary payload in the same
    // folder: keep only `.idx` so the player does not show duplicate tracks, while preserving
    // standalone `.sub` text subtitles (MicroDVD/SubViewer).
    let idx_stems: HashSet<(Option<usize>, String)> = raw_candidates
        .iter()
        .filter(|&&(_, _, _, fmt)| fmt == SubtitleFormat::Idx)
        .map(|&(_, folder, stem, _)| (folder, stem.to_ascii_lowercase()))
        .collect();
    let candidates: Vec<(usize, &str, SubtitleFormat)> = raw_candidates
        .into_iter()
        .filter(|&(_, folder, stem, fmt)| {
            !(fmt == SubtitleFormat::Sub
                && idx_stems.contains(&(folder, stem.to_ascii_lowercase())))
        })
        .map(|(index, _, stem, fmt)| (index, stem, fmt))
        .collect();

    let mut videos: Vec<(Position, Option<u32>)> = Vec::new();
    let mut by_stem: HashMap<String, Vec<Position>> = HashMap::new();
    let mut by_episode: HashMap<u32, Vec<usize>> = HashMap::new();
    for (w, work) in works.iter().enumerate() {
        for (l, line) in work.lines.iter().enumerate() {
            for (f, file) in line.files.iter().enumerate() {
                let name = entries[file.index].name.as_str();
                let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
                let at = (w, l, f);
                let v_idx = videos.len();
                videos.push((at, work.season));
                if !stem.is_empty() {
                    by_stem
                        .entry(stem.to_ascii_lowercase())
                        .or_default()
                        .push(at);
                }
                if work.kind == WorkKind::Tv
                    && let Some(ep) = file.episode
                {
                    by_episode.entry(ep).or_default().push(v_idx);
                }
            }
        }
    }
    if videos.is_empty() {
        return;
    }

    let show_count = works
        .iter()
        .filter(|w| w.kind == WorkKind::Tv && w.folder.is_none() && !w.lines.is_empty())
        .count();
    let lone_movie = lone_movie(works);
    let show_titles: Vec<Vec<String>> = if show_count > 1 {
        works
            .iter()
            .map(|w| {
                std::iter::once(&w.title)
                    .chain(&w.aliases)
                    .map(|n| normalize(n))
                    .filter(|n| !n.is_empty())
                    .collect()
            })
            .collect()
    } else {
        Vec::new()
    };

    let mut found: Vec<(Position, WorkSubtitle)> = Vec::new();
    let mut lower_buf = String::new();
    for &(index, stem, format) in &candidates {
        let (hits, label) = match by_prefix_indexed(stem, &by_stem, &mut lower_buf) {
            Some((hits, label)) => (hits.to_vec(), label),
            None => {
                let (core, label) = split_label(stem);
                let parsed = parse_name(core);
                let hits = match (parsed.episode, lone_movie) {
                    (Some(ep), _) if show_count > 0 => {
                        let norm = (show_count > 1 && !parsed.title.is_empty())
                            .then(|| normalize(&parsed.title));
                        by_episode
                            .get(&ep)
                            .into_iter()
                            .flatten()
                            .filter_map(|&v_idx| {
                                let (at, season) = videos[v_idx];
                                let season_ok = parsed.season.is_none()
                                    || season.is_none()
                                    || parsed.season == season;
                                if !season_ok {
                                    return None;
                                }
                                if show_count > 1 {
                                    let t = norm.as_deref()?;
                                    if !show_titles[at.0]
                                        .iter()
                                        .any(|n| n.contains(t) || t.contains(n.as_str()))
                                    {
                                        return None;
                                    }
                                }
                                Some(at)
                            })
                            .collect()
                    }
                    (_, Some(movie)) => videos
                        .iter()
                        .filter(|(at, _)| at.0 == movie)
                        .map(|&(at, _)| at)
                        .collect(),
                    _ => Vec::new(),
                };
                (hits, label)
            }
        };
        if hits.is_empty() {
            continue;
        }
        let (name, language) = describe(label);
        for at in hits {
            found.push((
                at,
                WorkSubtitle {
                    index,
                    format,
                    name: name.clone(),
                    language,
                },
            ));
        }
    }

    for ((w, l, f), subtitle) in found {
        works[w].lines[l].files[f].subtitles.push(subtitle);
    }
    for file in works
        .iter_mut()
        .flat_map(|w| &mut w.lines)
        .flat_map(|l| &mut l.files)
    {
        if file.subtitles.len() > 1 {
            file.subtitles.sort_by(|a, b| {
                (rank(a.language), &entries[a.index].name)
                    .cmp(&(rank(b.language), &entries[b.index].name))
            });
        }
    }
}

/// Index in `works` of the sole un-split movie in the directory.
fn lone_movie(works: &[Work]) -> Option<usize> {
    let mut own = works
        .iter()
        .enumerate()
        .filter(|(_, w)| w.folder.is_none() && !w.disc);
    match (own.next(), own.next()) {
        (Some((i, w)), None)
            if w.kind == WorkKind::Movie && w.lines.iter().all(|l| l.files.len() == 1) =>
        {
            Some(i)
        }
        _ => None,
    }
}

/// Rule 1: checks full stem then walks backwards across separator boundaries for the longest match.
fn by_prefix_indexed<'c, 'm>(
    stem: &'c str,
    by_stem: &'m HashMap<String, Vec<Position>>,
    lower_buf: &mut String,
) -> Option<(&'m [Position], &'c str)> {
    if stem.is_empty() {
        return None;
    }
    lower_buf.clear();
    lower_buf.push_str(stem);
    lower_buf.make_ascii_lowercase();
    if let Some(hits) = by_stem.get(lower_buf.as_str()) {
        return Some((hits.as_slice(), ""));
    }
    stem.char_indices().rev().find_map(|(idx, ch)| {
        (idx > 0 && is_separator(ch))
            .then(|| {
                by_stem
                    .get(&lower_buf[..idx])
                    .map(|h| (h.as_slice(), &stem[idx..]))
            })
            .flatten()
    })
}

/// Splits trailing language/descriptor tag words from a filename stem.
fn split_label(stem: &str) -> (&str, &str) {
    let mut cut = stem.len();
    while cut > 0 {
        let head = stem[..cut].trim_end_matches(is_separator);
        let sep = head.char_indices().rev().find(|(_, c)| is_separator(*c));
        let word = &head[sep.map_or(0, |(i, c)| i + c.len_utf8())..];
        if word.is_empty() || !is_label_word(word) {
            break;
        }
        cut = sep.map_or(0, |(i, _)| i);
    }
    (&stem[..cut], &stem[cut..])
}

fn rank(language: Option<&str>) -> u8 {
    match language {
        Some("zh-Hans") => 0,
        Some("zh-Hant") => 1,
        Some("zh") => 2,
        Some(_) => 3,
        None => 4,
    }
}
