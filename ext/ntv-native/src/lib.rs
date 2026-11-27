//! The NTV business nshm (`ntv-native`): the plugin runtime and the extension points, exported to TSX.
//!
//! all come from plugins.
//! Plugins are scripts running in a QuickJS sandbox: the built-in Douban, TMDB, liquid glass and Apple CMS plugins and the third-party ones subscribed by URL
//! are the same thing under the same contract, see `docs_zh/plugins/`.
//!
//! Layers: `domain` (plugin manifests, media library and playback source data) ← `application` (the plugin runtime and the use cases of each extension point) ←

mod application;
mod domain;
mod infrastructure;

use std::{collections::BTreeMap, rc::Rc};

use nsh_core::prelude::*;

pub use application::{builtins::BuiltinPlugin, runtime::PluginRef};
pub use domain::{
    Appearance, BuiltinSection, Capability, ConfigField, ConfigOption, Episode, Fact, FieldKind,
    GlassSpec, Media, MediaDetail, MediaPage, Person, PlayLine, PluginManifest, Resolved, Section,
    SectionLayout, ShapeSpec, SourceDetail, SourceItem, SourcePage, ThemeSpec, Tile,
};

use application::{builtins, catalog, resolver, runtime, source, theme};
use infrastructure::script::{FileStorage, NshFetcher, PluginStorage, Services, allowed_url};

/// What is exported to TSX: `import { Catalog, Plugins, Resolvers, Sources, Themes } from "ntv-native"`.
#[native_module("ntv-native")]
fn native(registry: &mut Registry) {
    registry.module::<Plugins>();
    registry.module::<Catalog>();
    registry.module::<Sources>();
    registry.module::<Resolvers>();
    registry.module::<Themes>();
}

#[module]
pub struct Plugins;

#[module]
impl Plugins {
    /// The built-in plugins (manifests and script sources).
    pub fn builtins() -> Vec<BuiltinPlugin> {
        builtins::all()
    }

    /// Reads the manifest of a plugin source, throwing when it is invalid.
    pub fn manifest(source: String) -> Result<PluginManifest, String> {
        PluginManifest::parse(&source).map_err(|e| e.to_string())
    }

    /// Tests the plugin level settings by calling the plugin's top level `validate()` (a pass when it exports none), returning the settings the plugin tidied or null.
    pub async fn validate(plugin: PluginRef) -> Result<Option<BTreeMap<String, String>>, String> {
        runtime::validate(&plugin, runtime::Scope::Plugin, services())
            .await
            .map_err(|e| e.to_string())
    }

    /// Whether `url`'s host lies within `patterns` (written like the manifest's `@hosts` / `@match`), for picking the plugin that can resolve it.
    pub fn host_allowed(patterns: Vec<String>, url: String) -> bool {
        allowed_url(&url, &patterns).is_some()
    }

    /// Deletes a plugin's storage (on uninstalling it).
    pub fn clear_storage(id: String) {
        storage().save(&id, &Default::default());
    }
}

/// The media library (the `catalog` extension point): the home sections, the rankings, the detail, search and the related items.
#[module]
pub struct Catalog;

#[module]
impl Catalog {
    /// The home page's sections (tidied up).
    pub async fn home(plugin: PluginRef) -> Result<Vec<Section>, String> {
        catalog::home(&plugin, services())
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a ranking (starting at 1).
    pub async fn list(plugin: PluginRef, list_id: String, page: u32) -> Result<MediaPage, String> {
        catalog::list(&plugin, services(), &list_id, page)
            .await
            .map_err(|e| e.to_string())
    }

    /// An entry's detail; null when the plugin does not have it.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<MediaDetail>, String> {
        catalog::detail(&plugin, services(), &id)
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(
        plugin: PluginRef,
        keyword: String,
        page: u32,
    ) -> Result<MediaPage, String> {
        catalog::search(&plugin, services(), &keyword, page)
            .await
            .map_err(|e| e.to_string())
    }

    /// The media related to an entry (the related items and the recommendations), an empty array when the plugin offers none.
    pub async fn related(plugin: PluginRef, id: String) -> Result<Vec<Media>, String> {
        catalog::related(&plugin, services(), &id)
            .await
            .map_err(|e| e.to_string())
    }
}

/// A playback source (the `source` extension point): searching films on one instance and taking their lines and episodes.
#[module]
pub struct Sources;

#[module]
impl Sources {
    /// Tests a playback source instance by calling `source.validate()` (a pass when it exports none), returning the instance settings the plugin tidied or null.
    pub async fn validate(plugin: PluginRef) -> Result<Option<BTreeMap<String, String>>, String> {
        source::validate(&plugin, services())
            .await
            .map_err(|e| e.to_string())
    }

    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(
        plugin: PluginRef,
        keyword: String,
        page: u32,
    ) -> Result<SourcePage, String> {
        source::search(&plugin, services(), &keyword, page)
            .await
            .map_err(|e| e.to_string())
    }

    /// A film's detail; null when the source does not have it.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<SourceDetail>, String> {
        source::detail(&plugin, services(), &id)
            .await
            .map_err(|e| e.to_string())
    }
}

#[module]
pub struct Resolvers;

#[module]
impl Resolvers {
    /// Resolves `url`; null when the plugin cannot.
    pub async fn resolve(plugin: PluginRef, url: String) -> Result<Option<Resolved>, String> {
        resolver::resolve(&plugin, services(), &url)
            .await
            .map_err(|e| e.to_string())
    }
}

/// The theme (the `theme` extension point): the light or dark mode, the colors, the corner radii and the glass material.
#[module]
pub struct Themes;

#[module]
impl Themes {
    /// The theme the plugin gives (tidied up).
    pub async fn theme(plugin: PluginRef) -> Result<ThemeSpec, String> {
        theme::theme(&plugin, services())
            .await
            .map_err(|e| e.to_string())
    }
}

thread_local! {
    static STORAGE: Rc<FileStorage> = Rc::new(FileStorage::new(data_dir()));
}

fn storage() -> Rc<FileStorage> {
    STORAGE.with(Rc::clone)
}

fn services() -> Services {
    Services {
        fetcher: Rc::new(NshFetcher),
        storage: storage() as Rc<dyn PluginStorage>,
    }
}
