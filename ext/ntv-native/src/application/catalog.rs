//!
//! Plugin return values are normalized into domain types with single invalid entries dropped; a wrong overall shape is an error.

use std::rc::Rc;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef};
use crate::{
    domain::{Capability, Media, MediaDetail, MediaList, MediaPage},
    infrastructure::script::Fetcher,
};

pub async fn lists(
    plugin: &PluginRef,
    fetcher: Rc<dyn Fetcher>,
) -> Result<Vec<MediaList>, PluginError> {
    let value = call(plugin, fetcher, "lists", &[]).await?;
    let lists = array(value, "lists")?
        .into_iter()
        .filter_map(|v| serde_json::from_value::<MediaList>(v).ok()?.normalize())
        .collect();
    Ok(lists)
}

/// Page `page` (starting at 1) of the list `list_id`.
pub async fn list(
    plugin: &PluginRef,
    fetcher: Rc<dyn Fetcher>,
    list_id: &str,
    page: u32,
) -> Result<MediaPage, PluginError> {
    let value = call(plugin, fetcher, "list", &[json!(list_id), json!(page.max(1))]).await?;
    page_of(value, "list")
}

/// Page `page` of a search by keyword; the plugin is not called with an empty keyword.
pub async fn search(
    plugin: &PluginRef,
    fetcher: Rc<dyn Fetcher>,
    keyword: &str,
    page: u32,
) -> Result<MediaPage, PluginError> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(MediaPage::default());
    }
    let args = [json!(keyword), json!(page.max(1))];
    let value = call(plugin, fetcher, "search", &args).await?;
    page_of(value, "search")
}

/// The detail of the entry `id`; `None` when the plugin returns null.
pub async fn detail(
    plugin: &PluginRef,
    fetcher: Rc<dyn Fetcher>,
    id: &str,
) -> Result<Option<MediaDetail>, PluginError> {
    match call(plugin, fetcher, "detail", &[json!(id)]).await? {
        Value::Null => Ok(None),
        value => {
            let detail: MediaDetail = parse(value, "detail")?;
            detail
                .normalize()
                .map(Some)
                .ok_or_else(|| PluginError::Invalid("detail 缺少 id、title 或 kind".to_owned()))
        }
    }
}

async fn call(
    plugin: &PluginRef,
    fetcher: Rc<dyn Fetcher>,
    export: &str,
    args: &[Value],
) -> Result<Value, PluginError> {
    runtime::call(plugin, Capability::Catalog, export, args, fetcher).await
}

/// `{ items: Media[], hasMore }` → a page; invalid entries are dropped.
fn page_of(value: Value, export: &str) -> Result<MediaPage, PluginError> {
    let (items, has_more) = page_parts(value, export)?;
    let items = items
        .into_iter()
        .filter_map(|v| serde_json::from_value::<Media>(v).ok()?.normalize())
        .collect();
    Ok(MediaPage { items, has_more })
}

pub(super) fn page_parts(value: Value, export: &str) -> Result<(Vec<Value>, bool), PluginError> {
    let Value::Object(mut object) = value else {
        return Err(PluginError::Invalid(format!(
            "{export} 应返回 {{ items, hasMore }}"
        )));
    };
    let items = array(object.remove("items").unwrap_or(Value::Null), export)?;
    let has_more = object
        .get("hasMore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok((items, has_more))
}

fn array(value: Value, export: &str) -> Result<Vec<Value>, PluginError> {
    match value {
        Value::Array(items) => Ok(items),
        _ => Err(PluginError::Invalid(format!("{export} 应返回数组"))),
    }
}

pub(super) fn parse<T: DeserializeOwned>(value: Value, export: &str) -> Result<T, PluginError> {
    serde_json::from_value(value).map_err(|e| PluginError::Invalid(format!("{export}：{e}")))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tmdb_tests;
