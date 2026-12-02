//! Media library data (the `catalog` extension point): media entries, details, people and paging. It comes from media library plugins (Douban and so on) and has nothing to do with playback sources.
//! How the home and detail pages are arranged is in [`super::section`].
//!
//! These types are both the data exported to TSX (`JsObject`, fields in camelCase) and the format of plugin return values
//! (`Deserialize`, camelCase as well). What a plugin returns is normalized by [`Media::normalize`] and the like: trimming,
//! treating an empty string as absent and clamping the rating to (0, 10].

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::section::Section;

/// The kind of a media. The plugin's spelling is case insensitive and may carry spaces (`" TV "`); an unrecognized one makes the whole media invalid.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    /// A movie.
    #[default]
    Movie,
    /// A series (variety shows and animated series count too).
    Tv,
}

impl MediaKind {
    fn parse(text: &str) -> Option<Self> {
        match text.trim().to_ascii_lowercase().as_str() {
            "movie" => Some(Self::Movie),
            "tv" => Some(Self::Tv),
            _ => None,
        }
    }
}

/// One media in the media library: a movie or a series.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    /// An id unique within the plugin, handed back unchanged to the plugin's `detail`.
    #[serde(deserialize_with = "lenient::string")]
    pub id: String,
    /// A movie or a series.
    #[serde(deserialize_with = "lenient::media_kind")]
    pub kind: MediaKind,
    /// The title.
    pub title: String,
    /// The original title (empty when it equals the title).
    #[serde(default)]
    pub original_title: Option<String>,
    /// The year.
    #[serde(default, deserialize_with = "lenient::opt_string")]
    pub year: Option<String>,
    /// The rating, 0 to 10; empty when there is none.
    #[serde(default)]
    pub rating: Option<f64>,
    /// The portrait poster URL.
    #[serde(default)]
    pub poster: Option<String>,
    /// The landscape backdrop URL.
    #[serde(default)]
    pub backdrop: Option<String>,
    /// The title logo (an image with a transparent background); the detail page shows it instead of a large title when present.
    #[serde(default)]
    pub logo: Option<String>,
    /// The card subtitle, such as "更新至12集" or "2026 / 中国大陆 / 古装".
    #[serde(default)]
    pub subtitle: Option<String>,
    /// The synopsis.
    #[serde(default)]
    pub overview: Option<String>,
}

impl Media {
    /// Normalizes an entry a plugin returned; `None` when the id or title is missing (an unrecognized kind is already invalid at deserialization).
    pub fn normalize(mut self) -> Option<Self> {
        self.id = self.id.trim().to_owned();
        self.title = self.title.trim().to_owned();
        if self.id.is_empty() || self.title.is_empty() {
            return None;
        }
        for field in [
            &mut self.original_title,
            &mut self.year,
            &mut self.poster,
            &mut self.backdrop,
            &mut self.logo,
            &mut self.subtitle,
            &mut self.overview,
        ] {
            *field = clean(field.take());
        }
        if self.original_title.as_deref() == Some(self.title.as_str()) {
            self.original_title = None;
        }
        self.rating = self.rating.filter(|r| *r > 0.0 && *r <= 10.0);
        Some(self)
    }
}

/// A cast or crew member.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    /// The name.
    pub name: String,
    /// The character name or job, such as "安迪·杜佛兰".
    #[serde(default)]
    pub role: Option<String>,
    /// The portrait URL.
    #[serde(default)]
    pub avatar: Option<String>,
}

impl Person {
    /// Normalizes a person a plugin returned; `None` without a name.
    pub fn normalize(self) -> Option<Self> {
        Some(Self {
            name: clean(Some(self.name))?,
            role: clean(self.role),
            avatar: clean(self.avatar),
        })
    }
}

/// One season of a series: when the media library has a multi-season show as one entry (TMDB) it lists the seasons, and the detail page picks one and matches playback sources per season.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Season {
    /// The season number, starting at 1 (season 0, specials and the like, is not listed).
    pub number: u32,
    /// The name, such as "第 2 季"; the framework writes "第 N 季" when there is none.
    #[serde(default)]
    pub title: Option<String>,
    /// This season's year (its first airing).
    #[serde(default, deserialize_with = "lenient::opt_string")]
    pub year: Option<String>,
    /// This season's episode count.
    #[serde(default)]
    pub episode_count: Option<u32>,
    /// This season's poster.
    #[serde(default)]
    pub poster: Option<String>,
}

/// At most this many seasons are listed.
const MAX_SEASONS: usize = 100;

