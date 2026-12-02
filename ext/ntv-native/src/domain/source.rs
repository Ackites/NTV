//! Playback source data (the `source` extension point): videos on a playback source, their lines and episodes, and paged results.
//!
//! These types are both exported to TSX (`JsObject`, fields in camelCase) and the format of plugin return values (`Deserialize`).
//! What a plugin returns is normalized by [`SourceItem::normalize`] and the like: trimming and treating an empty string as absent;
//! an episode without `playable` has its URL checked for being directly playable media, and playable lines come first.
//! With `resolve: true` on an episode the playback source plugin providing it resolves the URL before playback (`source.resolve`, such as a cloud drive's signed direct link),
//! and the URL may be in any form the plugin defines.
//!
//! The transfer settings (an episode's and a resolved result's `connections`, an episode's `key`) are described in docs/transfer.md: when a cloud drive throttles per connection
//! the player fetches the same file over several connections at once; `key` is the file's stable identity (a signed direct link differs every time) and both the download cache and renewal go by it.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::media::{MAX_ALIASES, clean, clean_ids, clean_texts, lenient};
use super::subtitle::{Subtitle, clean_subtitles};
use crate::i18n::tr;

/// At most this many cast and crew names are kept.
const MAX_PEOPLE: usize = 40;

/// At most this many connections at once for one file (a plugin asking for more gets this): measured on Quark, 4 is where it turns, 8 gets throttled instead; the rest is headroom for other cloud drives.
pub const MAX_CONNECTIONS: u32 = 8;

/// The extensions of media URLs the player can take directly: HLS and DASH playlists, single-file containers Media3 can parse (TS and AVI included),
/// and Blu-ray M2TS and ISO which the player reads as TS itself (ntv-player's disc).
const MEDIA_EXTENSIONS: &[&str] = &[
    ".m3u8", ".mpd", ".mp4", ".flv", ".mkv", ".webm", ".mov", ".m4v", ".ts", ".avi", ".m2ts",
    ".mts", ".iso",
];

/// The kind of a playback source video. The plugin's spelling is case insensitive and may carry spaces; absent or unrecognized counts as uncertain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    /// A movie.
    Movie,
    /// A series (variety shows and animated series count too).
    Tv,
    /// Not the feature: commentary, trailers, extras.
    Extra,
}

impl SourceKind {
    pub(super) fn parse(text: &str) -> Option<Self> {
        match text.trim().to_ascii_lowercase().as_str() {
            "movie" => Some(Self::Movie),
            "tv" => Some(Self::Tv),
            "extra" => Some(Self::Extra),
            _ => None,
        }
    }
}

/// One video on a playback source: an item of the search results.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceItem {
    /// The video id (unique within the instance), handed back unchanged to the plugin's `detail`.
    #[serde(deserialize_with = "lenient::string")]
    pub id: String,
    /// The title.
    pub title: String,
    /// The year.
    #[serde(default, deserialize_with = "lenient::opt_string")]
    pub year: Option<String>,
    /// The poster URL.
    #[serde(default)]
    pub poster: Option<String>,
    /// A note, such as "更新至第8集" or "HD".
    #[serde(default)]
    pub remarks: Option<String>,
    /// The kind; empty when uncertain. When matching, one whose kind disagrees with the media library's and any `extra` are never picked automatically.
    #[serde(default, deserialize_with = "lenient::source_kind")]
    pub kind: Option<SourceKind>,
    /// Aliases (other translations, Traditional titles, English titles and so on), excluding the title.
    #[serde(default, deserialize_with = "lenient::strings")]
    pub aliases: Vec<String>,
    /// External ids, keyed like the media detail's `ids` (such as `douban`).
    #[serde(default, deserialize_with = "lenient::string_map")]
    pub ids: BTreeMap<String, String>,
    /// The names of the director and the lead actors.
    #[serde(default, deserialize_with = "lenient::strings")]
    pub people: Vec<String>,
}

impl SourceItem {
    /// Normalizes a video a plugin returned; `None` when the id or title is missing. An unrecognized kind counts as uncertain.
    pub fn normalize(mut self) -> Option<Self> {
        self.id = self.id.trim().to_owned();
        self.title = self.title.trim().to_owned();
        if self.id.is_empty() || self.title.is_empty() {
            return None;
        }
        for field in [&mut self.year, &mut self.poster, &mut self.remarks] {
            *field = clean(field.take());
        }
        let title = self.title.as_str();
        self.aliases = clean_texts(std::mem::take(&mut self.aliases), MAX_ALIASES)
            .into_iter()
            .filter(|a| a != title)
            .collect();
        self.ids = clean_ids(std::mem::take(&mut self.ids));
        self.people = clean_texts(std::mem::take(&mut self.people), MAX_PEOPLE);
        Some(self)
    }
}

