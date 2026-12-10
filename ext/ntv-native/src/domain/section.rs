//! Home and detail page sections returned by `catalog` plugins.
//!
//! Layouts ([`SectionLayout`]) are a closed set: media rows (`hero`, `posters`, `backdrops`) take
//! inline `items` or an on-demand `list` id; `tiles` open lists; `people`, `images`, `facts`, and
//! `text` carry their own payloads. On detail pages (`Page::Detail`), reserved ids (`overview`,
//! `people`, `stills`, `related`) refer to [`BuiltinSection`] slots and `hero` degrades to
//! `backdrops`. Invalid or duplicate-id sections are dropped individually up to [`MAX_SECTIONS`].

use std::collections::HashSet;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::media::{Media, Person, clean, lenient};

const MAX_SECTIONS: usize = 40;
const MAX_ITEMS: usize = 50;
const MAX_TEXT_CHARS: usize = 5000;

/// Visual layout of a section.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SectionLayout {
    Hero,
    #[default]
    Posters,
    Backdrops,
    Tiles,
    People,
    Images,
    Facts,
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
            _ => Self::Posters,
        }
    }
}

/// Built-in sections of the detail page referenced by reserved id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BuiltinSection {
    Overview,
    People,
    Stills,
    Related,
}

impl BuiltinSection {
    pub const DEFAULT: [Self; 4] = [Self::Overview, Self::People, Self::Stills, Self::Related];

    pub fn id(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::People => "people",
            Self::Stills => "stills",
            Self::Related => "related",
        }
    }

    fn section(self, title: Option<String>) -> Section {
        Section {
            id: self.id().to_owned(),
            title: title.unwrap_or_default(),
            builtin: Some(self),
            ..Section::default()
        }
    }
}

/// Category tile linking to a `catalog.list` ranking.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tile {
    pub title: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(deserialize_with = "lenient::string")]
    pub list: String,
}

/// Key-value metadata row in a `facts` section.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fact {
    pub label: String,
    #[serde(deserialize_with = "lenient::string")]
    pub value: String,
}

/// Normalized section: only fields for `layout` (or `builtin`) are populated.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Section {
    pub id: String,
    pub title: String,
    pub layout: SectionLayout,
    pub builtin: Option<BuiltinSection>,
    pub list: Option<String>,
    pub media: Vec<Media>,
    pub tiles: Vec<Tile>,
    pub people: Vec<Person>,
    pub images: Vec<String>,
    pub facts: Vec<Fact>,
    pub text: Option<String>,
}

/// Target page context (controls built-in section references and `hero` degradation).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page {
    Home,
    Detail,
}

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

/// Normalizes plugin sections, dropping invalid or duplicate-id entries up to [`MAX_SECTIONS`].
pub fn normalize_sections(values: Vec<Value>, page: Page) -> Vec<Section> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter_map(|v| normalize(serde_json::from_value::<RawSection>(v).ok()?, page))
        .filter(|s| seen.insert(s.id.clone()))
        .take(MAX_SECTIONS)
        .collect()
}

/// Default detail body sections when a plugin omits `sections`.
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
        && let Some(builtin) = BuiltinSection::DEFAULT.into_iter().find(|b| b.id() == id)
    {
        return Some(builtin.section(title));
    }
    let title = title?;
    let mut layout = SectionLayout::parse(raw.layout.as_deref());
    if page == Page::Detail && layout == SectionLayout::Hero {
        layout = SectionLayout::Backdrops;
    }
    let mut s = Section {
        id,
        title,
        layout,
        ..Section::default()
    };
    let items = raw.items.into_iter().take(MAX_ITEMS);
    let non_empty = match layout {
        SectionLayout::Hero | SectionLayout::Posters | SectionLayout::Backdrops => {
            s.list = clean(raw.list);
            s.media = parsed(items, Media::normalize);
            s.list.is_some() || !s.media.is_empty()
        }
        SectionLayout::Tiles => {
            s.tiles = parsed(items, |t: Tile| {
                Some(Tile {
                    title: clean(Some(t.title))?,
                    icon: clean(t.icon),
                    list: clean(Some(t.list))?,
                })
            });
            !s.tiles.is_empty()
        }
        SectionLayout::People => {
            s.people = parsed(items, Person::normalize);
            !s.people.is_empty()
        }
        SectionLayout::Images => {
            s.images = items
                .filter_map(|v| clean(v.as_str().map(str::to_owned)))
                .collect();
            !s.images.is_empty()
        }
        SectionLayout::Facts => {
            s.facts = parsed(items, |f: Fact| {
                Some(Fact {
                    label: clean(Some(f.label))?,
                    value: clean(Some(f.value))?,
                })
            });
            !s.facts.is_empty()
        }
        SectionLayout::Text => {
            s.text = clean(raw.text).map(|t| t.chars().take(MAX_TEXT_CHARS).collect());
            s.text.is_some()
        }
    };
    non_empty.then_some(s)
}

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
