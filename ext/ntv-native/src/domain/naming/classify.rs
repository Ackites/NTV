//! One directory level -> recognized works (movies, series, season folders, Blu-ray/DVD discs),
//! subdirectories to descend into, paired sidecar subtitles, and paired sidecar cover images
//! (shared by WebDAV, SMB, and drives).
//!
//! Heuristic invariants:
//! - A directory containing a `BDMV` or `VIDEO_TS` folder is a single disc work (plugin locates
//!   main `.m2ts` / `.vob`).
//! - Videos group by `(episodic, season, normalized title, movie year)`; extras/trailers/samples are
//!   dropped (samples also detected by size: `< 1/10` of largest file and `< 1 GiB`, movies only).
//! - Files with no parsed title (`2026.2160p.mkv`, `第05集.mp4`) inherit the folder's title/year;
//!   generic filing folders (`电影`, `影视`, `来自：分享`) are never promoted as titles, and when
//!   no folder title is usable the video falls back to its raw filename stem instead of being dropped.
//! - Episodic files become series (one line per version, ordered by episode); movies get one line per
//!   version with multi-part files (`CD1`, `上`/`下`) merged into one line.
//! - Single-work directories promote a richer folder name to title and demote the filename to alias.
//! - Season subfolders (`Season 1`, `第2季`) become season works referencing `folder`; subtitle
//!   folders (`Subs`, `字幕`) return in `subtitle_folders` for a second-pass `detail()` pairing.
//! - Sidecar cover images (`.jpg`, `.jpeg`, `.png`, `.webp`) pair by exact video/season-folder stem
//!   first, then directory-level cover names (`poster.*`, `cover.*`, etc.) for single-work or disc
//!   directories.

use std::collections::HashMap;

use serde::Serialize;

use super::covers;
use super::parse::{ParsedName, parse_name};
use super::subtitles::{WorkSubtitle, attach};
use super::words::{has_cjk, is_generic_folder, is_skipped_folder, is_subtitle_folder, normalize};
use crate::i18n::tr;

/// One directory entry provided by a storage plugin.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShelfEntry {
    pub name: String,
    pub dir: bool,
    pub size: u64,
    /// Parent subtitle folder index in `entries`, or `None` for entries at this level.
    pub folder: Option<usize>,
}

/// Classification output for one directory level.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shelf {
    pub works: Vec<Work>,
    pub folders: Vec<usize>,
    pub subtitle_folders: Vec<usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkKind {
    #[default]
    Movie,
    Tv,
}

/// One recognized work within a directory.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    pub key: String,
    pub kind: WorkKind,
    pub title: String,
    pub aliases: Vec<String>,
    pub year: Option<String>,
    pub season: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub disc: bool,
    /// Sidecar cover image entry index in `entries`, when paired by [`covers::attach`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover: Option<usize>,
    pub lines: Vec<WorkLine>,
}

/// One playback version line (e.g. "4K HDR", "1080P").
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkLine {
    pub name: String,
    pub files: Vec<WorkFile>,
}

/// One playable file within a version line.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkFile {
    pub index: usize,
    pub name: String,
    pub subtitles: Vec<WorkSubtitle>,
    #[serde(skip)]
    pub(super) episode: Option<u32>,
}

struct Context {
    parsed: ParsedName,
    usable: bool,
}

impl Context {
    fn new(folder: &str) -> Self {
        let parsed = parse_name(folder);
        let usable = !parsed.title.is_empty()
            && !is_generic_folder(&normalize(&parsed.title))
            && !is_generic_folder(&normalize(folder));
        Self { parsed, usable }
    }

    fn named(&self) -> Option<&ParsedName> {
        self.usable.then_some(&self.parsed)
    }
}

struct Group {
    title: String,
    aliases: Vec<String>,
    year: Option<String>,
    episodic: bool,
    season: Option<u32>,
    from_folder: bool,
    files: Vec<(usize, ParsedName, u64)>,
}

/// Key identifying a work group: `(episodic, season, normalized title, movie year)`.
/// Indexed in a `HashMap` so directories with thousands of videos classify in O(N) instead of O(N^2).
/// Series omit year from the key because multi-year seasons share one series group.
type GroupKey = (bool, Option<u32>, String, Option<String>);

/// Size-based sample detection thresholds: a movie file `< 1/10` of the largest file in the folder
/// and `< 1 GiB` (when the largest file is `>= 300 MiB`) is skipped as a sample clip.
const SAMPLE_RATIO: u64 = 10;
const SAMPLE_FLOOR: u64 = 300 * 1024 * 1024;
const SAMPLE_CEILING: u64 = 1024 * 1024 * 1024;