/// The seasons: season 0 and duplicate numbers dropped, sorted by number; movies have no seasons.
fn normalize_seasons(seasons: Vec<Season>, kind: MediaKind) -> Vec<Season> {
    if kind != MediaKind::Tv {
        return Vec::new();
    }
    let mut out: Vec<Season> = Vec::new();
    for mut s in seasons {
        if s.number == 0 || out.iter().any(|o| o.number == s.number) {
            continue;
        }
        s.title = clean(s.title.take());
        s.year = clean(s.year.take());
        s.poster = clean(s.poster.take());
        s.episode_count = s.episode_count.filter(|n| *n > 0);
        out.push(s);
    }
    out.sort_by_key(|s| s.number);
    out.truncate(MAX_SEASONS);
    out
}

/// A media detail.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDetail {
    /// The entry itself (a plugin returns it on the same level as the fields below).
    #[serde(flatten)]
    pub media: Media,
    /// The genres, such as "剧情" and "犯罪".
    #[serde(default)]
    pub genres: Vec<String>,
    /// The production countries or regions.
    #[serde(default)]
    pub countries: Vec<String>,
    /// The runtime, such as "142分钟".
    #[serde(default)]
    pub runtime: Option<String>,
    /// The total episode count of a series; empty for movies.
    #[serde(default)]
    pub episode_count: Option<u32>,
    /// The directors.
    #[serde(default)]
    pub directors: Vec<Person>,
    /// The lead actors.
    #[serde(default)]
    pub cast: Vec<Person>,
    /// More landscape stills.
    #[serde(default)]
    pub backdrops: Vec<String>,
    /// Aliases (other translations, regional titles, Simplified and Traditional spellings and so on), compared like the title when matching playback sources; excludes the title and original title.
    #[serde(default, deserialize_with = "lenient::strings")]
    pub aliases: Vec<String>,
    /// External ids keyed by lowercase site name: `douban` (the Douban entry id), `tmdb`, `imdb`. A playback source video carrying the same key is recognized as the same work by it.
    #[serde(default, deserialize_with = "lenient::string_map")]
    pub ids: BTreeMap<String, String>,
    /// The seasons (series only, and only when the media library has the seasons as one entry), sorted by number. A badly written season is dropped on its own.
    #[serde(default, deserialize_with = "lenient::list")]
    pub seasons: Vec<Season>,
    /// The sections of the detail body (below the playback area), normalized; the default order of the built-in sections when the plugin writes no `sections`.
    /// The `sections` a plugin returns are read and normalized by the use case layer on their own ([`super::normalize_sections`]) and are not deserialized here.
    #[serde(skip_deserializing)]
    pub sections: Vec<Section>,
}

impl MediaDetail {
    /// Normalizes a detail a plugin returned; `None` when the entry itself is invalid.
    pub fn normalize(mut self) -> Option<Self> {
        self.media = self.media.normalize()?;
        let texts = |v: Vec<String>| {
            v.into_iter()
                .filter_map(|s| clean(Some(s)))
                .collect::<Vec<_>>()
        };
        self.genres = texts(self.genres);
        self.countries = texts(self.countries);
        self.backdrops = texts(self.backdrops);
        let names = [
            Some(self.media.title.as_str()),
            self.media.original_title.as_deref(),
        ];
        self.aliases = clean_texts(std::mem::take(&mut self.aliases), MAX_ALIASES)
            .into_iter()
            .filter(|a| !names.contains(&Some(a.as_str())))
            .collect();
        self.ids = clean_ids(std::mem::take(&mut self.ids));
        self.seasons = normalize_seasons(std::mem::take(&mut self.seasons), self.media.kind);
        self.runtime = clean(self.runtime.take());
        self.episode_count = self.episode_count.filter(|n| *n > 0);
        let people = |v: Vec<Person>| {
            v.into_iter()
                .filter_map(Person::normalize)
                .collect::<Vec<_>>()
        };
        self.directors = people(self.directors);
        self.cast = people(self.cast);
        Some(self)
    }
}

/// One page of media.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPage {
    /// This page's entries (invalid ones already dropped).
    pub items: Vec<Media>,
    /// Whether there is another page.
    pub has_more: bool,
}

