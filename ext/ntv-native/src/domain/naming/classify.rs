//! One directory level → the recognized videos and the subdirectories to descend into (shared by storage-like playback sources when scanning the library, finding videos and loading details).
//!
//! The rules:
//! - A directory holding a BDMV folder is itself a disc movie (the plugin finds the feature inside BDMV/STREAM);
//! - Videos are grouped by "title + season" (extras, trailers and samples do not count; a sample is also recognized by size: less than a tenth of the largest file).
//!   When a file name yields no title ("2026.2160p.WEB-DL.mkv", "第05集.mp4") the folder's name is used;
//! - Files with episode numbers are a series: several versions (4K, 1080P) become one line each, ordered by episode inside; without them it is a movie: one line per version,
//!   with parts (CD1, 上 / 下) merged into one line;
//! - When only one work is recognized in the directory and the folder name looks more like a title (it has a year or release tags, it is Chinese while the file name is not, or one contains the other),
//!   the folder's name becomes the title and the file's becomes an alias ("生化危机：爆发夜/Resident.Evil.2026.mkv");
//! - A season folder ("Season 1", "第2季（2026）【共16集】") is one season whose title is "this directory's title 第N季", listed again by the plugin;
//!   extras, subtitle and system folders are skipped and the other subdirectories are descended into;
//! - Subtitle files are paired with the videos ([`subtitles`](super::subtitles)): subtitle folders (Subs, 字幕) are listed in `subtitle_folders`,
//!   and the plugin lists them and classifies their files once more with `folder` so they are paired together with this level's subtitles.
//!
//! Filing folder names such as categories, downloads and shares ("电影", "影视", "来自：分享") are not taken as titles.

use std::collections::HashMap;

use serde::Serialize;

use super::parse::{ParsedName, Quality, parse_name};
use super::subtitles::{WorkSubtitle, attach};
use super::words::{has_cjk, is_generic_folder, is_skipped_folder, is_subtitle_folder, normalize};
use crate::i18n::tr;

/// One entry in the directory (as listed by the plugin).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShelfEntry {
    pub name: String,
    pub dir: bool,
    /// The size in bytes; 0 when unknown.
    pub size: u64,
    /// Which subtitle folder it is in (that folder's index in `entries`): such files only pair subtitles, they are not videos and are not descended into. None for this level.
    pub folder: Option<usize>,
}

/// The result of classifying.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shelf {
    pub works: Vec<Work>,
    /// The subdirectories to descend into (their indices in `entries`).
    pub folders: Vec<usize>,
    /// The indices in `entries` of the subtitle folders (Subs, 字幕): the plugin lists them in `detail` and classifies their files once more with `folder`.
    pub subtitle_folders: Vec<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkKind {
    Movie,
    Tv,
}

/// One recognized work.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    /// The identity within this directory (stable across classifications of the same directory and folder name): the plugin puts it in the video id and finds the work again by it when the detail classifies once more.
    pub key: String,
    pub kind: WorkKind,
    /// The title; a series carries "第N季" (scraping reads the season from it).
    pub title: String,
    pub aliases: Vec<String>,
    pub year: Option<String>,
    pub season: Option<u32>,
    /// This work is a subdirectory (a season folder): its index in `entries`, with `lines` empty and the plugin listing that directory again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<usize>,
    /// The name handed to classify as the folder name when listing that subdirectory (carrying the title, season and year).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    /// This directory is a Blu-ray disc (BDMV): `lines` is empty and the plugin finds the feature.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub disc: bool,
    pub lines: Vec<WorkLine>,
}

/// One line: one version.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkLine {
    /// The version name ("4K HDR", "1080P"); an empty string with a single version that carries no quality, where the plugin uses its own line name.
    pub name: String,
    pub files: Vec<WorkFile>,
}

/// One file in a line (an episode, a part or the feature).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkFile {
    /// Its index in `entries`.
    pub index: usize,
    /// The episode name: "第3集", "第1部分", "正片".
    pub name: String,
    /// The external subtitles paired with it (Chinese first).
    pub subtitles: Vec<WorkSubtitle>,
    /// Parsed episode number carried forward from `group_videos` so subtitle pairing never re-parses filenames.
    #[serde(skip)]
    pub(super) episode: Option<u32>,
}