/// Returns true when `entry` is a top-level Blu-ray (`BDMV`) or DVD (`VIDEO_TS`) disc folder.
fn is_disc_marker(entry: &ShelfEntry) -> bool {
    if !entry.dir || entry.folder.is_some() {
        return false;
    }
    let name = entry.name.trim();
    name.eq_ignore_ascii_case("bdmv") || name.eq_ignore_ascii_case("video_ts")
}

/// Classifies one directory level given its folder name (empty for root) and listed entries.
pub fn classify(folder: &str, entries: &[ShelfEntry]) -> Shelf {
    let context = Context::new(folder);
    if entries.iter().any(is_disc_marker) {
        let mut works: Vec<Work> = context
            .named()
            .map(|c| Work {
                key: "disc".into(),
                title: c.title.clone(),
                aliases: c.aliases.clone(),
                year: c.year.clone(),
                disc: true,
                ..Default::default()
            })
            .into_iter()
            .collect();
        covers::attach(&mut works, entries);
        return Shelf {
            works,
            ..Default::default()
        };
    }

    let mut groups = group_videos(&context, entries);
    if let Some(c) = context.named()
        && is_release_folder(c, &groups)
    {
        groups = vec![merge_groups(groups)];
    }
    if let ([group], Some(c)) = (groups.as_mut_slice(), context.named())
        && should_promote(c, group)
    {
        promote(c, group);
    }

    let mut works: Vec<Work> = groups.into_iter().map(work_of).collect();
    attach(&mut works, entries);
    let mut folders = Vec::new();
    let mut subtitle_folders = Vec::new();
    for (index, e) in entries.iter().enumerate() {
        if !e.dir || e.folder.is_some() {
            continue;
        }
        if is_subtitle_folder(&e.name) {
            subtitle_folders.push(index);
        } else if !is_skipped_folder(&e.name) {
            match season_folder(&context, &e.name) {
                Some(work) => works.push(Work {
                    folder: Some(index),
                    ..work
                }),
                None => folders.push(index),
            }
        }
    }
    covers::attach(&mut works, entries);
    works.sort_by_cached_key(|w| (normalize(&w.title), w.season));
    Shelf {
        works,
        folders,
        subtitle_folders,
    }
}

fn group_videos(context: &Context, entries: &[ShelfEntry]) -> Vec<Group> {
    let largest = entries
        .iter()
        .filter(|e| !e.dir && e.folder.is_none())
        .map(|e| e.size)
        .max()
        .unwrap_or(0);
    let mut groups: Vec<Group> = Vec::new();
    let mut index: HashMap<GroupKey, usize> = HashMap::new();
    for (at, e) in entries.iter().enumerate() {
        if e.dir || e.folder.is_some() || e.name.starts_with('.') {
            continue;
        }
        let parsed = parse_name(&e.name);
        if !parsed.video || parsed.extra {
            continue;
        }
        let episodic = parsed.episode.is_some();
        // Size-based sample check applies to movies only (series episodes naturally vary in size).
        if !episodic
            && largest >= SAMPLE_FLOOR
            && e.size > 0
            && e.size < SAMPLE_CEILING
            && e.size * SAMPLE_RATIO < largest
        {
            continue;
        }
        let (title, aliases, from_folder, folder_year, episodic) = if parsed.title.is_empty() {
            match context.named() {
                Some(c) => (
                    c.title.clone(),
                    c.aliases.clone(),
                    true,
                    c.year.clone(),
                    episodic,
                ),
                None => {
                    let stem = raw_stem(&e.name);
                    if stem.is_empty() {
                        continue;
                    }
                    // Preserve standalone/unlabeled non-media videos in generic folders under
                    // their raw filename stem instead of silently dropping them.
                    (stem.to_owned(), Vec::new(), false, None, false)
                }
            }
        } else {
            (
                parsed.title.clone(),
                parsed.aliases.clone(),
                false,
                None,
                episodic,
            )
        };
        let season = episodic
            .then(|| parsed.season.or(context.parsed.season))
            .flatten();
        // Inherit folder year only when the title itself came from the folder name.
        let year = parsed.year.clone().or(folder_year);
        let key = (
            episodic,
            season,
            normalized_key(&title),
            (!episodic).then(|| year.clone()).flatten(),
        );
        let slot = *index.entry(key).or_insert_with(|| {
            groups.push(Group {
                title,
                aliases: Vec::new(),
                year: year.clone(),
                episodic,
                season,
                from_folder,
                files: Vec::new(),
            });
            groups.len() - 1
        });
        let group = &mut groups[slot];
        merge_aliases(&mut group.aliases, &group.title, &aliases);
        if group.year.is_none() {
            group.year = year;
        }
        group.files.push((at, parsed, e.size));
    }
    merge_undated(groups)
}

