//! Media library use cases (`catalog` extension point): home sections, lists, details, search,
//! and optional related recommendations.

use serde_json::{Value, json};

use super::runtime::{self, PluginError, PluginRef, array, decode};
use crate::i18n::tr;
use crate::{
    domain::{
        Capability, Media, MediaDetail, MediaPage, Page, Section, default_detail_sections,
        normalize_sections,
    },
    infrastructure::script::{ScriptError, Services},
};

const MAX_RELATED: usize = 30;

pub async fn home(plugin: &PluginRef, services: Services) -> Result<Vec<Section>, PluginError> {
    let value = runtime::call(plugin, Capability::Catalog, "home", &[], services).await?;
    Ok(normalize_sections(array(value, "home")?, Page::Home))
}

pub async fn list(
    plugin: &PluginRef,
    services: Services,
    list_id: &str,
    page: u32,
) -> Result<MediaPage, PluginError> {
    let (items, has_more) = runtime::paged(
        plugin,
        Capability::Catalog,
        "list",
        &[json!(list_id), json!(page.max(1))],
        services,
        Media::normalize,
    )
    .await?;
    Ok(MediaPage { items, has_more })
}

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
    let (items, has_more) = runtime::paged(
        plugin,
        Capability::Catalog,
        "search",
        &[json!(keyword), json!(page.max(1))],
        services,
        Media::normalize,
    )
    .await?;
    Ok(MediaPage { items, has_more })
}

pub async fn detail(
    plugin: &PluginRef,
    services: Services,
    id: &str,
) -> Result<Option<MediaDetail>, PluginError> {
    match runtime::call(
        plugin,
        Capability::Catalog,
        "detail",
        &[json!(id)],
        services,
    )
    .await?
    {
        Value::Null => Ok(None),
        mut value => {
            let sections = match value.as_object_mut().and_then(|o| o.remove("sections")) {
                Some(Value::Array(items)) => normalize_sections(items, Page::Detail),
                _ => default_detail_sections(),
            };
            let mut detail = decode::<MediaDetail>(value, "detail")?
                .normalize()
                .ok_or_else(|| PluginError::Invalid(tr!("plugin_error.catalog_detail")))?;
            detail.sections = sections;
            Ok(Some(detail))
        }
    }
}

pub async fn related(
    plugin: &PluginRef,
    services: Services,
    id: &str,
) -> Result<Vec<Media>, PluginError> {
    let value = match runtime::call(
        plugin,
        Capability::Catalog,
        "related",
        &[json!(id)],
        services,
    )
    .await
    {
        Err(PluginError::Script(ScriptError::MissingExport(_))) => return Ok(Vec::new()),
        other => other?,
    };
    Ok(array(value, "related")?
        .into_iter()
        .filter_map(|v| serde_json::from_value::<Media>(v).ok()?.normalize())
        .filter(|m| m.id != id)
        .take(MAX_RELATED)
        .collect())
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tmdb_tests;