/// The folder name as context.
struct Context {
    parsed: ParsedName,
    /// Usable as a title (not empty and not a filing folder).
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

/// A group of videos: the files of one work (title + series or not + season, plus the year for a movie).
struct Group {
    title: String,
    aliases: Vec<String>,
    year: Option<String>,
    episodic: bool,
    season: Option<u32>,
    /// The title came from the folder name.
    from_folder: bool,
    files: Vec<(usize, ParsedName, u64)>,
}

/// How one work is identified: series or not, season and the normalized title, plus the year for a movie (a series' year does not group).
type GroupKey = (bool, Option<u32>, String, Option<String>);

/// A sample: less than a tenth of the largest file and itself under 1 GB (the largest file being at least 300 MB).
const SAMPLE_RATIO: u64 = 10;
const SAMPLE_FLOOR: u64 = 300 * 1024 * 1024;
const SAMPLE_CEILING: u64 = 1024 * 1024 * 1024;

/// Classifies one directory level: `folder` is the directory's name (an empty string for the root) and `entries` are the listed entries.
pub fn classify(folder: &str, entries: &[ShelfEntry]) -> Shelf {
    let context = Context::new(folder);
    if entries
        .iter()
        .any(|e| e.dir && e.folder.is_none() && e.name.trim().eq_ignore_ascii_case("bdmv"))
    {
        let works = context
            .named()
            .map(|c| Work {
                key: "disc".into(),
                kind: WorkKind::Movie,
                title: c.title.clone(),
                aliases: c.aliases.clone(),
                year: c.year.clone(),
                season: None,
                folder: None,
                context: None,
                disc: true,
                lines: Vec::new(),
            })
            .into_iter()
            .collect();
        return Shelf {
            works,
            ..Shelf::default()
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
            continue;
        }
        if is_skipped_folder(&e.name) {
            continue;
        }
        match season_folder(&context, &e.name) {
            Some(work) => works.push(Work {
                folder: Some(index),
                ..work
            }),
            None => folders.push(index),
        }
    }
    works.sort_by_cached_key(|w| (normalize(&w.title), w.season));
    Shelf {
        works,
        folders,
        subtitle_folders,
    }
}

/// The groups of videos. Groups are indexed by [`GroupKey`]: in a directory filing thousands of videos every file has to find its group, and comparing one by one would be quadratic.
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
        // Samples: movies only (the episodes of a series differ in size a lot)
        if !episodic
            && largest >= SAMPLE_FLOOR
            && e.size > 0
            && e.size < SAMPLE_CEILING
            && e.size * SAMPLE_RATIO < largest
        {
            continue;
        }
        // When the title comes from the folder, the folder's year may be used too
        let (title, aliases, from_folder, folder_year) = if parsed.title.is_empty() {
            match context.named() {
                Some(c) => (c.title.clone(), c.aliases.clone(), true, c.year.clone()),
                None => continue,
            }
        } else {
            (parsed.title.clone(), parsed.aliases.clone(), false, None)
        };
        let season = if episodic {
            parsed.season.or(context.parsed.season)
        } else {
            None
        };
        let year = parsed.year.clone().or(folder_year);
        let key = (
            episodic,
            season,
            normalize(&title),
            if episodic { None } else { year.clone() },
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
        if !aliases.is_empty() {
            merge_aliases(&mut group.aliases, &group.title, &aliases);
        }
        if group.year.is_none() {
            group.year = year;
        }
        group.files.push((at, parsed, e.size));
    }
    merge_undated(groups)
}