fn merge_undated(groups: Vec<Group>) -> Vec<Group> {
    let (undated, mut out): (Vec<Group>, Vec<Group>) = groups
        .into_iter()
        .partition(|g| !g.episodic && g.year.is_none());
    let mut dated: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, g) in out.iter().enumerate().filter(|(_, g)| !g.episodic) {
        dated.entry(normalize(&g.title)).or_default().push(i);
    }
    for g in undated {
        match dated.get(&normalize(&g.title)).map(Vec::as_slice) {
            Some(&[only]) => out[only].files.extend(g.files),
            _ => out.push(g),
        }
    }
    out
}

fn merge_aliases(into: &mut Vec<String>, title: &str, more: &[String]) {
    if more.is_empty() {
        return;
    }
    let norm_title = normalize(title);
    for a in more {
        let norm_a = normalize(a);
        if norm_a != norm_title && !into.iter().any(|x| normalize(x) == norm_a) {
            into.push(a.clone());
        }
    }
}

fn is_release_folder(folder: &ParsedName, groups: &[Group]) -> bool {
    if groups.len() < 2
        || !(folder.year.is_some() || folder.tagged)
        || groups.iter().any(|g| g.episodic)
    {
        return false;
    }
    let mut years = groups
        .iter()
        .filter_map(|g| g.year.as_deref())
        .chain(folder.year.as_deref());
    years.next().is_some_and(|first| years.all(|y| y == first))
}

fn merge_groups(mut groups: Vec<Group>) -> Group {
    groups.sort_by_key(|g| std::cmp::Reverse(g.files.len()));
    let mut rest = groups.into_iter();
    let mut first = rest.next().expect("at least two groups");
    let title = first.title.clone();
    for g in rest {
        merge_aliases(&mut first.aliases, &title, &[g.title]);
        merge_aliases(&mut first.aliases, &title, &g.aliases);
        first.year = first.year.or(g.year);
        first.files.extend(g.files);
    }
    first
}

fn should_promote(folder: &ParsedName, group: &Group) -> bool {
    if group.from_folder {
        return false;
    }
    let (f, t) = (normalize(&folder.title), normalize(&group.title));
    folder.year.is_some()
        || folder.tagged
        || (has_cjk(&folder.title) && !has_cjk(&group.title))
        || f.contains(&t)
        || t.contains(&f)
}

fn promote(folder: &ParsedName, group: &mut Group) {
    let mut aliases = folder.aliases.clone();
    let previous = std::mem::replace(&mut group.title, folder.title.clone());
    merge_aliases(&mut aliases, &group.title, &[previous]);
    merge_aliases(&mut aliases, &group.title, &group.aliases);
    group.aliases = aliases;
    if folder.year.is_some() {
        group.year = folder.year.clone();
    }
    if group.season.is_none() && group.episodic {
        group.season = folder.season;
    }
    group.from_folder = true;
}

fn season_folder(context: &Context, name: &str) -> Option<Work> {
    let show = context.named()?;
    let parsed = parse_name(name);
    let season = parsed.season?;
    let parsed_norm = normalize(&parsed.title);
    let same_show = parsed.title.is_empty()
        || parsed_norm == normalize(&show.title)
        || show.aliases.iter().any(|a| normalize(a) == parsed_norm);
    if parsed.episode.is_some() || !same_show {
        return None;
    }
    let title = tr!("media.title_season", title = show.title, season = season);
    let year = parsed.year.or_else(|| show.year.clone());
    let context = year
        .as_deref()
        .map_or_else(|| title.clone(), |y| format!("{title} ({y})"));
    Some(Work {
        key: format!("s:{season}"),
        kind: WorkKind::Tv,
        title,
        aliases: show.aliases.clone(),
        year,
        season: Some(season),
        context: Some(context),
        ..Default::default()
    })
}

fn raw_stem(name: &str) -> &str {
    let trimmed = name.trim();
    trimmed
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .map_or(trimmed, |(stem, _)| stem)
        .trim()
}

fn normalized_key(title: &str) -> String {
    let normalized = normalize(title);
    if normalized.is_empty() {
        title.to_lowercase()
    } else {
        normalized
    }
}

