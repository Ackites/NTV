//! Sections: the home page and the media detail page consist of a series of sections and the plugin only says "what to draw" (the layout and the data) while the framework draws it with its own components.
//!
//! ```js
//! { id: "hot",    title: "热门",     layout: "hero",    list: "hot" }            // entries come from list(id, page) on demand
//! { id: "series", title: "系列作品", layout: "posters", items: [Media, ...] }    // entries given directly
//! { id: "cats",   title: "分类",     layout: "tiles",   items: [{ title, icon, list }] }
//! { id: "awards", title: "获奖",     layout: "facts",   items: [{ label, value }] }
//! { id: "notes",  title: "幕后",     layout: "text",    text: "……" }
//! { id: "people" }                                                              // detail page: refers to a built-in section
//! ```
//!
//! The layouts are a closed list ([`SectionLayout`]) and each accepts its own data:
//! the media layouts (`hero`, `posters`, `backdrops`) take [`Media`] entries, either as `items` directly or as a `list` (a list id) loaded on demand
//! with a "See all" entry; `tiles` takes tiles leading to lists; `people` takes people; `images` takes image URLs; `facts` takes "name: value"; `text` takes a paragraph.
//!
//! The detail page has four more built-in sections ([`BuiltinSection`]) referred to by their reserved ids, placed where the plugin writes them;
//! when a detail writes no `sections` the default order is used (synopsis, cast, stills, related).

use std::collections::HashSet;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::media::{Media, Person, clean, lenient};

/// At most this many sections per page.
const MAX_SECTIONS: usize = 40;
/// At most this many entries per section.
const MAX_ITEMS: usize = 50;
/// At most this many characters in a `text` section.
const MAX_TEXT_CHARS: usize = 5000;

/// The layout of a section.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SectionLayout {
    /// Large landscape still cards: the first home row (without playback history); drawn as `backdrops` elsewhere.
    Hero,
    /// A row of portrait posters (the default).
    #[default]
    Posters,
    /// A row of landscape still cards.
    Backdrops,
    /// A row of colorful category tiles, tapping one opening its list page.
    Tiles,
    /// A row of people: a round portrait, the name and the role.
    People,
    /// A row of landscape images (stills).
    Images,
    /// A group of "name: value" pairs.
    Facts,
    /// A paragraph (collapsed when too long).
    Text,
}

impl SectionLayout {
    fn parse(value: Option<&str>) -> Self {
        match value.map(str::trim) {
            Some("hero") => Self::Hero,
            Some("backdrops") => Self::Backdrops,
            Some("tiles") => Self::Tiles,
            Some("people") => Self::People,
            Some("images") => Self::Images,
            Some("facts") => Self::Facts,
            Some("text") => Self::Text,
            // Absent or unrecognized: a row of posters
            _ => Self::Posters,
        }
    }

    /// Whether it is a media layout: the entries are [`Media`] and can be loaded from a list on demand.
    fn media(self) -> bool {
        matches!(self, Self::Hero | Self::Posters | Self::Backdrops)
    }
}

/// A built-in section of the detail page: its data comes from the detail itself (or from related recommendations) and the framework draws it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BuiltinSection {
    /// The synopsis (`overview`).
    Overview,
    /// The cast and crew (`directors` and `cast`).
    People,
    /// Stills (`backdrops`).
    Stills,
    /// Related recommendations (`catalog.related`).
    Related,
}

impl BuiltinSection {
    /// The order used when a detail writes no `sections`.
    pub const DEFAULT: [Self; 4] = [Self::Overview, Self::People, Self::Stills, Self::Related];

    /// The section id that refers to it (a reserved name).
    pub fn id(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::People => "people",
            Self::Stills => "stills",
            Self::Related => "related",
        }
    }

    fn parse(id: &str) -> Option<Self> {
        Self::DEFAULT.into_iter().find(|b| b.id() == id)
    }

    /// The sections referring to this built-in one (the framework uses the default title when theirs is empty).
    fn section(self, title: Option<String>) -> Section {
        Section {
            id: self.id().to_owned(),
            title: title.unwrap_or_default(),
            builtin: Some(self),
            ..Section::default()
        }
    }
}

/// A category tile: tapping it opens its list page.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tile {
    /// The name on the tile, which is also the list page's title.
    pub title: String,
    /// The icon name (the values are in the plugin docs); the framework uses a generic icon for an unrecognized one.
    #[serde(default)]
    pub icon: Option<String>,
    /// The list id, handed back to the plugin's `catalog.list`.
    #[serde(deserialize_with = "lenient::string")]
    pub list: String,
}

/// A "name: value" pair.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fact {
    /// The name, such as "上映日期".
    pub label: String,
    /// The value, such as "1994-09-23".
    #[serde(deserialize_with = "lenient::string")]
    pub value: String,
}

