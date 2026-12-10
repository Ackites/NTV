//! Playback source domain types (`source` extension point): items, lines, episodes, and browse pages.
//!
//! Types are both exported to TSX (`JsObject`, camelCase) and deserialized from plugin returns.
//! Normalization trims strings (empty -> absent), infers `playable` from media extensions when
//! omitted, and stably sorts playable lines ahead of web-page lines. Episodes with `resolve: true`
//! are resolved by `source.resolve(url)` before playback (e.g. cloud-drive signed direct links).
//! Transfer hints (`connections`, `key`) follow `docs/transfer.md`: `key` gives a stable file
//! identity across rotating signed URLs for download caching and link renewal.

use std::collections::{BTreeMap, HashSet};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::{
    media::{MAX_ALIASES, clean, clean_ids, clean_texts, lenient},
    subtitle::{Subtitle, clean_subtitles},
};
use crate::i18n::tr;

/// Maximum cast/crew names retained per item.
const MAX_PEOPLE: usize = 40;
/// Maximum parallel HTTP range connections per file (plugins asking for more are clamped):
/// measured on Quark Drive, 4 is optimal and 8 gets throttled; 8 leaves headroom for other drives.
pub const MAX_CONNECTIONS: u32 = 8;
pub const MAX_BROWSE_FOLDERS: usize = 2000;
pub const MAX_BROWSE_ITEMS: usize = 5000;

/// Playable video container and disc image extensions (lowercase ASCII without leading dot,
/// strictly sorted for `binary_search`). Shared with `domain::naming` so URL playability checks
/// and filename classification stay in sync.
pub(crate) const VIDEO_EXTENSIONS: &[&str] = &[
    "3gp", "asf", "avi", "divx", "f4v", "flv", "iso", "m2ts", "m4v", "mkv", "mov", "mp4", "mpeg",
    "mpg", "mts", "ogv", "rm", "rmvb", "ts", "vob", "webm", "wmv",
];

/// Adaptive streaming playlist extensions accepted in playback URLs (strictly sorted).
const PLAYLIST_EXTENSIONS: &[&str] = &["m3u8", "mpd"];

/// Playback source item kind; absent or unrecognized counts as uncertain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Movie,
    Tv,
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

/// One video search/browse item on a playback source.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceItem {
    #[serde(deserialize_with = "lenient::string")]
    pub id: String,
    pub title: String,
    #[serde(default, deserialize_with = "lenient::opt_string")]
    pub year: Option<String>,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub remarks: Option<String>,
    #[serde(default, deserialize_with = "lenient::source_kind")]
    pub kind: Option<SourceKind>,
    #[serde(default, deserialize_with = "lenient::strings")]
    pub aliases: Vec<String>,
    #[serde(default, deserialize_with = "lenient::string_map")]
    pub ids: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "lenient::strings")]
    pub people: Vec<String>,
}

impl SourceItem {
    pub fn normalize(mut self) -> Option<Self> {
        self.id = clean(Some(self.id))?;
        self.title = clean(Some(self.title))?;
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

/// Playback source item with its normalized play lines (playable lines sorted first).
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDetail {
    #[serde(flatten)]
    pub item: SourceItem,
    #[serde(default)]
    pub lines: Vec<PlayLine>,
}

impl SourceDetail {
    pub fn normalize(self) -> Option<Self> {
        let item = self.item.normalize()?;
        let mut lines: Vec<PlayLine> = self
            .lines
            .into_iter()
            .enumerate()
            .filter_map(|(i, line)| line.normalize(i))
            .collect();
        lines.sort_by_key(|line| !line.playable);
        Some(Self { item, lines })
    }
}

/// One playback line containing episodes.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayLine {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub playable: bool,
    #[serde(default)]
    pub episodes: Vec<Episode>,
}

impl PlayLine {
    fn normalize(mut self, index: usize) -> Option<Self> {
        self.episodes = std::mem::take(&mut self.episodes)
            .into_iter()
            .filter(|e| !e.url.trim().is_empty())
            .enumerate()
            .map(|(i, mut e)| {
                if e.name.is_empty() {
                    e.name = tr!("media.episode_default", number = i + 1);
                }
                e
            })
            .collect();
        if self.episodes.is_empty() {
            return None;
        }
        self.name =
            clean(Some(self.name)).unwrap_or_else(|| tr!("media.line_default", number = index + 1));
        self.playable = self.episodes.iter().any(|e| e.playable || e.resolve);
        Some(self)
    }
}

/// One episode entry.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(from = "RawEpisode")]
pub struct Episode {
    pub name: String,
    pub url: String,
    pub playable: bool,
    pub resolve: bool,
    pub headers: BTreeMap<String, String>,
    pub key: Option<String>,
    pub connections: u32,
    pub subtitles: Vec<Subtitle>,
}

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
    #[serde(default, deserialize_with = "lenient::opt_string")]
    key: Option<String>,
    #[serde(default, deserialize_with = "lenient::connections")]
    connections: Option<u32>,
    #[serde(default, deserialize_with = "lenient::list")]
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
            key: clean(raw.key),
            connections: raw.connections.unwrap_or(1),
            subtitles: clean_subtitles(raw.subtitles),
        }
    }
}

