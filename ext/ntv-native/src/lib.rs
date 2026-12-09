//! The NTV business nshm (`ntv-native`): the plugin runtime and the extension points, exported to TSX.
//!
//! The app itself is only a framework: the media library (`catalog`), the playback source (`source`), web resolving (`resolver`) and the theme (`theme`)
//! all come from plugins.
//! Plugins are scripts running in a QuickJS sandbox: the built-in Douban, TMDB, liquid glass and Apple CMS plugins and the third-party ones subscribed by URL
//! are the same thing under the same contract, see `docs/plugins/`.
//!
//! Layers: `domain` (plugin manifests, media library and playback source data) ← `application` (the plugin runtime and the use cases of each extension point) ←
//! `infrastructure` (HTTP, encodings, the script runtime and host capabilities, the plugin threads); this file only exports and turns errors into strings.
//!
//! Plugin calls all run on plugin threads ([`infrastructure::worker`]) rather than the engine thread the UI lives on,
//! and every call may carry a cancellation token ([`PluginRef::cancel`]) cancelled with [`Plugins::cancel`] once the UI no longer needs the result.

mod application;
// The command line plugin runner, built into the ntv-plugin binary with `--features cli` and compiled in the tests too (its tests run with cargo test)
#[cfg(any(test, feature = "cli"))]
pub mod cli;
mod domain;
mod i18n;
mod infrastructure;
mod library_files;

pub use library_files::LibraryFiles;

use std::{collections::BTreeMap, future::Future};

use nsh_core::prelude::*;

pub use application::{builtins::BuiltinPlugin, runtime::PluginRef};
pub use domain::{
    Appearance, BrowsePage, BuiltinSection, Capability, ConfigField, ConfigLevel, ConfigOption,
    Episode, Fact, FieldKind, GlassSpec, LoginKind, LoginPoll, LoginSpec, LoginStatus, Media,
    MediaDetail, MediaKind, MediaPage, Person, PlayLine, PluginManifest, QrLogin, QrMatrix,
    Resolved, Season, Section, SectionLayout, ShapeSpec, SourceDetail, SourceFolder, SourceItem,
    SourceKind, SourcePage, ThemeSpec, Tile,
};

use crate::i18n::tr;
use application::{
    builtins, catalog, login, resolver, runtime, runtime::PluginError, source, theme,
};
use infrastructure::{
    net,
    script::{Services, allowed_url, cancel},
    worker,
};

/// What is exported to TSX: `import { Catalog, LibraryFiles, Plugins, Resolvers, Sources, Themes } from "ntv-native"`.
#[native_module("ntv-native")]
fn native(registry: &mut Registry) {
    registry.module::<Plugins>();
    registry.module::<Catalog>();
    registry.module::<Sources>();
    registry.module::<Resolvers>();
    registry.module::<Themes>();
    registry.module::<LibraryFiles>();
}

/// Runs one call on a plugin thread in the language it carries (`PluginRef.language`), registering its cancellation token and turning a
/// failure into a message in that language. `what` is the call's name (such as `source.search`), written into the timing log with the
/// plugin id.
async fn invoke<T, F, Fut>(plugin: PluginRef, what: &str, call: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(PluginRef, Services) -> Fut + Send + 'static,
    Fut: Future<Output = Result<T, PluginError>> + 'static,
{
    let registration = cancel::register(plugin.cancel);
    let token = registration.token.clone();
    let label = match infrastructure::script::manifest(&plugin.source) {
        Ok(manifest) => format!("{} {what}", manifest.id),
        Err(_) => what.to_owned(),
    };
    let language = plugin.language.as_deref().map(ntv_i18n::Language::from_tag);
    let work = move |services| -> futures::future::LocalBoxFuture<'static, Result<T, String>> {
        let call = async move { call(plugin, services).await.map_err(|e| e.to_string()) };
        match language {
            Some(language) => Box::pin(ntv_i18n::in_language(language, call)),
            None => Box::pin(call),
        }
    };
    worker::start(nsh_core::data_dir());
    worker::run(label, net::engine(), token, work).await?
}

/// The plugins themselves: the built-in ones, manifests, settings validation and cancelling calls. A failure rejects with a reason in the app's language.
#[module]
pub struct Plugins;

#[module]
impl Plugins {
    /// The built-in plugins (script sources and manifests with the texts of `language`, such as `en` or `zh`).
    pub fn builtins(language: String) -> Vec<BuiltinPlugin> {
        builtins::all(&language)
    }

    /// Reads the manifest of a plugin source with the texts of `language` (its `@name:en` and the like), throwing when it is invalid.
    pub fn manifest(source: String, language: String) -> Result<PluginManifest, String> {
        // The errors in that language too, whatever the process's
        ntv_i18n::with_language(ntv_i18n::Language::from_tag(&language), || {
            PluginManifest::parse_in(&source, &language).map_err(|e| e.to_string())
        })
    }

    /// Tests the plugin level settings by calling the plugin's top level `validate()` (a pass when it exports none), returning the settings the plugin tidied or null.
    pub async fn validate(plugin: PluginRef) -> Result<Option<BTreeMap<String, String>>, String> {
        invoke(plugin, "validate", |p, s| async move {
            runtime::validate(&p, runtime::Scope::Plugin, s).await
        })
        .await
    }

    /// Starts a QR code sign-in (for a plugin whose manifest declares `@login qrcode`), giving the QR code's content and the session.
    pub async fn login_start(plugin: PluginRef) -> Result<QrLogin, String> {
        invoke(plugin, "login.start", |p, s| async move {
            login::start(&p, s).await
        })
        .await
    }