/// One section (normalized): only the data its layout uses is non-empty.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Section {
    /// The section id: unique within the page.
    pub id: String,
    /// The title; empty for a built-in section without one (the framework uses the default title).
    pub title: String,
    /// The layout (unused by built-in sections).
    pub layout: SectionLayout,
    /// The built-in section referred to (detail page only); all other fields are empty.
    pub builtin: Option<BuiltinSection>,
    /// Media layouts: the list id loaded on demand (`catalog.list(id, page)`), with a "See all" entry.
    pub list: Option<String>,
    /// Media layouts: the entries given directly.
    pub media: Vec<Media>,
    /// `tiles`: category tiles.
    pub tiles: Vec<Tile>,
    /// `people`: people.
    pub people: Vec<Person>,
    /// `images`: image URLs.
    pub images: Vec<String>,
    /// `facts`: "name: value" pairs.
    pub facts: Vec<Fact>,
    /// `text`: a paragraph.
    pub text: Option<String>,
}

/// Which page a section is on: it decides whether built-in sections can be referred to and how `hero` is drawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page {
    /// The home page (`catalog.home()`).
    Home,
    /// The media detail page (`catalog.detail()`'s `sections`).
    Detail,
}

/// A section as a plugin returned it (not normalized).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSection {
    #[serde(default, deserialize_with = "lenient::opt_string")]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    layout: Option<String>,
    #[serde(default)]
    items: Vec<Value>,
    #[serde(default, deserialize_with = "lenient::opt_string")]
    list: Option<String>,
    #[serde(default)]
    text: Option<String>,
}

/// Normalizes the sections a plugin gave: invalid ones are dropped on their own (missing id, missing title, no content), a repeated id keeps only the first and at most [`MAX_SECTIONS`] are kept.
pub fn normalize_sections(values: Vec<Value>, page: Page) -> Vec<Section> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter_map(|v| normalize(serde_json::from_value::<RawSection>(v).ok()?, page))
        .filter(|s| seen.insert(s.id.clone()))
        .take(MAX_SECTIONS)
        .collect()
}

/// The sections used when a detail writes no `sections`: the built-in ones in their default order.
pub fn default_detail_sections() -> Vec<Section> {
    BuiltinSection::DEFAULT
        .into_iter()
        .map(|b| b.section(None))
        .collect()
}

fn normalize(raw: RawSection, page: Page) -> Option<Section> {
    let id = clean(raw.id)?;
    let title = clean(raw.title);
    if page == Page::Detail
        && let Some(builtin) = BuiltinSection::parse(&id)
    {
        return Some(builtin.section(title));
    }
    let title = title?;
    let mut layout = SectionLayout::parse(raw.layout.as_deref());
    if page == Page::Detail && layout == SectionLayout::Hero {
        layout = SectionLayout::Backdrops;
    }
    let mut section = Section {
        id,
        title,
        layout,
        ..Section::default()
    };
    let items = raw.items.into_iter().take(MAX_ITEMS);
    match layout {
        SectionLayout::Hero | SectionLayout::Posters | SectionLayout::Backdrops => {
            section.list = clean(raw.list);
            section.media = parsed(items, |m: Media| m.normalize());
        }
        SectionLayout::Tiles => {
            section.tiles = parsed(items, |t: Tile| {
                Some(Tile {
                    title: clean(Some(t.title))?,
                    icon: clean(t.icon),
                    list: clean(Some(t.list))?,
                })
            });
        }
        SectionLayout::People => section.people = parsed(items, Person::normalize),
        SectionLayout::Images => {
            section.images = items
                .filter_map(|v| clean(v.as_str().map(str::to_owned)))
                .collect();
        }
        SectionLayout::Facts => {
            section.facts = parsed(items, |f: Fact| {
                Some(Fact {
                    label: clean(Some(f.label))?,
                    value: clean(Some(f.value))?,
                })
            });
        }
        SectionLayout::Text => {
            section.text = clean(raw.text).map(|t| t.chars().take(MAX_TEXT_CHARS).collect());
        }
    }
    has_content(&section).then_some(section)
}

/// Whether a section has anything to draw: a media layout needs entries or a list and the others need their own data.
fn has_content(s: &Section) -> bool {
    match s.layout {
        layout if layout.media() => s.list.is_some() || !s.media.is_empty(),
        SectionLayout::Tiles => !s.tiles.is_empty(),
        SectionLayout::People => !s.people.is_empty(),
        SectionLayout::Images => !s.images.is_empty(),
        SectionLayout::Facts => !s.facts.is_empty(),
        _ => s.text.is_some(),
    }
}