/// Trims; an empty string counts as absent.
pub(super) fn clean(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

/// At most this many aliases are kept (they are compared pairwise, so this bounds the cost).
pub(super) const MAX_ALIASES: usize = 20;

/// At most this many external ids are kept.
const MAX_IDS: usize = 10;

/// A list of strings: trimmed, empty and duplicate ones dropped (order kept), at most `limit`.
pub(super) fn clean_texts(values: Vec<String>, limit: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values.into_iter().filter_map(|s| clean(Some(s))) {
        if out.len() == limit {
            break;
        }
        if !out.contains(&value) {
            out.push(value);
        }
    }
    out
}

/// External ids: keys trimmed and lowercased, values trimmed; entries with an empty key or value are dropped, at most [`MAX_IDS`].
pub(super) fn clean_ids(ids: BTreeMap<String, String>) -> BTreeMap<String, String> {
    ids.into_iter()
        .filter_map(|(key, value)| Some((clean(Some(key))?.to_lowercase(), clean(Some(value))?)))
        .take(MAX_IDS)
        .collect()
}

/// A lenient field: a string or a number is accepted (plugins often write ids and years as numbers).
pub(crate) mod lenient {
    use serde::{Deserialize, Deserializer, de::Error};
    use serde_json::Value;

    use crate::i18n::tr;

    pub fn string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        match Value::deserialize(d)? {
            Value::String(s) => Ok(s),
            Value::Number(n) => Ok(n.to_string()),
            other => Err(D::Error::custom(tr!(
                "plugin_error.string_or_number",
                value = other
            ))),
        }
    }

    pub fn opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
        match Value::deserialize(d)? {
            Value::Null => Ok(None),
            Value::String(s) => Ok(Some(s)),
            Value::Number(n) => Ok(Some(n.to_string())),
            other => Err(D::Error::custom(tr!(
                "plugin_error.string_or_number",
                value = other
            ))),
        }
    }

    /// The kind of a media: case insensitive, spaces removed; an unrecognized one is an error (the whole media is invalid).
    pub fn media_kind<'de, D: Deserializer<'de>>(d: D) -> Result<super::MediaKind, D::Error> {
        let text = String::deserialize(d)?;
        super::MediaKind::parse(&text)
            .ok_or_else(|| D::Error::custom(tr!("plugin_error.kind", value = text)))
    }

    /// The kind of a playback source video: case insensitive, spaces removed; `None` when absent, not a string or unrecognized (taken as uncertain).
    pub fn source_kind<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<crate::domain::SourceKind>, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::String(s) => crate::domain::SourceKind::parse(&s),
            _ => None,
        })
    }

    /// A string or number value; `None` for anything else (null, objects and so on).
    fn scalar(value: Value) -> Option<String> {
        match value {
            Value::String(s) => Some(s),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        }
    }

    /// A list of strings: the strings and numbers of an array, other items skipped; a single string counts as one item; null is empty.
    /// Used for the nice-to-have fields (aliases, cast): a badly written item is dropped instead of invalidating the whole video.
    pub fn strings<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::Array(items) => items.into_iter().filter_map(scalar).collect(),
            other => scalar(other).into_iter().collect(),
        })
    }

    /// A list of objects: the items of an array that read as `T`, unreadable ones skipped on their own; empty when it is not an array.
    pub fn list<'de, D: Deserializer<'de>, T: serde::de::DeserializeOwned>(
        d: D,
    ) -> Result<Vec<T>, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::Array(items) => items
                .into_iter()
                .filter_map(|v| serde_json::from_value(v).ok())
                .collect(),
            _ => Vec::new(),
        })
    }

    /// The connection count: a number (or a numeric string), rounded and clamped to 1 to [`MAX_CONNECTIONS`](crate::domain::MAX_CONNECTIONS);
    /// `None` when absent or badly written (the host decides, 1 for an episode).
    pub fn connections<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
        let n = match Value::deserialize(d)? {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        };
        Ok(n.filter(|n| n.is_finite()).map(|n| {
            n.round()
                .clamp(1.0, f64::from(crate::domain::MAX_CONNECTIONS)) as u32
        }))
    }

    /// A timestamp (milliseconds): a positive finite number (or numeric string); `None` when absent or badly written.
    pub fn timestamp<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
        let n = match Value::deserialize(d)? {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        };
        Ok(n.filter(|n| n.is_finite() && *n > 0.0))
    }

    /// A key to string map: values are strings or numbers, other items skipped; empty when it is not an object.
    pub fn string_map<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<std::collections::BTreeMap<String, String>, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::Object(map) => map
                .into_iter()
                .filter_map(|(k, v)| Some((k, scalar(v)?)))
                .collect(),
            _ => Default::default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn detail(v: serde_json::Value) -> MediaDetail {
        serde_json::from_value::<MediaDetail>(v)
            .unwrap()
            .normalize()
            .unwrap()
    }

    #[test]
    fn seasons_drop_specials_and_duplicates_and_sort() {
        let d = detail(json!({
            "id": 1, "kind": "tv", "title": "剧",
            "seasons": [
                { "number": 2, "title": " 第 2 季 ", "year": 2012, "episodeCount": 0, "poster": "" },
                { "number": 0, "title": "特别篇" },
                { "number": 1 },
                { "number": 2, "title": "重复" },
                { "number": "x" },
                null,
            ],
        }));
        let seasons: Vec<_> = d
            .seasons
            .iter()
            .map(|s| {
                (
                    s.number,
                    s.title.as_deref(),
                    s.year.as_deref(),
                    s.episode_count,
                    s.poster.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            seasons,
            [
                (1, None, None, None, None),
                (2, Some("第 2 季"), Some("2012"), None, None)
            ]
        );
        // Movies have no seasons
        let d = detail(
            json!({ "id": 1, "kind": "movie", "title": "片", "seasons": [{ "number": 1 }] }),
        );
        assert!(d.seasons.is_empty());
    }
}