/// Paged playback source search result.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePage {
    pub items: Vec<SourceItem>,
    pub has_more: bool,
}

/// One directory entry returned by `source.browse`.
#[derive(Debug, Clone, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFolder {
    #[serde(deserialize_with = "lenient::string")]
    pub path: String,
    #[serde(deserialize_with = "lenient::string")]
    pub name: String,
}

/// Normalized directory listing from `source.browse`.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowsePage {
    pub folders: Vec<SourceFolder>,
    pub items: Vec<SourceItem>,
}

#[derive(Deserialize)]
pub(crate) struct RawBrowse {
    #[serde(default, deserialize_with = "lenient::list")]
    folders: Vec<SourceFolder>,
    #[serde(default, deserialize_with = "lenient::list")]
    items: Vec<SourceItem>,
}

impl RawBrowse {
    pub(crate) fn normalize(self) -> BrowsePage {
        let mut seen = HashSet::new();
        let folders = self
            .folders
            .into_iter()
            .filter_map(|f| {
                let (path, name) = (clean(Some(f.path))?, clean(Some(f.name))?);
                seen.insert(path.clone())
                    .then_some(SourceFolder { path, name })
            })
            .take(MAX_BROWSE_FOLDERS)
            .collect();
        let mut ids = HashSet::new();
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

/// Returns true when `url` uses a fetchable scheme and its path ends with a playable video
/// container, disc image, or adaptive playlist extension.
pub fn is_media_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    if !is_fetchable(&lower) {
        return false;
    }
    let path = lower.split(['?', '#']).next().unwrap_or_default();
    let Some(after_host) = path
        .split_once("://")
        .and_then(|(_, rest)| rest.split_once('/'))
        .map(|(_, p)| p)
    else {
        return false;
    };
    let Some((before, ext)) = after_host.rsplit_once('.') else {
        return false;
    };
    if ext.contains('/') || before.is_empty() || before.ends_with('/') {
        return false;
    }
    VIDEO_EXTENSIONS.binary_search(&ext).is_ok() || PLAYLIST_EXTENSIONS.binary_search(&ext).is_ok()
}

/// Schemes the player can read directly (`http`, `https`, `smb`; input already lowercased).
pub(crate) fn is_fetchable(lower: &str) -> bool {
    ["http://", "https://", "smb://"]
        .iter()
        .any(|scheme| lower.starts_with(scheme))
}

/// Drops malformed header names (empty, whitespace, `:`) and values with CRLF injection.
pub(crate) fn clean_headers(headers: BTreeMap<String, String>) -> BTreeMap<String, String> {
    headers
        .into_iter()
        .filter_map(|(k, v)| {
            let (k, v) = (k.trim().to_owned(), v.trim().to_owned());
            let ok = !k.is_empty()
                && !k.contains(char::is_whitespace)
                && !k.contains(':')
                && !v.contains(['\r', '\n']);
            ok.then_some((k, v))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn extension_tables_are_strictly_sorted() {
        for table in [VIDEO_EXTENSIONS, PLAYLIST_EXTENSIONS] {
            assert!(
                table.windows(2).all(|w| w[0] < w[1]),
                "extension table not strictly sorted: {table:?}"
            );
            assert!(
                table.iter().all(|ext| !ext.is_empty()
                    && ext
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())),
                "extension table must be lowercase ASCII without leading dots: {table:?}"
            );
        }
    }

    #[test]
    fn recognizes_media_urls() {
        for ok in [
            "https://v.site49.example/20261006/12413_83b015d8/index.m3u8",
            "HTTP://a.com/x.MP4?sign=1&t=2",
            "smb://nas/影视/肖申克的救赎.mkv",
            "https://a.com/v/manifest.mpd",
            "https://a.com/1.mov",
            "https://a.com/1.m4v",
            "https://a.com/1.webm",
            "https://a.com/1.flv",
            "https://a.com/1.f4v",
            "https://a.com/1.ts",
            "https://a.com/BDMV/STREAM/00001.m2ts",
            "https://a.com/1.mts",
            "https://a.com/1.AVI?x=1",
            "https://a.com/1.wmv",
            "https://a.com/1.asf",
            "https://a.com/1.rmvb",
            "https://a.com/1.rm",
            "https://a.com/1.mpg",
            "https://a.com/1.mpeg",
            "https://a.com/VIDEO_TS/VTS_01_1.VOB",
            "https://a.com/1.ogv",
            "https://a.com/1.3gp",
            "https://a.com/1.divx#frag",
            "https://a.com/片.iso",
        ] {
            assert!(is_media_url(ok), "{ok}");
        }
        for bad in [
            "smb://nas/影视/说明.txt",
            "ftp://a.com/x.mp4",
            "https://example.mov",
            "https://a.com/.mp4",
            "https://a.com/dir.mp4/page",
            "https://v.site49.example/share/9d0c28b6d738ff820e4fa6cb7e659344",
            "https://hn.site07.example/play/b68YMXVe",
            "https://v.site61.example/20261103/P3YpNFhP/index.html",
            "/x.m3u8",
        ] {
            assert!(!is_media_url(bad), "{bad}");
        }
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
                d.item.year.as_deref(),
                d.item.poster.as_deref()
            ),
            ("7", "片", Some("1994"), None)
        );
        let lines: Vec<_> = d
            .lines
            .iter()
            .map(|l| (l.name.as_str(), l.playable))
            .collect();
        assert_eq!(lines, [("线路3", true), ("web", false)]);
        let names: Vec<_> = d.lines[0]
            .episodes
            .iter()
            .map(|e| (e.name.as_str(), e.playable))
            .collect();
        assert_eq!(names, [("第1集", true), ("强制", true)]);
        assert_eq!(
            d.lines[0].episodes[1].headers,
            BTreeMap::from([("Referer".to_owned(), "https://a.com/".to_owned())])
        );
        assert!(!d.lines[1].episodes[0].playable);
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
            "subtitles": [
                { "url": "https://a.com/1.chs.ass", "lang": "zh-Hans" },
                { "url": "https://a.com/1.idx" },
                { "url": "https://a.com/1.sub" },
                { "url": "https://a.com/1.txt" },
                3
            ],
        }));
        assert!(e.playable && e.subtitles.len() == 2);
        assert_eq!(e.subtitles[0].language.as_deref(), Some("zh-Hans"));
        assert_eq!(e.subtitles[1].url, "https://a.com/1.idx");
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
        assert_eq!(item.aliases, ["别名", "2046"]);
        assert_eq!(
            item.ids,
            BTreeMap::from([("douban".to_owned(), "123".to_owned())])
        );
        assert_eq!(item.people, ["张三"]);
        let item = serde_json::from_value::<SourceItem>(
            json!({ "id": 1, "title": "片", "kind": "short", "ids": [1] }),
        )
        .unwrap()
        .normalize()
        .unwrap();
        assert_eq!((item.kind, item.ids.len()), (None, 0));
    }
}
