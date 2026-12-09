//! External subtitle pairing: the subtitle files in a directory (.srt / .ass / .ssa / .vtt) paired with the recognized videos (called once classify has grouped the works).
//!
//! Uses pre-built O(1) hash indices (`by_stem` for Rule 1 prefix matching from longest separator
//! boundary backwards, and `by_episode` for Rule 2 episode matching) plus episode numbers carried
//! directly from `group_videos` (zero duplicate `parse_name` calls).

use std::collections::HashMap;

use serde::Serialize;

use super::classify::{ShelfEntry, Work, WorkKind};
use super::parse::parse_name;
use super::subtitle_label::{describe, is_label_word, is_separator};
use super::words::normalize;

/// The subtitle format: the player picks its parser by it (ASS / SSA go to libass).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleFormat {
    Srt,
    Ass,
    Vtt,
}

/// One subtitle paired with a video.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkSubtitle {
    /// The index of the subtitle file in `entries`.
    pub index: usize,
    pub format: SubtitleFormat,
    /// The display name ("简体中文", "英语 SDH"); absent when the file name says nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The language code (BCP 47: zh-Hans, en); absent when it cannot be recognized.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<&'static str>,
}

/// One subtitle file in the directory.
struct Candidate<'a> {
    index: usize,
    /// The file name without its extension.
    stem: &'a str,
    format: SubtitleFormat,
}

/// Where a video sits in `works`: (work, line, file).
type Position = (usize, usize, usize);

/// One video in a line: where it sits in `works` plus the information pairing needs.
struct Video {
    at: Position,
    season: Option<u32>,
}

/// Pairs the directory's subtitles with the videos of each line in `works` (written into `WorkFile::subtitles`, Chinese first).
pub(super) fn attach(works: &mut [Work], entries: &[ShelfEntry]) {
    let candidates: Vec<Candidate> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| !e.dir)
        .filter_map(|(index, e)| {
            let (stem, format) = subtitle_of(&e.name)?;
            Some(Candidate {
                index,
                stem,
                format,
            })
        })
        .collect();
    if candidates.is_empty() {
        return;
    }

    // Build O(1) stem and episode lookup indices in a single pass over `works` (zero re-parsing).
    let mut videos: Vec<Video> = Vec::new();
    let mut by_stem: HashMap<String, Vec<Position>> = HashMap::new();
    let mut by_episode: HashMap<u32, Vec<usize>> = HashMap::new();
    for (w, work) in works.iter().enumerate() {
        for (l, line) in work.lines.iter().enumerate() {
            for (f, file) in line.files.iter().enumerate() {
                let name = entries[file.index].name.as_str();
                let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
                let at = (w, l, f);
                let v_idx = videos.len();
                videos.push(Video {
                    at,
                    season: work.season,
                });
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
    // Pre-normalize show titles/aliases once only when multiple shows exist (needed for Rule 2 disambiguation).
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
    for c in &candidates {
        let (hits, label) = match by_prefix_indexed(c, &by_stem, &mut lower_buf) {
            Some((hits, label)) => (hits.to_vec(), label),
            None => {
                let (core, label) = split_label(c.stem);
                let parsed = parse_name(core);
                let hits: Vec<Position> = match (parsed.episode, lone_movie) {
                    (Some(episode), _) if show_count > 0 => {
                        let norm_title = (show_count > 1 && !parsed.title.is_empty())
                            .then(|| normalize(&parsed.title));
                        by_episode
                            .get(&episode)
                            .into_iter()
                            .flatten()
                            .filter_map(|&v_idx| {
                                let v = &videos[v_idx];
                                let season_ok = parsed.season.is_none()
                                    || v.season.is_none()
                                    || parsed.season == v.season;
                                if !season_ok {
                                    return None;
                                }
                                if show_count > 1 {
                                    let t = norm_title.as_deref()?;
                                    let titles = &show_titles[v.at.0];
                                    if !titles
                                        .iter()
                                        .any(|n| n.contains(t) || t.contains(n.as_str()))
                                    {
                                        return None;
                                    }
                                }
                                Some(v.at)
                            })
                            .collect()
                    }
                    (_, Some(movie)) => videos
                        .iter()
                        .filter(|v| v.at.0 == movie)
                        .map(|v| v.at)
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
                    index: c.index,
                    format: c.format,
                    name: name.clone(),
                    language,
                },
            ));
        }
    }

    for ((w, l, f), subtitle) in found {
        works[w].lines[l].files[f].subtitles.push(subtitle);
    }
    for work in works.iter_mut() {
        for line in &mut work.lines {
            for file in &mut line.files {
                if file.subtitles.len() > 1 {
                    file.subtitles.sort_by(|a, b| {
                        (rank(a.language), &entries[a.index].name)
                            .cmp(&(rank(b.language), &entries[b.index].name))
                    });
                }
            }
        }
    }
}

/// A subtitle file: its name without the extension and its format; None for subtitles the player cannot use (including image subtitles such as sub / idx / sup).
#[inline]
fn subtitle_of(name: &str) -> Option<(&str, SubtitleFormat)> {
    let (stem, extension) = name.rsplit_once('.')?;
    let format = if extension.eq_ignore_ascii_case("srt") {
        SubtitleFormat::Srt
    } else if extension.eq_ignore_ascii_case("ass") || extension.eq_ignore_ascii_case("ssa") {
        SubtitleFormat::Ass
    } else if extension.eq_ignore_ascii_case("vtt") {
        SubtitleFormat::Vtt
    } else {
        return None;
    };
    Some((stem, format))
}

/// The index in `works` of the only movie recognized in the directory when it is not split into parts.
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

/// Rule 1 (O(separators) indexed): checks the full stem first, then walks backwards across every
/// separator boundary so the first match in `by_stem` is guaranteed to be the longest matching video stem.
fn by_prefix_indexed<'c, 'm>(
    c: &Candidate<'c>,
    by_stem: &'m HashMap<String, Vec<Position>>,
    lower_buf: &mut String,
) -> Option<(&'m [Position], &'c str)> {
    if c.stem.is_empty() {
        return None;
    }
    lower_buf.clear();
    lower_buf.push_str(c.stem);
    lower_buf.make_ascii_lowercase();
    if let Some(hits) = by_stem.get(lower_buf.as_str()) {
        return Some((hits.as_slice(), ""));
    }
    for (idx, ch) in c.stem.char_indices().rev() {
        if idx > 0
            && is_separator(ch)
            && let Some(hits) = by_stem.get(&lower_buf[..idx])
        {
            return Some((hits.as_slice(), &c.stem[idx..]));
        }
    }
    None
}

/// Cuts the tag words (languages, notes) off the end of a name: (what comes before, the tags). "Show.S01E02.chs&eng" → ("Show.S01E02", ".chs&eng").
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

/// Ordering: Simplified, Traditional, Chinese, other languages, no language.
fn rank(language: Option<&str>) -> u8 {
    match language {
        Some("zh-Hans") => 0,
        Some("zh-Hant") => 1,
        Some("zh") => 2,
        Some(_) => 3,
        None => 4,
    }
}