    /// Polls the scan result, carrying the settings to write on success (at the same level as the login's declaration and tidied by it).
    /// With the credentials in instance settings `plugin.config` has to carry this playback source's settings.
    pub async fn login_poll(plugin: PluginRef, session: String) -> Result<LoginPoll, String> {
        invoke(plugin, "login.poll", move |p, s| async move {
            login::poll(&p, s, &session).await
        })
        .await
    }

    /// Encodes text into a QR code (the UI draws it for a sign-in), throwing when it is too long.
    pub fn qrcode(text: String) -> Result<QrMatrix, String> {
        QrMatrix::encode(&text).ok_or_else(|| tr!("login.qr_too_long"))
    }

    /// Cancels the call holding `ticket` (whose result the UI no longer needs), dropping the network it waits on at once and stopping the running script right after.
    pub fn cancel(ticket: u32) {
        cancel::cancel(ticket);
    }

    /// Whether `url`'s host lies within `patterns` (written like the manifest's `@hosts` / `@match`), for picking the plugin that can resolve it.
    pub fn host_allowed(patterns: Vec<String>, url: String) -> bool {
        allowed_url(&url, &patterns).is_some()
    }

    /// Deletes a plugin's storage (on uninstalling it).
    pub async fn clear_storage(id: String) {
        worker::start(nsh_core::data_dir());
        worker::post(move |storage| storage.clear(&id));
    }
}

/// The media library (the `catalog` extension point): the home sections, the rankings, the detail, search and the related items.
#[module]
pub struct Catalog;

#[module]
impl Catalog {
    /// The home page's sections (tidied up).
    pub async fn home(plugin: PluginRef) -> Result<Vec<Section>, String> {
        invoke(plugin, "catalog.home", |p, s| async move {
            catalog::home(&p, s).await
        })
        .await
    }

    /// Page `page` of a ranking (starting at 1).
    pub async fn list(plugin: PluginRef, list_id: String, page: u32) -> Result<MediaPage, String> {
        invoke(plugin, "catalog.list", move |p, s| async move {
            catalog::list(&p, s, &list_id, page).await
        })
        .await
    }

    /// An entry's detail; null when the plugin does not have it.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<MediaDetail>, String> {
        invoke(plugin, "catalog.detail", move |p, s| async move {
            catalog::detail(&p, s, &id).await
        })
        .await
    }

    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(
        plugin: PluginRef,
        keyword: String,
        page: u32,
    ) -> Result<MediaPage, String> {
        invoke(plugin, "catalog.search", move |p, s| async move {
            catalog::search(&p, s, &keyword, page).await
        })
        .await
    }

    /// The media related to an entry (the related items and the recommendations), an empty array when the plugin offers none.
    pub async fn related(plugin: PluginRef, id: String) -> Result<Vec<Media>, String> {
        invoke(plugin, "catalog.related", move |p, s| async move {
            catalog::related(&p, s, &id).await
        })
        .await
    }
}

/// A playback source (the `source` extension point): searching films on one instance and taking their lines and episodes.
#[module]
pub struct Sources;

#[module]
impl Sources {
    /// Tests a playback source instance by calling `source.validate()` (a pass when it exports none), returning the instance settings the plugin tidied or null.
    pub async fn validate(plugin: PluginRef) -> Result<Option<BTreeMap<String, String>>, String> {
        invoke(plugin, "source.validate", |p, s| async move {
            source::validate(&p, s).await
        })
        .await
    }

    /// Page `page` of a keyword search (starting at 1).
    pub async fn search(
        plugin: PluginRef,
        keyword: String,
        page: u32,
    ) -> Result<SourcePage, String> {
        invoke(plugin, "source.search", move |p, s| async move {
            source::search(&p, s, &keyword, page).await
        })
        .await
    }

    /// Lists one directory (`path` empty for the root), for picking and scanning library directories; null when the plugin exports no `browse` (such a source stays out of the library).
    pub async fn browse(plugin: PluginRef, path: String) -> Result<Option<BrowsePage>, String> {
        invoke(plugin, "source.browse", move |p, s| async move {
            source::browse(&p, s, &path).await
        })
        .await
    }

    /// A film's detail; null when the source does not have it.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<SourceDetail>, String> {
        invoke(plugin, "source.detail", move |p, s| async move {
            source::detail(&p, s, &id).await
        })
        .await
    }

    /// Turns one of this source's own episode URLs (`resolve: true`) into a media URL and headers; null when the plugin cannot.
    pub async fn resolve(plugin: PluginRef, url: String) -> Result<Option<Resolved>, String> {
        invoke(plugin, "source.resolve", move |p, s| async move {
            source::resolve(&p, s, &url).await
        })
        .await
    }
}

/// Web resolving (the `resolver` extension point): turning a playback page and the like into a directly playable media URL by the site's host, shared across the playback sources.
#[module]
pub struct Resolvers;

#[module]
impl Resolvers {
    /// Resolves `url`; null when the plugin cannot.
    pub async fn resolve(plugin: PluginRef, url: String) -> Result<Option<Resolved>, String> {
        invoke(plugin, "resolver.resolve", move |p, s| async move {
            resolver::resolve(&p, s, &url).await
        })
        .await
    }
}

/// The theme (the `theme` extension point): the light or dark mode, the colors, the corner radii and the glass material.
#[module]
pub struct Themes;

#[module]
impl Themes {
    /// The theme the plugin gives (tidied up).
    pub async fn theme(plugin: PluginRef) -> Result<ThemeSpec, String> {
        invoke(plugin, "theme.get", |p, s| async move {
            theme::theme(&p, s).await
        })
        .await
    }
}