/// Parses and normalizes the entries one by one, dropping invalid ones.
fn parsed<T: serde::de::DeserializeOwned>(
    items: impl Iterator<Item = Value>,
    keep: impl Fn(T) -> Option<T>,
) -> Vec<T> {
    items
        .filter_map(|v| keep(serde_json::from_value::<T>(v).ok()?))
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn run(values: Value, page: Page) -> Vec<Section> {
        normalize_sections(values.as_array().cloned().unwrap_or_default(), page)
    }

    #[test]
    fn each_layout_normalizes_its_data() {
        let s = run(
            json!([
                { "id": "hot", "title": " 热门 ", "layout": "hero", "list": 7 },
                { "id": "series", "title": "系列", "layout": "posters", "items": [
                    { "id": 1, "kind": "movie", "title": "片" }, { "id": "", "kind": "movie", "title": "无 id" }
                ] },
                { "id": "cats", "title": "分类", "layout": "tiles", "items": [
                    { "title": "动作", "icon": " bolt ", "list": "action" }, { "title": "缺榜单" }
                ] },
                { "id": "cast", "title": "主创", "layout": "people", "items": [{ "name": " 甲 ", "role": "" }, { "name": "" }] },
                { "id": "pics", "title": "图", "layout": "images", "items": [" https://a/1.jpg ", 3, ""] },
                { "id": "awards", "title": "获奖", "layout": "facts", "items": [{ "label": "年份", "value": 1994 }, { "label": "空", "value": " " }] },
                { "id": "notes", "title": "幕后", "layout": "text", "text": " 一段话 " },
            ]),
            Page::Home,
        );
        let ids: Vec<_> = s.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            ["hot", "series", "cats", "cast", "pics", "awards", "notes"]
        );
        assert_eq!(
            (s[0].title.as_str(), s[0].layout, s[0].list.as_deref()),
            ("热门", SectionLayout::Hero, Some("7"))
        );
        assert_eq!(s[1].media.len(), 1);
        assert_eq!(
            s[2].tiles,
            [Tile {
                title: "动作".into(),
                icon: Some("bolt".into()),
                list: "action".into()
            }]
        );
        assert_eq!(
            (
                s[3].people.len(),
                s[3].people[0].name.as_str(),
                s[3].people[0].role.clone()
            ),
            (1, "甲", None)
        );
        assert_eq!(s[4].images, ["https://a/1.jpg"]);
        assert_eq!(
            s[5].facts,
            [Fact {
                label: "年份".into(),
                value: "1994".into()
            }]
        );
        assert_eq!(s[6].text.as_deref(), Some("一段话"));
    }

    #[test]
    fn invalid_sections_are_dropped_individually() {
        let s = run(
            json!([
                { "title": "缺 id", "list": "x" },
                { "id": "a", "list": "x" },
                { "id": "b", "title": "没有内容", "layout": "posters" },
                { "id": "c", "title": "条目全无效", "layout": "facts", "items": [{ "label": "x" }] },
                { "id": "d", "title": "不认识的排布当海报", "layout": "carousel", "list": "x" },
                { "id": "d", "title": "重复", "list": "y" },
                "不是对象",
            ]),
            Page::Home,
        );
        assert_eq!(s.len(), 1);
        assert_eq!(
            (s[0].id.as_str(), s[0].layout),
            ("d", SectionLayout::Posters)
        );
        // The home page has no built-in sections: a reserved name is just an ordinary id there
        let s = run(
            json!([{ "id": "people" }, { "id": "related", "title": "推荐", "list": "r" }]),
            Page::Home,
        );
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].builtin, None);
    }

    #[test]
    fn detail_references_builtin_sections() {
        let s = run(
            json!([
                { "id": "people", "title": " 主创 ", "layout": "facts" },
                { "id": "hero", "title": "大图", "layout": "hero", "list": "x" },
                { "id": "overview" },
                { "id": "overview", "title": "重复的只留第一个" },
            ]),
            Page::Detail,
        );
        let got: Vec<_> = s
            .iter()
            .map(|s| (s.id.as_str(), s.builtin, s.title.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("people", Some(BuiltinSection::People), "主创"),
                ("hero", None, "大图"),
                ("overview", Some(BuiltinSection::Overview), ""),
            ]
        );
        // On the detail page `hero` is drawn as landscape still cards
        assert_eq!(s[1].layout, SectionLayout::Backdrops);
        let ids: Vec<_> = default_detail_sections()
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, ["overview", "people", "stills", "related"]);
    }

    #[test]
    fn counts_and_lengths_are_capped() {
        let many: Vec<Value> = (0..60)
            .map(|i| json!({ "id": i, "title": "x", "list": "l" }))
            .collect();
        assert_eq!(normalize_sections(many, Page::Home).len(), MAX_SECTIONS);
        let items: Vec<Value> = (0..80)
            .map(|i| json!({ "label": "x", "value": i }))
            .collect();
        let s = run(
            json!([{ "id": "f", "title": "x", "layout": "facts", "items": items }]),
            Page::Home,
        );
        assert_eq!(s[0].facts.len(), MAX_ITEMS);
        let long = "字".repeat(MAX_TEXT_CHARS + 10);
        let s = run(
            json!([{ "id": "t", "title": "x", "layout": "text", "text": long }]),
            Page::Home,
        );
        assert_eq!(s[0].text.as_ref().unwrap().chars().count(), MAX_TEXT_CHARS);
    }
}