/// Merges the group of a same-named movie without a year into the only group with one (several versions of one movie, some without a year in their names).
/// Groups without a year all have different titles (they were already merged when grouping), so only movies with a year are searched, indexed by title.
fn merge_undated(groups: Vec<Group>) -> Vec<Group> {
    let (undated, mut out): (Vec<Group>, Vec<Group>) = groups
        .into_iter()
        .partition(|g| !g.episodic && g.year.is_none());
    let mut dated: HashMap<String, Vec<usize>> = HashMap::new();
    for (i, g) in out.iter().enumerate() {
        if !g.episodic {
            dated.entry(normalize(&g.title)).or_default().push(i);
        }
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

/**
 * Whether this directory is one movie's release folder: the folder name carries a year or a release tag ("生化危机：爆发夜 .HDR&杜比视界 高码率")
 * and it holds movies only (no episodes), all of the same year (the folder's own year having to match too).
 * If so, several differently written file names ("Resident.Evil.2026...", "Resident Evil 2026 (2026)..." and "生化危机：爆发夜.4K...") are versions of one film.
 * A collection folder holding several films is split by year and is not merged when the years differ or none is written.
 */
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
    match years.next() {
        Some(first) => years.all(|y| y == first),
        None => false,
    }
}

/// Merges several groups into one: the title comes from the group with the most files (the folder name takes over afterwards), the other titles become aliases and all the files join.
fn merge_groups(mut groups: Vec<Group>) -> Group {
    groups.sort_by_key(|g| std::cmp::Reverse(g.files.len()));
    let mut rest = groups.into_iter();
    let mut first = rest.next().expect("at least two groups");
    for g in rest {
        let title = first.title.clone();
        merge_aliases(&mut first.aliases, &title, &[g.title]);
        merge_aliases(&mut first.aliases, &title, &g.aliases);
        if first.year.is_none() {
            first.year = g.year;
        }
        first.files.extend(g.files);
    }
    first
}

/// Whether the folder's name should be the title when it is the only work in the directory.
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

/// The title becomes the folder's and the old one an alias; a year in the folder name wins.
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

/// Whether a subdirectory is a season of this series, giving that season when it is (`folder` is filled in by the caller).
fn season_folder(context: &Context, name: &str) -> Option<Work> {
    let show = context.named()?;
    let parsed = parse_name(name);
    let season = parsed.season?;
    let same_show = parsed.title.is_empty()
        || normalize(&parsed.title) == normalize(&show.title)
        || show
            .aliases
            .iter()
            .any(|a| normalize(a) == normalize(&parsed.title));
    if parsed.episode.is_some() || !same_show {
        return None;
    }
    let title = tr!("media.title_season", title = show.title, season = season);
    let year = parsed.year.or_else(|| show.year.clone());
    let context = match &year {
        Some(y) => format!("{title} ({y})"),
        None => title.clone(),
    };
    Some(Work {
        key: format!("s:{season}"),
        kind: WorkKind::Tv,
        title,
        aliases: show.aliases.clone(),
        year,
        season: Some(season),
        folder: None,
        context: Some(context),
        disc: false,
        lines: Vec::new(),
    })
}

/// A group → a work.
fn work_of(group: Group) -> Work {
    let normalized = normalize(&group.title);
    let (kind, key, title, lines) = if group.episodic {
        let title = match group.season {
            Some(s) => tr!("media.title_season", title = group.title, season = s),
            None => group.title.clone(),
        };
        let key = format!("t:{normalized}:{}", group.season.unwrap_or(0));
        (WorkKind::Tv, key, title, episode_lines(group.files))
    } else {
        let key = format!("m:{normalized}:{}", group.year.as_deref().unwrap_or(""));
        (
            WorkKind::Movie,
            key,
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
        folder: None,
        context: None,
        disc: false,
        lines,
    }
}

/// Higher quality first, then by file size.
fn by_quality(a: &(usize, ParsedName, u64), b: &(usize, ParsedName, u64)) -> std::cmp::Ordering {
    (b.1.quality.rank(), b.2).cmp(&(a.1.quality.rank(), a.2))
}

/// A movie: parts are merged into one line, otherwise every version gets its own (same-named versions told apart by source or index).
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
    let names = distinct_names(
        files
            .iter()
            .map(|f| (f.1.version.clone(), f.1.quality))
            .collect(),
    );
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

/// Deduplicates version names in O(V): a repeated one gains its source, then an index; a single one is left as it is (possibly empty).
fn distinct_names(versions: Vec<(String, Quality)>) -> Vec<String> {
    if versions.len() <= 1 {
        return versions.into_iter().map(|(n, _)| n).collect();
    }
    let mut raw_counts: HashMap<&str, usize> = HashMap::with_capacity(versions.len());
    for (name, _) in &versions {
        *raw_counts.entry(name.as_str()).or_insert(0) += 1;
    }
    let with_source: Vec<String> = versions
        .iter()
        .map(|(name, q)| match q.source {
            Some(source) if raw_counts[name.as_str()] > 1 => {
                if name.is_empty() {
                    source.to_string()
                } else {
                    format!("{name} {source}")
                }
            }
            _ => {
                if name.is_empty() {
                    tr!("media.version")
                } else {
                    name.clone()
                }
            }
        })
        .collect();
    let mut final_counts: HashMap<&str, usize> = HashMap::with_capacity(with_source.len());
    for name in &with_source {
        *final_counts.entry(name.as_str()).or_insert(0) += 1;
    }
    let mut seen: HashMap<&str, usize> = HashMap::with_capacity(with_source.len());
    with_source
        .iter()
        .map(|name| {
            let entry = seen.entry(name.as_str()).or_insert(0);
            let n = *entry;
            *entry += 1;
            if n == 0 && final_counts[name.as_str()] == 1 {
                name.clone()
            } else {
                format!("{name} {}", n + 1)
            }
        })
        .collect()
}

/// A series: one line per version (higher quality first) with the episodes ordered inside.
fn episode_lines(mut files: Vec<(usize, ParsedName, u64)>) -> Vec<WorkLine> {
    struct VersionBucket {
        version: String,
        items: Vec<(usize, Option<u32>)>,
    }

    files.sort_by(by_quality);
    let mut by_version: HashMap<String, usize> = HashMap::new();
    let mut buckets: Vec<VersionBucket> = Vec::new();
    for (index, parsed, _) in files {
        if let Some(&slot) = by_version.get(&parsed.version) {
            buckets[slot].items.push((index, parsed.episode));
        } else {
            let slot = buckets.len();
            by_version.insert(parsed.version.clone(), slot);
            buckets.push(VersionBucket {
                version: parsed.version,
                items: vec![(index, parsed.episode)],
            });
        }
    }
    buckets
        .into_iter()
        .map(|mut bucket| {
            bucket.items.sort_by_key(|&(index, ep)| (ep, index));
            WorkLine {
                name: bucket.version,
                files: bucket
                    .items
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
