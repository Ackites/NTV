//! The media library use cases (the `catalog` extension point): fetching the home sections, paged lists, details (including the detail page's sections), search and related recommendations (optional) through a media library plugin.
//!
//! Plugin return values are normalized into domain types with single invalid entries dropped; a wrong overall shape is an error.

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef};
use crate::{
    domain::{
        Capability, Media, MediaDetail, MediaPage, Page, Section, default_detail_sections,
        normalize_sections,
    },
    infrastructure::script::{ScriptError, Services},
};

/// The home sections (`catalog.home()`) in the order the plugin gave; invalid ones are dropped.
pub async fn home(plugin: &PluginRef, services: Services) -> Result<Vec<Section>, PluginError> {
    let value = call(plugin, services, "home", &[]).await?;
    Ok(normalize_sections(array(value, "home")?, Page::Home))
}

/// Page `page` (starting at 1) of the list `list_id`.
pub async fn list(
    plugin: &PluginRef,
    services: Services,
    list_id: &str,
    page: u32,
) -> Result<MediaPage, PluginError> {
    let value = call(
        plugin,
        services,
        "list",
        &[json!(list_id), json!(page.max(1))],
    )
    .await?;
    page_of(value, "list")
}

/// Page `page` of a search by keyword; the plugin is not called with an empty keyword.
pub async fn search(
    plugin: &PluginRef,
    services: Services,
    keyword: &str,
    page: u32,
) -> Result<MediaPage, PluginError> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Ok(MediaPage::default());
    }
    let args = [json!(keyword), json!(page.max(1))];
    let value = call(plugin, services, "search", &args).await?;
    page_of(value, "search")
}

/// The detail of the entry `id`; `None` when the plugin returns null.
pub async fn detail(
    plugin: &PluginRef,
    services: Services,
    id: &str,
) -> Result<Option<MediaDetail>, PluginError> {
    match call(plugin, services, "detail", &[json!(id)]).await? {
        Value::Null => Ok(None),
        mut value => {
            // The detail page's sections are normalized separately: the default order of the built-in ones is used when absent (or not an array)
            let sections = match value.as_object_mut().and_then(|o| o.remove("sections")) {
                Some(Value::Array(items)) => normalize_sections(items, Page::Detail),
                _ => default_detail_sections(),
            };
            let detail: MediaDetail = parse(value, "detail")?;
            let mut detail = detail
                .normalize()
                .ok_or_else(|| PluginError::Invalid("detail 缺少 id、title 或 kind".to_owned()))?;
            detail.sections = sections;
            Ok(Some(detail))
        }
    }
}

/// At most this many related recommendations are taken.
const MAX_RELATED: usize = 30;

/// The media related to the entry `id` (the optional `related` export): empty without that export; invalid entries and `id` itself are dropped, at most [`MAX_RELATED`].
pub async fn related(
    plugin: &PluginRef,
    services: Services,
    id: &str,
) -> Result<Vec<Media>, PluginError> {
    let value = match call(plugin, services, "related", &[json!(id)]).await {
        Err(PluginError::Script(ScriptError::MissingExport(_))) => return Ok(Vec::new()),
        other => other?,
    };
    let items = array(value, "related")?
        .into_iter()
        .filter_map(|v| serde_json::from_value::<Media>(v).ok()?.normalize())
        .filter(|m| m.id != id)
        .take(MAX_RELATED)
        .collect();
    Ok(items)
}

async fn call(
    plugin: &PluginRef,
    services: Services,
    export: &str,
    args: &[Value],
) -> Result<Value, PluginError> {
    runtime::call(plugin, Capability::Catalog, export, args, services).await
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