/// A video detail: the video's information plus its playback lines.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDetail {
    /// The video itself (a plugin returns it on the same level as the lines).
    #[serde(flatten)]
    pub item: SourceItem,
    /// The playback lines: directly playable ones first, the rest in the order the plugin gave.
    #[serde(default)]
    pub lines: Vec<PlayLine>,
}

impl SourceDetail {
    /// Normalizes a detail a plugin returned; `None` when the video itself is invalid. Lines without episodes are dropped.
    pub fn normalize(self) -> Option<Self> {
        let item = self.item.normalize()?;
        let mut lines: Vec<PlayLine> = self
            .lines
            .into_iter()
            .enumerate()
            .filter_map(|(i, line)| line.normalize(i))
            .collect();
        // A stable sort: directly playable ones first
        lines.sort_by_key(|line| !line.playable);
        Some(Self { item, lines })
    }
}

/// One playback line.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayLine {
    /// The line's name.
    #[serde(default)]
    pub name: String,
    /// Whether it has a playable episode: directly playable, or resolved by the playback source itself (the host computes it from the episodes, so plugins do not write it).
    #[serde(default)]
    pub playable: bool,
    /// The episodes, in the order the plugin gave.
    #[serde(default)]
    pub episodes: Vec<Episode>,
}

impl PlayLine {
    /// Normalizes one line: episodes without a URL are dropped and a missing episode and line name is filled in (`index` being the line's index); `None` without episodes.
    fn normalize(mut self, index: usize) -> Option<Self> {
        self.episodes = std::mem::take(&mut self.episodes)
            .into_iter()
            .filter(|e| !e.url.trim().is_empty())
            .enumerate()
            .map(|(i, e)| e.normalize(i))
            .collect();
        if self.episodes.is_empty() {
            return None;
        }
        self.name = self.name.trim().to_owned();
        if self.name.is_empty() {
            self.name = tr!("media.line_default", number = index + 1);
        }
        self.playable = self.episodes.iter().any(|e| e.playable || e.resolve);
        Some(self)
    }
}

/// One episode.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(from = "RawEpisode")]
pub struct Episode {
    /// The episode name, such as "第01集" or "HD".
    pub name: String,
    /// The playback URL: a media URL, or a web play page and the like to be resolved by a `resolver`.
    pub url: String,
    /// Whether it is a directly playable media URL (m3u8, mp4 and so on) rather than a web play page to resolve. Always false for a `resolve` episode.
    pub playable: bool,
    /// Resolved before playback by the playback source plugin providing it (`source.resolve(url)`): a cloud drive's signed direct link, a URL needing a login state and so on.
    /// `url` is then in a form the plugin defines (such as `fid:123`), as long as it is stable enough for the plugin to tell which file it is.
    pub resolve: bool,
    /// The request headers to play with (such as a cloud drive's Authorization, Cookie and Referer), applied to the playlist and every segment.
    pub headers: BTreeMap<String, String>,
    /// The file's stable identity (such as a cloud drive's file id): written when the URL is a signed direct link that changes, since the download cache and renewal go by it; the URL itself when omitted.
    pub key: Option<String>,
    /// How many connections to fetch ranges over at once (1 to [`MAX_CONNECTIONS`]): only for a single file (mp4, mkv and so on), since HLS is a series of short requests anyway.
    /// Write 4 for a cloud drive that throttles per connection; 1 when omitted.
    pub connections: u32,
    /// External subtitles (see [`Subtitle`]): listed together with the ones inside the source. A `resolve` episode may also give them when the URL is resolved (the resolved ones win when written).
    pub subtitles: Vec<Subtitle>,
}

impl Episode {
    /// Fills in "第N集" from the index when the episode has no name.
    fn normalize(mut self, index: usize) -> Self {
        if self.name.is_empty() {
            self.name = tr!("media.episode_default", number = index + 1);
        }
        self
    }
}

