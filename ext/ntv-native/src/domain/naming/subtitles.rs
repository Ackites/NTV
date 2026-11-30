//! External subtitle pairing: the subtitle files in a directory (.srt / .ass / .ssa / .vtt) paired with the recognized videos (called once classify has grouped the works).
//!
//! A subtitle looks for its video by the rules below in order, stopping at the first one that pairs it:
//! 1. Same name prefix: the subtitle's file name starts with the video's file name (without the extension) followed by a separator or nothing
//!    ("电影.mkv" pairs "电影.chs.ass" and "电影.srt"); when several videos match, the longest name wins ("S01E01" over "S01E01.Extended");
//! 2. Episode number: the episode number read after dropping the trailing tags ("Show.S01E02.chs.srt", "第02集.ass", "05.srt"), paired with the episodes of the same season and number
//!    (all versions of that episode are paired); with several shows in the directory the title has to match as well;
//! 3. The only movie: when exactly one movie (not split into parts) is recognized in the directory, all remaining subtitles go to every version of it ("Subs/2_English.srt").
//!
//! Subtitles inside a subtitle folder (Subs, 字幕): the plugin lists that folder and hands its files back to classify with `folder` (the index of the subtitle folder), and they are paired just like the ones on this level.
//! The subtitle's name and language come from the tags at the end of its file name ([`subtitle_label`](super::subtitle_label)).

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
struct Video<'a> {
    at: Position,
    stem: &'a str,
    episode: Option<u32>,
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
    let videos = videos_of(works, entries);
    if videos.is_empty() {
        return;
    }
    let shows: Vec<&Work> = works
        .iter()
        .filter(|w| w.kind == WorkKind::Tv && w.folder.is_none() && !w.lines.is_empty())
        .collect();
    let lone_movie = lone_movie(works);

    let mut found: Vec<(Position, WorkSubtitle)> = Vec::new();
    for c in &candidates {
        let (hits, label) = match by_prefix(c, &videos) {
            Some(hit) => hit,
            None => {
                let (core, label) = split_label(c.stem);
                let parsed = parse_name(core);
                let hits: Vec<Position> = match (parsed.episode, lone_movie) {
                    (Some(episode), _) if !shows.is_empty() => {
                        let title_ok = |v: &Video| {
                            shows.len() == 1 || {
                                let work = &works[v.at.0];
                                !parsed.title.is_empty() && same_title(&parsed.title, work)
                            }
                        };
                        videos
                            .iter()
                            .filter(|v| v.episode == Some(episode))
                            .filter(|v| {
                                parsed.season.is_none()
                                    || v.season.is_none()
                                    || parsed.season == v.season
                            })
                            .filter(|v| title_ok(v))
                            .map(|v| v.at)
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
                file.subtitles.sort_by(|a, b| {
                    (rank(a.language), &entries[a.index].name)
                        .cmp(&(rank(b.language), &entries[b.index].name))
                });
            }
        }
    }
}

/// A subtitle file: its name without the extension and its format; None for subtitles the player cannot use (including image subtitles such as sub / idx / sup).
fn subtitle_of(name: &str) -> Option<(&str, SubtitleFormat)> {
    let (stem, extension) = name.rsplit_once('.')?;
    let format = match extension.to_ascii_lowercase().as_str() {
        "srt" => SubtitleFormat::Srt,
        "ass" | "ssa" => SubtitleFormat::Ass,
        "vtt" => SubtitleFormat::Vtt,
        _ => return None,
    };
    Some((stem, format))
}

/// The videos of each line (only ones outside subtitle folders end up in a line, so `folder` need not be checked here).
fn videos_of<'a>(works: &[Work], entries: &'a [ShelfEntry]) -> Vec<Video<'a>> {
    let mut videos = Vec::new();
    for (w, work) in works.iter().enumerate() {
        for (l, line) in work.lines.iter().enumerate() {
            for (f, file) in line.files.iter().enumerate() {
                let name = entries[file.index].name.as_str();
                let stem = name.rsplit_once('.').map_or(name, |(s, _)| s);
                let episode = match work.kind {
                    WorkKind::Tv => parse_name(name).episode,
                    WorkKind::Movie => None,
                };
                videos.push(Video {
                    at: (w, l, f),
                    stem,
                    episode,
                    season: work.season,
                });
            }
        }
    }
    videos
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

/// Rule 1: the name starts with a video's name (ASCII case insensitive, followed by a separator or the end); the longest such name wins, and every video of that name is paired.
/// Returns the paired videos and what is left (the subtitle's tags).
fn by_prefix<'c>(c: &Candidate<'c>, videos: &[Video]) -> Option<(Vec<Position>, &'c str)> {
    let matched = |v: &Video| {
        !v.stem.is_empty()
            && c.stem
                .get(..v.stem.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(v.stem))
            && c.stem[v.stem.len()..]
                .chars()
                .next()
                .is_none_or(is_separator)
    };
    let longest = videos
        .iter()
        .filter(|v| matched(v))
        .map(|v| v.stem.len())
        .max()?;
    let hits = videos
        .iter()
        .filter(|v| v.stem.len() == longest && matched(v))
        .map(|v| v.at)
        .collect();
    Some((hits, &c.stem[longest..]))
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

/// Whether the title inside the subtitle's name matches this show (its title or an alias, one containing the other).
fn same_title(title: &str, work: &Work) -> bool {
    let t = normalize(title);
    std::iter::once(&work.title)
        .chain(&work.aliases)
        .map(|n| normalize(n))
        .any(|n| !n.is_empty() && (n.contains(&t) || t.contains(&n)))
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
