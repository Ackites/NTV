//!

use std::{fmt, rc::Rc};

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::{
    domain::{ExtensionManifest, ManifestError, Media, MediaDetail, MediaList, MediaPage},
    infrastructure::script::{self, Fetcher, ScriptError},
};

pub const BUILTINS: &[&str] = &[
    include_str!("../../extensions/douban.js"),
    include_str!("../../extensions/tmdb.js"),
];

pub struct ExtensionInput<'a> {
    pub source: &'a str,
    pub env: &'a Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LibraryError {
    /// The manifest is invalid.
    Manifest(ManifestError),
    Script(ScriptError),
    Invalid(String),
}

impl fmt::Display for LibraryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Manifest(e) => e.fmt(f),
            Self::Script(e) => e.fmt(f),
            Self::Invalid(m) => write!(f, "扩展返回的数据无效：{m}"),
        }
    }
}

impl From<ManifestError> for LibraryError {
    fn from(e: ManifestError) -> Self {
        Self::Manifest(e)
    }
}

impl From<ScriptError> for LibraryError {
    fn from(e: ScriptError) -> Self {
        Self::Script(e)
    }
}

pub async fn lists(
    ext: &ExtensionInput<'_>,
    fetcher: Rc<dyn Fetcher>,
) -> Result<Vec<MediaList>, LibraryError> {
    let value = call(ext, fetcher, "lists", &[]).await?;
    let lists = array(value, "lists")?
        .into_iter()
        .filter_map(|v| serde_json::from_value::<MediaList>(v).ok())
        .filter(|l| !l.id.trim().is_empty() && !l.title.trim().is_empty())
        .collect();
    Ok(lists)
}

/// Page `page` (starting at 1) of the list `list_id`.
pub async fn list(
    ext: &ExtensionInput<'_>,
    fetcher: Rc<dyn Fetcher>,
    list_id: &str,
    page: u32,
) -> Result<MediaPage, LibraryError> {
    let value = call(ext, fetcher, "list", &[json!(list_id), json!(page.max(1))]).await?;
    page_of(value, "list")
}

pub async fn search(
    ext: &ExtensionInput<'_>,
    fetcher: Rc<dyn Fetcher>,
    keyword: &str,
    page: u32,
) -> Result<MediaPage, LibraryError> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(MediaPage::default());
    }
    let value = call(
        ext,
        fetcher,
        "search",
        &[json!(keyword), json!(page.max(1))],
    )
    .await?;
    page_of(value, "search")
}

pub async fn detail(
    ext: &ExtensionInput<'_>,
    fetcher: Rc<dyn Fetcher>,
    id: &str,
) -> Result<Option<MediaDetail>, LibraryError> {
    match call(ext, fetcher, "detail", &[json!(id)]).await? {
        Value::Null => Ok(None),
        value => {
            let detail: MediaDetail = parse(value, "detail")?;
            detail
                .normalize()
                .map(Some)
                .ok_or_else(|| LibraryError::Invalid("detail 缺少 id、title 或 kind".to_owned()))
        }
    }
}

async fn call(
    ext: &ExtensionInput<'_>,
    fetcher: Rc<dyn Fetcher>,
    export: &str,
    args: &[Value],
) -> Result<Value, LibraryError> {
    let manifest = ExtensionManifest::parse(ext.source)?;
    let env: Vec<(String, String)> = manifest
        .env
        .iter()
        .filter_map(|spec| {
            let value = ext.env.get(&spec.name)?.as_str()?.trim();
            (!value.is_empty()).then(|| (spec.name.clone(), value.to_owned()))
        })
        .collect();
    Ok(script::call(ext.source, &manifest.hosts, &env, fetcher, export, args).await?)
}

/// `{ items: Media[], hasMore }` → a page; invalid entries are dropped.
fn page_of(value: Value, export: &str) -> Result<MediaPage, LibraryError> {
    let Value::Object(mut object) = value else {
        return Err(LibraryError::Invalid(format!(
            "{export} 应返回 {{ items, hasMore }}"
        )));
    };
    let items = array(object.remove("items").unwrap_or(Value::Null), export)?
        .into_iter()
        .filter_map(|v| serde_json::from_value::<Media>(v).ok()?.normalize())
        .collect();
    let has_more = object
        .get("hasMore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(MediaPage { items, has_more })
}

fn array(value: Value, export: &str) -> Result<Vec<Value>, LibraryError> {
    match value {
        Value::Array(items) => Ok(items),
        _ => Err(LibraryError::Invalid(format!("{export} 应返回数组"))),
    }
}

fn parse<T: DeserializeOwned>(value: Value, export: &str) -> Result<T, LibraryError> {
    serde_json::from_value(value).map_err(|e| LibraryError::Invalid(format!("{export}：{e}")))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tmdb_tests;