/// One episode as a plugin writes it: `playable` may be omitted, in which case the URL decides (see [`is_media_url`]); a `resolve` episode is not decided by its URL.
#[derive(Deserialize)]
struct RawEpisode {
    #[serde(default)]
    name: String,
    url: String,
    #[serde(default)]
    playable: Option<bool>,
    #[serde(default)]
    resolve: bool,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "super::media::lenient::opt_string")]
    key: Option<String>,
    #[serde(default, deserialize_with = "super::media::lenient::connections")]
    connections: Option<u32>,
    #[serde(default, deserialize_with = "super::media::lenient::list")]
    subtitles: Vec<Subtitle>,
}

impl From<RawEpisode> for Episode {
    fn from(raw: RawEpisode) -> Self {
        let url = raw.url.trim().to_owned();
        Self {
            name: raw.name.trim().to_owned(),
            playable: !raw.resolve && raw.playable.unwrap_or_else(|| is_media_url(&url)),
            resolve: raw.resolve,
            url,
            headers: clean_headers(raw.headers),
            key: super::media::clean(raw.key),
            connections: raw.connections.unwrap_or(1),
            subtitles: clean_subtitles(raw.subtitles),
        }
    }
}

/// One page of videos.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePage {
    /// This page's videos (invalid ones already dropped).
    pub items: Vec<SourceItem>,
    /// Whether there is another page.
    pub has_more: bool,
}

/// At most this many subdirectories and videos are listed per level (the rest are dropped: thousands of videos in one directory is rare, and scans have a total limit too).
pub const MAX_BROWSE_FOLDERS: usize = 2000;
pub const MAX_BROWSE_ITEMS: usize = 5000;

/// One directory on a playback source (listed by `source.browse`): used to pick a library directory and descended into when scanning.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFolder {
    /// The directory in the plugin's own form (such as a cloud drive's folder id or a WebDAV URL), handed back to `browse` unchanged; it must be stable (the library remembers the chosen directory by it).
    #[serde(deserialize_with = "lenient::string")]
    pub path: String,
    /// The display name.
    #[serde(deserialize_with = "lenient::string")]
    pub name: String,
}

/// One directory level (`source.browse(path)`): the subdirectories to descend into and the videos recognized on this level.
/// The plugin recognizes them by its own rules: a video file is a movie, while a series folder (holding episodes) or a Blu-ray folder counts as one work and is given as a video instead of as a subdirectory.
/// Videos have the same format as search results (the id goes back to `detail`).
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowsePage {
    pub folders: Vec<SourceFolder>,
    pub items: Vec<SourceItem>,
}

/// One directory level as a plugin writes it: either part may be omitted and a badly written entry is dropped on its own.
#[derive(Deserialize)]
pub(crate) struct RawBrowse {
    #[serde(default, deserialize_with = "lenient::list")]
    folders: Vec<SourceFolder>,
    #[serde(default, deserialize_with = "lenient::list")]
    items: Vec<SourceItem>,
}

impl RawBrowse {
    /// Normalization: trimmed, directories without a path or name and invalid videos dropped, deduplicated by path and id, each with its own limit.
    pub(crate) fn normalize(self) -> BrowsePage {
        let mut seen = std::collections::HashSet::new();
        let folders = self
            .folders
            .into_iter()
            .filter_map(|f| {
                let (path, name) = (f.path.trim().to_owned(), f.name.trim().to_owned());
                (!path.is_empty() && !name.is_empty() && seen.insert(path.clone()))
                    .then_some(SourceFolder { path, name })
            })
            .take(MAX_BROWSE_FOLDERS)
            .collect();
        let mut ids = std::collections::HashSet::new();
        let items = self
            .items
            .into_iter()
            .filter_map(SourceItem::normalize)
            .filter(|i| ids.insert(i.id.clone()))
            .take(MAX_BROWSE_ITEMS)
            .collect();
        BrowsePage { folders, items }
    }
}

/// Whether it is a directly playable media URL: an http(s) file or one in an SMB share (the player reads `smb://` itself), decided by the path's extension, ignoring the query string.
pub fn is_media_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    if !is_fetchable(&lower) {
        return false;
    }
    let path = lower.split(['?', '#']).next().unwrap_or_default();
    MEDIA_EXTENSIONS.iter().any(|ext| path.ends_with(ext))
}

/// A URL the player can take: http, https and smb (compared lowercased).
pub(crate) fn is_fetchable(lower: &str) -> bool {
    ["http://", "https://", "smb://"]
        .iter()
        .any(|scheme| lower.starts_with(scheme))
}

