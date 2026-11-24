//!

use nsh_core::prelude::*;

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Category {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct VodSummary {
    pub id: String,
    /// The title.
    pub name: String,
    /// The poster URL.
    pub pic: Option<String>,
    /// A note, such as "更新至第8集" or "HD".
    pub remarks: Option<String>,
    /// The year.
    pub year: Option<String>,
    pub area: Option<String>,
    pub type_name: Option<String>,
    pub category_id: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct VodDetail {
    pub summary: VodSummary,
    /// The lead actors.
    pub actor: Option<String>,
    /// The directors.
    pub director: Option<String>,
    pub content: Option<String>,
    pub lines: Vec<PlayLine>,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PlayLine {
    /// The line's name.
    pub name: String,
    pub playable: bool,
    pub episodes: Vec<Episode>,
}

/// One episode.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct Episode {
    /// The episode name, such as "第01集" or "HD".
    pub name: String,
    pub url: String,
    pub playable: bool,
}

/// One page of videos.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct VodPage {
    pub page: u32,
    pub page_count: u32,
    pub total: u32,
    pub items: Vec<VodSummary>,
}
