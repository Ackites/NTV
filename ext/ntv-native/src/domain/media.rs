//!
//! These types are both the data exported to TSX (`JsObject`, fields in camelCase) and the format of //! plugin return values
//! (`Deserialize`, camelCase as well). What a plugin returns is normalized by [`Media::normalize`] and //! the like: trimming,
//! treating an empty string as absent and clamping the rating to (0, 10].

use nsh_core::prelude::*;
use serde::Deserialize;

/// One media in the media library: a movie or a series.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    /// An id unique within the plugin, handed back unchanged to the plugin's `detail`.
    #[serde(deserialize_with = "lenient::string")]
    pub id: String,
    pub kind: String,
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
    /// The title logo (an image with a transparent background); the detail page shows it instead of a     /// large title when present.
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
    pub fn normalize(mut self) -> Option<Self> {
        self.id = self.id.trim().to_owned();
        self.title = self.title.trim().to_owned();
        self.kind = self.kind.trim().to_ascii_lowercase();
        if self.id.is_empty()
            || self.title.is_empty()
            || !matches!(self.kind.as_str(), "movie" | "tv")
        {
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
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize)]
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

/// A media detail.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize)]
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
        self.runtime = clean(self.runtime.take());
        self.episode_count = self.episode_count.filter(|n| *n > 0);
        let people = |v: Vec<Person>| {
            v.into_iter()
                .filter_map(|p| {
                    let name = clean(Some(p.name))?;
                    Some(Person {
                        name,
                        role: clean(p.role),
                        avatar: clean(p.avatar),
                    })
                })
                .collect::<Vec<_>>()
        };
        self.directors = people(self.directors);
        self.cast = people(self.cast);
        Some(self)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum)]
pub enum ListLayout {
    Hero,
    Tiles,
    #[default]
    Posters,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaList {
    #[serde(deserialize_with = "lenient::string")]
    pub id: String,
    pub title: String,
    #[serde(default, deserialize_with = "lenient::layout")]
    pub layout: ListLayout,
    #[serde(default)]
    pub icon: Option<String>,
}

impl MediaList {
    pub fn normalize(mut self) -> Option<Self> {
        self.id = self.id.trim().to_owned();
        self.title = self.title.trim().to_owned();
        self.icon = clean(self.icon.take());
        (!self.id.is_empty() && !self.title.is_empty()).then_some(self)
    }
}

/// One page of media.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct MediaPage {
    /// This page's entries (invalid ones already dropped).
    pub items: Vec<Media>,
    /// Whether there is another page.
    pub has_more: bool,
}

/// Trims; an empty string counts as absent.
fn clean(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

/// A lenient field: a string or a number is accepted (plugins often write ids and years as numbers).
pub(crate) mod lenient {
    use serde::{Deserialize, Deserializer, de::Error};
    use serde_json::Value;

    use super::ListLayout;

    pub fn layout<'de, D: Deserializer<'de>>(d: D) -> Result<ListLayout, D::Error> {
        Ok(match Value::deserialize(d)? {
            Value::String(s) if s.trim() == "hero" => ListLayout::Hero,
            Value::String(s) if s.trim() == "tiles" => ListLayout::Tiles,
            _ => ListLayout::Posters,
        })
    }

    pub fn string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        match Value::deserialize(d)? {
            Value::String(s) => Ok(s),
            Value::Number(n) => Ok(n.to_string()),
            other => Err(D::Error::custom(format!("应为字符串或数字：{other}"))),
        }
    }

    pub fn opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
        match Value::deserialize(d)? {
            Value::Null => Ok(None),
            Value::String(s) => Ok(Some(s)),
            Value::Number(n) => Ok(Some(n.to_string())),
            other => Err(D::Error::custom(format!("应为字符串或数字：{other}"))),
        }
    }
}