/// Request headers: names and values trimmed, a name that is empty or contains a space and a value containing a newline are dropped (no other header may be injected through them).
pub(crate) fn clean_headers(headers: BTreeMap<String, String>) -> BTreeMap<String, String> {
    headers
        .into_iter()
        .filter_map(|(name, value)| {
            let (name, value) = (name.trim().to_owned(), value.trim().to_owned());
            let ok = !name.is_empty()
                && !name.contains(char::is_whitespace)
                && !name.contains(':')
                && !value.contains(['\r', '\n']);
            ok.then_some((name, value))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn recognizes_media_urls() {
        assert!(is_media_url(
            "https://v.site49.example/20261006/12413_83b015d8/index.m3u8"
        ));
        assert!(is_media_url("HTTP://a.com/x.MP4?sign=1&t=2"));
        assert!(is_media_url("smb://nas/影视/肖申克的救赎.mkv"));
        assert!(!is_media_url("smb://nas/影视/说明.txt"));
        assert!(!is_media_url("ftp://a.com/x.mp4"));
        for url in [
            "https://a.com/v/manifest.mpd",
            "https://a.com/1.ts",
            "https://a.com/1.AVI?x=1",
            "https://a.com/BDMV/STREAM/00001.m2ts",
            "https://a.com/片.iso",
        ] {
            assert!(is_media_url(url), "{url}");
        }
        assert!(!is_media_url(
            "https://v.site49.example/share/9d0c28b6d738ff820e4fa6cb7e659344"
        ));
        assert!(!is_media_url("https://hn.site07.example/play/b68YMXVe"));
        assert!(!is_media_url(
            "https://v.site61.example/20261103/P3YpNFhP/index.html"
        ));
        assert!(!is_media_url("ftp://a.com/x.mp4"));
        assert!(!is_media_url("/x.m3u8"));
    }

    #[test]
    fn detail_infers_playable_and_sorts_lines() {
        let raw = json!({
            "id": 7, "title": " 片 ", "year": 1994, "poster": "",
            "lines": [
                { "name": "web", "episodes": [{ "name": "1", "url": "https://a.com/share/1" }] },
                { "name": "", "episodes": [] },
                { "episodes": [
                    { "url": "https://a.com/1.m3u8" },
                    { "name": "空地址", "url": " " },
                    { "name": "强制", "url": "https://a.com/play?id=2", "playable": true,
                      "headers": { " Referer ": " https://a.com/ ", "Bad Name": "x", "X-Inject": "a\r\nHost: evil" } },
                ] },
            ],
        });
        let d = serde_json::from_value::<SourceDetail>(raw)
            .unwrap()
            .normalize()
            .unwrap();
        assert_eq!(
            (
                d.item.id.as_str(),
                d.item.title.as_str(),
                d.item.year.as_deref()
            ),
            ("7", "片", Some("1994"))
        );
        assert_eq!(d.item.poster, None);
        let lines: Vec<_> = d
            .lines
            .iter()
            .map(|l| (l.name.as_str(), l.playable))
            .collect();
        // Empty lines dropped; a nameless line named after its original index; directly playable ones first
        assert_eq!(lines, [("线路3", true), ("web", false)]);
        let names: Vec<_> = d.lines[0]
            .episodes
            .iter()
            .map(|e| (e.name.as_str(), e.playable))
            .collect();
        assert_eq!(names, [("第1集", true), ("强制", true)]);
        // Headers normalized: trimmed, an invalid name and a value containing a newline dropped
        assert_eq!(
            d.lines[0].episodes[1].headers,
            BTreeMap::from([("Referer".to_owned(), "https://a.com/".to_owned())])
        );
        assert!(!d.lines[1].episodes[0].playable);
        // No transfer settings: an empty identity (the URL itself) and one connection
        assert_eq!(
            (
                d.lines[0].episodes[0].key.as_deref(),
                d.lines[0].episodes[0].connections
            ),
            (None, 1)
        );
    }

    #[test]
    fn resolvable_episodes_count_as_playable_lines() {
        let d = serde_json::from_value::<SourceDetail>(json!({
            "id": 1, "title": "片",
            "lines": [
                { "name": "网页", "episodes": [{ "url": "https://a.com/share/1" }] },
                { "name": "原画", "episodes": [{ "url": "fid:9.mp4", "resolve": true, "playable": true }] },
            ],
        }))
        .unwrap()
        .normalize()
        .unwrap();
        // A line whose URL gets resolved counts as playable and comes first; its episodes are not directly playable (not even when `playable` is written) and their URLs are kept as they are
        assert_eq!(
            (d.lines[0].name.as_str(), d.lines[0].playable),
            ("原画", true)
        );
        let e = &d.lines[0].episodes[0];
        assert_eq!(
            (e.url.as_str(), e.playable, e.resolve),
            ("fid:9.mp4", false, true)
        );
        assert!(!d.lines[1].playable && !d.lines[1].episodes[0].resolve);
    }

    #[test]
    fn transfer_connections_are_clamped() {
        let ep = |v| serde_json::from_value::<Episode>(v).unwrap();
        let e = ep(json!({ "url": "https://a.com/x", "key": " fid-1 ", "connections": 4 }));
        assert_eq!((e.key.as_deref(), e.connections), (Some("fid-1"), 4));
        assert_eq!(
            ep(json!({ "url": "u", "connections": 64 })).connections,
            MAX_CONNECTIONS
        );
        assert_eq!(ep(json!({ "url": "u", "connections": 0 })).connections, 1);
        assert_eq!(ep(json!({ "url": "u", "connections": "3" })).connections, 3);
        // A badly written one counts as not written, so the episode is not invalidated
        assert_eq!(
            ep(json!({ "url": "u", "connections": "多", "key": "" })).connections,
            1
        );
        assert_eq!(
            ep(json!({ "url": "u", "key": 12345 })).key.as_deref(),
            Some("12345")
        );
    }

    #[test]
    fn episode_subtitles_tolerate_bad_entries() {
        let ep = |v| serde_json::from_value::<Episode>(v).unwrap();
        let e = ep(json!({
            "url": "https://a.com/1.mkv",
            "subtitles": [{ "url": "https://a.com/1.chs.ass", "lang": "zh-Hans" }, { "url": "https://a.com/1.idx" }, 3],
        }));
        assert!(e.playable);
        assert_eq!(e.subtitles.len(), 1);
        assert_eq!(e.subtitles[0].language.as_deref(), Some("zh-Hans"));
        // Not an array or not written both mean no subtitles
        assert!(
            ep(json!({ "url": "https://a.com/1.mkv", "subtitles": "x" }))
                .subtitles
                .is_empty()
        );
        assert!(
            ep(json!({ "url": "https://a.com/1.mkv" }))
                .subtitles
                .is_empty()
        );
    }

    #[test]
    fn browse_page_drops_bad_entries_and_duplicates() {
        let raw: RawBrowse = serde_json::from_value(json!({
            "folders": [{ "path": " d1 ", "name": " 电影 " }, { "path": "d1", "name": "重复" }, { "path": "", "name": "空" }, 3],
            "items": [{ "id": 1, "title": "片" }, { "id": "1", "title": "重复" }, { "title": "没有 id" }],
        }))
        .unwrap();
        let page = raw.normalize();
        assert_eq!(
            page.folders,
            [SourceFolder {
                path: "d1".into(),
                name: "电影".into()
            }]
        );
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].id, "1");
        // Either may be omitted
        let empty: RawBrowse = serde_json::from_value(json!({})).unwrap();
        assert_eq!(empty.normalize(), BrowsePage::default());
    }

    #[test]
    fn invalid_works() {
        let item = |v| {
            serde_json::from_value::<SourceItem>(v)
                .ok()
                .and_then(SourceItem::normalize)
        };
        assert!(item(json!({ "id": " ", "title": "x" })).is_none());
        assert!(item(json!({ "id": "1", "title": "" })).is_none());
        assert!(item(json!({ "id": [], "title": "x" })).is_none());
    }

    #[test]
    fn match_fields_drop_malformed_items() {
        let item = serde_json::from_value::<SourceItem>(json!({
            "id": 1, "title": "片", "kind": " TV ",
            "aliases": [" 别名 ", "片", "", null, 2046, "别名"],
            "ids": { " Douban ": 123, "imdb": " ", "x": null },
            "people": "张三",
        }))
        .unwrap()
        .normalize()
        .unwrap();
        assert_eq!(item.kind, Some(SourceKind::Tv));
        // Ones equal to the title, empty and duplicate ones dropped, numbers taken as text
        assert_eq!(item.aliases, ["别名", "2046"]);
        assert_eq!(
            item.ids,
            BTreeMap::from([("douban".to_owned(), "123".to_owned())])
        );
        assert_eq!(item.people, ["张三"]);
        // An unrecognized kind and `ids` that is not an object both count as absent
        let item = serde_json::from_value::<SourceItem>(
            json!({ "id": 1, "title": "片", "kind": "short", "ids": [1] }),
        )
        .unwrap()
        .normalize()
        .unwrap();
        assert_eq!((item.kind, item.ids.len()), (None, 0));
    }
}
