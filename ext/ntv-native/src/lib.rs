//! The NTV business nshm (`ntv-native`): the plugin runtime and the extension points, exported to TSX.
//!
//!
//! Layers: `domain` (plugin manifests, media library and playback source data) ← `application` (the plugin runtime and the use cases of each extension point) ←

mod application;
mod domain;
mod infrastructure;

use std::{collections::BTreeMap, rc::Rc};

use nsh_core::prelude::*;

pub use application::{builtins::BuiltinPlugin, runtime::PluginRef};
pub use domain::{
    Capability, ConfigField, Episode, FieldKind, ListLayout, Media, MediaDetail, MediaList,
    MediaPage, Person, PlayLine, PluginManifest, SourceDetail, SourceItem, SourcePage,
};

use application::{builtins, catalog, runtime, source};

#[native_module("ntv-native")]
fn native(registry: &mut Registry) {
    registry.module::<Plugins>();
    registry.module::<Catalog>();
    registry.module::<Sources>();
}

#[module]
pub struct Plugins;

#[module]
impl Plugins {
    pub fn builtins() -> Vec<BuiltinPlugin> {
        builtins::all()
    }

    /// Reads the manifest of a plugin source, throwing when it is invalid.
    pub fn manifest(source: String) -> Result<PluginManifest, String> {
        PluginManifest::parse(&source).map_err(|e| e.to_string())
    }

    pub async fn validate(plugin: PluginRef) -> Result<Option<BTreeMap<String, String>>, String> {
        runtime::validate(&plugin, fetcher())
            .await
            .map_err(|e| e.to_string())
    }
}

#[module]
pub struct Catalog;

#[module]
impl Catalog {
    pub async fn lists(plugin: PluginRef) -> Result<Vec<MediaList>, String> {
        catalog::lists(&plugin, fetcher())
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a ranking (starting at 1).
    pub async fn list(plugin: PluginRef, list_id: String, page: u32) -> Result<MediaPage, String> {
        catalog::list(&plugin, fetcher(), &list_id, page)
            .await
            .map_err(|e| e.to_string())
    }

    /// An entry's detail; null when the plugin does not have it.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<MediaDetail>, String> {
        catalog::detail(&plugin, fetcher(), &id)
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(plugin: PluginRef, keyword: String, page: u32) -> Result<MediaPage, String> {
        catalog::search(&plugin, fetcher(), &keyword, page)
            .await
            .map_err(|e| e.to_string())
    }
}

/// A playback source (the `source` extension point): searching films on one instance and taking their lines and episodes.
#[module]
pub struct Sources;

#[module]
impl Sources {
    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(plugin: PluginRef, keyword: String, page: u32) -> Result<SourcePage, String> {
        source::search(&plugin, fetcher(), &keyword, page)
            .await
            .map_err(|e| e.to_string())
    }

    /// A film's detail; null when the source does not have it.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<SourceDetail>, String> {
        source::detail(&plugin, fetcher(), &id)
            .await
            .map_err(|e| e.to_string())
    }
}

fn fetcher() -> Rc<dyn infrastructure::script::Fetcher> {
    Rc::new(infrastructure::script::NshFetcher)
}