fn work_of(group: Group) -> Work {
    let normalized = normalized_key(&group.title);
    let (kind, key, title, lines) = if group.episodic {
        let title = group.season.map_or_else(
            || group.title.clone(),
            |s| tr!("media.title_season", title = group.title, season = s),
        );
        (
            WorkKind::Tv,
            format!("t:{normalized}:{}", group.season.unwrap_or(0)),
            title,
            episode_lines(group.files),
        )
    } else {
        (
            WorkKind::Movie,
            format!("m:{normalized}:{}", group.year.as_deref().unwrap_or("")),
            group.title.clone(),
            movie_lines(group.files),
        )
    };
    Work {
        key,
        kind,
        title,
        aliases: group.aliases,
        year: group.year,
        season: group.season.filter(|_| group.episodic),
        lines,
        ..Default::default()
    }
}

fn by_quality(a: &(usize, ParsedName, u64), b: &(usize, ParsedName, u64)) -> std::cmp::Ordering {
    (b.1.quality.rank(), b.2).cmp(&(a.1.quality.rank(), a.2))
}

fn movie_lines(mut files: Vec<(usize, ParsedName, u64)>) -> Vec<WorkLine> {
    if files.iter().any(|f| f.1.part.is_some()) {
        files.sort_by(|a, b| a.1.part.cmp(&b.1.part).then_with(|| by_quality(a, b)));
        let name = files[0].1.version.clone();
        let files = files
            .into_iter()
            .map(|(index, p, _)| WorkFile {
                index,
                name: p
                    .part
                    .map_or_else(|| tr!("media.feature"), |n| tr!("media.part", number = n)),
                subtitles: Vec::new(),
                episode: None,
            })
            .collect();
        return vec![WorkLine { name, files }];
    }
    files.sort_by(by_quality);
    let names = distinct_names(&files);
    files
        .into_iter()
        .zip(names)
        .map(|((index, _, _), name)| WorkLine {
            name,
            files: vec![WorkFile {
                index,
                name: tr!("media.feature"),
                subtitles: Vec::new(),
                episode: None,
            }],
        })
        .collect()
}

/// Deduplicates version names: repeated labels gain their source, then an index.
fn distinct_names(files: &[(usize, ParsedName, u64)]) -> Vec<String> {
    if files.len() <= 1 {
        return files.iter().map(|(_, p, _)| p.version.clone()).collect();
    }
    let mut counts: HashMap<&str, usize> = HashMap::with_capacity(files.len());
    for (_, p, _) in files {
        *counts.entry(p.version.as_str()).or_insert(0) += 1;
    }
    let with_source: Vec<String> = files
        .iter()
        .map(|(_, p, _)| match p.quality.source {
            Some(src) if counts[p.version.as_str()] > 1 => {
                if p.version.is_empty() {
                    src.to_string()
                } else {
                    format!("{} {src}", p.version)
                }
            }
            _ if p.version.is_empty() => tr!("media.version"),
            _ => p.version.clone(),
        })
        .collect();
    let mut totals: HashMap<&str, usize> = HashMap::with_capacity(with_source.len());
    for name in &with_source {
        *totals.entry(name.as_str()).or_insert(0) += 1;
    }
    let mut seen: HashMap<&str, usize> = HashMap::with_capacity(with_source.len());
    with_source
        .iter()
        .map(|name| {
            let n = seen.entry(name.as_str()).or_insert(0);
            *n += 1;
            if *n == 1 && totals[name.as_str()] == 1 {
                name.clone()
            } else {
                format!("{name} {}", *n)
            }
        })
        .collect()
}

fn episode_lines(mut files: Vec<(usize, ParsedName, u64)>) -> Vec<WorkLine> {
    files.sort_by(by_quality);
    let mut by_version: HashMap<String, usize> = HashMap::new();
    let mut buckets = Vec::new();
    for (index, parsed, _) in files {
        let slot = *by_version.entry(parsed.version.clone()).or_insert_with(|| {
            buckets.push((parsed.version, Vec::new()));
            buckets.len() - 1
        });
        buckets[slot].1.push((index, parsed.episode));
    }
    buckets
        .into_iter()
        .map(|(name, mut items)| {
            items.sort_by_key(|&(index, ep)| (ep, index));
            WorkLine {
                name,
                files: items
                    .into_iter()
                    .map(|(index, episode)| WorkFile {
                        index,
                        name: episode.map_or_else(
                            || tr!("media.feature"),
                            |n| tr!("media.episode_default", number = n),
                        ),
                        subtitles: Vec::new(),
                        episode,
                    })
                    .collect(),
            }
        })
        .collect()
}
