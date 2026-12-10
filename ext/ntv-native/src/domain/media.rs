//! Media library domain types (`catalog` extension point) and lenient serde deserializers.

use std::collections::BTreeMap;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::section::Section;

pub(super) const MAX_ALIASES: usize = 20;
const MAX_IDS: usize = 10;
const MAX_SEASONS: usize = 100;

/// Media kind: movie or TV series (including variety/animation).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    #[default]
    Movie,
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

/// One media library entry.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    #[serde(deserialize_with = "lenient::string")]
    pub id: String,
    #[serde(deserialize_with = "lenient::media_kind")]
    pub kind: MediaKind,
    pub title: String,
    #[serde(default)]
    pub original_title: Option<String>,
    #[serde(default, deserialize_with = "lenient::opt_string")]
    pub year: Option<String>,
    #[serde(default)]
    pub rating: Option<f64>,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub backdrop: Option<String>,
    #[serde(default)]
    pub logo: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub overview: Option<String>,
}

impl Media {
    pub fn normalize(mut self) -> Option<Self> {
        self.id = clean(Some(self.id))?;
        self.title = clean(Some(self.title))?;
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

/// Cast or crew member.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub name: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
}

impl Person {
    pub fn normalize(self) -> Option<Self> {
        Some(Self {
            name: clean(Some(self.name))?,
            role: clean(self.role),
            avatar: clean(self.avatar),
        })
    }
}

/// One season of a multi-season TV entry (season 0 / specials are excluded).
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Season {
    pub number: u32,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "lenient::opt_string")]
    pub year: Option<String>,
    #[serde(default)]
    pub episode_count: Option<u32>,
    #[serde(default)]
    pub poster: Option<String>,
}

fn normalize_seasons(seasons: Vec<Season>, kind: MediaKind) -> Vec<Season> {
    if kind != MediaKind::Tv {
        return Vec::new();
    }
    let mut out: Vec<Season> = Vec::new();
    for mut s in seasons {
        if s.number == 0 || out.iter().any(|o| o.number == s.number) {
            continue;
        }
        s.title = clean(s.title);
        s.year = clean(s.year);
        s.poster = clean(s.poster);
        s.episode_count = s.episode_count.filter(|n| *n > 0);
        out.push(s);
    }
    out.sort_by_key(|s| s.number);
    out.truncate(MAX_SEASONS);
    out
}

/// Full detail of a media library entry.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaDetail {
    #[serde(flatten)]
    pub media: Media,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default)]
    pub countries: Vec<String>,
    #[serde(default)]
    pub runtime: Option<String>,
    #[serde(default)]
    pub episode_count: Option<u32>,
    #[serde(default)]
    pub directors: Vec<Person>,
    #[serde(default)]
    pub cast: Vec<Person>,
    #[serde(default)]
    pub backdrops: Vec<String>,
    #[serde(default, deserialize_with = "lenient::strings")]
    pub aliases: Vec<String>,
    #[serde(default, deserialize_with = "lenient::string_map")]
    pub ids: BTreeMap<String, String>,
    #[serde(default, deserialize_with = "lenient::list")]
    pub seasons: Vec<Season>,
    /// Populated by the catalog use case via [`super::normalize_sections`].
    #[serde(skip_deserializing)]
    pub sections: Vec<Section>,
}

impl MediaDetail {
    pub fn normalize(mut self) -> Option<Self> {
        self.media = self.media.normalize()?;
        let texts = |v: Vec<String>| v.into_iter().filter_map(|s| clean(Some(s))).collect();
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
        self.runtime = clean(self.runtime);
        self.episode_count = self.episode_count.filter(|n| *n > 0);
        self.directors = self
            .directors
            .into_iter()
            .filter_map(Person::normalize)
            .collect();
        self.cast = self
            .cast
            .into_iter()
            .filter_map(Person::normalize)
            .collect();
        Some(self)
    }
}

/// Paged list of media entries.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPage {
    pub items: Vec<Media>,
    pub has_more: bool,
}

/// Trims whitespace and treats empty strings as `None`.
pub(super) fn clean(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

/// Trims, drops empty/duplicate strings preserving order, capped at `limit`.
pub(super) fn clean_texts(values: Vec<String>, limit: usize) -> Vec<String> {
    let mut out = Vec::new();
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

/// Lowercases keys, trims values, drops empties, capped at [`MAX_IDS`].
pub(super) fn clean_ids(ids: BTreeMap<String, String>) -> BTreeMap<String, String> {
    ids.into_iter()
        .filter_map(|(k, v)| Some((clean(Some(k))?.to_lowercase(), clean(Some(v))?)))
        .take(MAX_IDS)
        .collect()
}

/// Lenient deserializers for plugin-authored JSON (accepting numeric strings, dropping bad elements).
pub(crate) mod lenient {
    use std::collections::BTreeMap;

    use serde::{Deserialize, Deserializer, de::Error};
    use serde_json::Value;

    use crate::i18n::tr;

    fn scalar(value: Value) -> Option<String> {
        match value {
            Value::String(s) => Some(s),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        }
    }

    fn opt_f64<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
        let n = match Value::deserialize(d)? {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse::<f64>().ok(),
            _ => None,
        };
        Ok(n.filter(|n| n.is_finite()))
    }

    pub fn string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        let v = Value::deserialize(d)?;
        scalar(v.clone())
            .ok_or_else(|| D::Error::custom(tr!("plugin_error.string_or_number", value = v)))
    }

    pub fn opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
        match Value::deserialize(d)? {
            Value::Null => Ok(None),
            v => scalar(v.clone())
                .map(Some)
                .ok_or_else(|| D::Error::custom(tr!("plugin_error.string_or_number", value = v))),
        }
    }

    pub fn media_kind<'de, D: Deserializer<'de>>(d: D) -> Result<super::MediaKind, D::Error> {
        let text = String::deserialize(d)?;
        super::MediaKind::parse(&text)
            .ok_or_else(|| D::Error::custom(tr!("plugin_error.kind", value = text)))
    }

    pub fn source_kind<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<crate::domain::SourceKind>, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::String(s) => crate::domain::SourceKind::parse(&s),
            _ => None,
        })
    }

    pub fn strings<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::Array(items) => items.into_iter().filter_map(scalar).collect(),
            other => scalar(other).into_iter().collect(),
        })
    }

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

    pub fn connections<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
        Ok(opt_f64(d)?.map(|n| {
            n.round()
                .clamp(1.0, f64::from(crate::domain::MAX_CONNECTIONS)) as u32
        }))
    }

    pub fn timestamp<'de, D: Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
        Ok(opt_f64(d)?.filter(|n| *n > 0.0))
    }

    pub fn string_map<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<BTreeMap<String, String>, D::Error> {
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
                (2, Some("第 2 季"), Some("2012"), None, None),
            ]
        );
        let d = detail(
            json!({ "id": 1, "kind": "movie", "title": "片", "seasons": [{ "number": 1 }] }),
        );
        assert!(d.seasons.is_empty());
    }
}
