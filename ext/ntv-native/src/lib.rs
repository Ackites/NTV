//! NTV native module (`ntv-native`): exposes the QuickJS plugin runtime and extension points
//! (`catalog`, `source`, `resolver`, `theme`, `library_files`) to TSX via `nsh_core`.
//!
//! Layers: `domain` (manifests, media/source models, naming) <- `application` (runtime & use cases)
//! <- `infrastructure` (HTTP, charsets, QuickJS sandbox, worker thread pool); this file only adapts
//! exports and formats errors in the active UI language. All plugin calls run on worker threads
//! ([`infrastructure::worker`]) with cooperative cancellation via `PluginRef.cancel`.

mod application;
mod backup;
// Built into the `ntv-plugin` binary with `--features cli` and compiled in unit tests as well.
#[cfg(any(test, feature = "cli"))]
pub mod cli;
mod domain;
mod i18n;
mod infrastructure;
mod library_files;
mod stremio;
#[cfg(test)]
pub(crate) mod test_support;
mod windows_install;

pub use backup::{
    Backup, ExportFileResult, WebdavConfig, WebdavFileRequest, WebdavPullResult, WebdavPushRequest,
    WebdavPushResult, WebdavTestResult,
};
pub use library_files::LibraryFiles;
pub use stremio::{
    Stremio, StremioAddonCatalogRequest, StremioAddonDescriptor, StremioBehaviorHints,
    StremioCatalogPage, StremioCatalogRequest, StremioCatalogSpec, StremioConfigField,
    StremioConfigKind, StremioExtraMap, StremioExtraSpec, StremioImdbResolveRequest, StremioLink,
    StremioManifest, StremioManifestResult, StremioMetaDetail, StremioMetaPreview,
    StremioMetaRequest, StremioResourceSpec, StremioStream, StremioStreamKind,
    StremioStreamRequest, StremioSubtitle, StremioSubtitleFormat, StremioSubtitleRequest,
    StremioTrailer, StremioUnsupportedReason, StremioVideo,
};
pub use windows_install::DesktopInstall;

use std::{collections::BTreeMap, future::Future};

use nsh_core::prelude::*;

pub use application::{builtins::BuiltinPlugin, runtime::PluginRef, web_meta::PageMeta};
pub use domain::{
    Appearance, BrowsePage, BuiltinSection, Capability, ConfigField, ConfigLevel, ConfigOption,
    Episode, Fact, FieldKind, GlassEffect, GlassSpec, LoginKind, LoginPoll, LoginSpec, LoginStatus,
    Media, MediaDetail, MediaKind, MediaPage, Person, PlayLine, PluginManifest, QrLogin, QrMatrix,
    Resolved, Season, Section, SectionLayout, ShapeSpec, SourceDetail, SourceFolder, SourceItem,
    SourceKind, SourcePage, ThemeSpec, Tile,
};

use crate::i18n::tr;
use application::{
    builtins, catalog, login, resolver, runtime, runtime::PluginError, source, theme, web_meta,
};
use infrastructure::{
    http,
    script::{Services, allowed_url, cancel},
    worker,
};

#[native_module("ntv-native")]
fn native(registry: &mut Registry) {
    registry.module::<Plugins>();
    registry.module::<Catalog>();
    registry.module::<Sources>();
    registry.module::<Resolvers>();
    registry.module::<Themes>();
    registry.module::<LibraryFiles>();
    registry.module::<Stremio>();
    registry.module::<Backup>();
    registry.module::<DesktopInstall>();
}

/// Executes a plugin call on a worker thread in `plugin.language` with cancellation tracking.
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
        let fut = async move { call(plugin, services).await.map_err(|e| e.to_string()) };
        match language {
            Some(lang) => Box::pin(ntv_i18n::in_language(lang, fut)),
            None => Box::pin(fut),
        }
    };
    worker::start(nsh_core::data_dir());
    worker::run(label, http::engine(), token, work).await?
}

macro_rules! run {
    ($plugin:expr, $what:literal, |$p:ident, $s:ident| $call:expr) => {
        invoke($plugin, $what, move |$p, $s| async move { $call.await }).await
    };
}

/// The plugins themselves: built-in plugins, manifests, settings validation, QR sign-in, and cancelling calls.
#[module]
pub struct Plugins;

#[module]
impl Plugins {
    /// Built-in plugins (script sources and manifests localized for `language`, e.g. `en` or `zh`).
    pub fn builtins(language: String) -> Vec<BuiltinPlugin> {
        builtins::all(&language)
    }

    /// Parses and validates a plugin manifest localized for `language`, failing when invalid.
    pub fn manifest(source: String, language: String) -> Result<PluginManifest, String> {
        ntv_i18n::with_language(ntv_i18n::Language::from_tag(&language), || {
            PluginManifest::parse_in(&source, &language).map_err(|e| e.to_string())
        })
    }

    /// Tests plugin-level settings via top-level `validate()` (passing when absent), returning tidied settings or null.
    pub async fn validate(plugin: PluginRef) -> Result<Option<BTreeMap<String, String>>, String> {
        run!(plugin, "validate", |p, s| runtime::validate(
            &p,
            runtime::Scope::Plugin,
            s
        ))
    }

    /// Starts a QR code sign-in (`@login qrcode`), returning the QR content and session token.
    pub async fn login_start(plugin: PluginRef) -> Result<QrLogin, String> {
        run!(plugin, "login.start", |p, s| login::start(&p, s))
    }

    /// Polls QR sign-in status, returning tidied credentials to store on completion.
    pub async fn login_poll(plugin: PluginRef, session: String) -> Result<LoginPoll, String> {
        run!(plugin, "login.poll", |p, s| login::poll(&p, s, &session))
    }

    /// Encodes `text` into a QR matrix for UI rendering, failing if it exceeds capacity.
    pub fn qrcode(text: String) -> Result<QrMatrix, String> {
        QrMatrix::encode(&text).ok_or_else(|| tr!("login.qr_too_long"))
    }

    /// Cancels the in-flight plugin call carrying `ticket`, aborting pending network I/O and interrupting script execution.
    pub fn cancel(ticket: u32) {
        cancel::cancel(ticket);
    }

    /// Reports whether `url`'s host matches `patterns` (`@hosts` / `@match` syntax).
    pub fn host_allowed(patterns: Vec<String>, url: String) -> bool {
        allowed_url(&url, &patterns).is_some()
    }

    /// Deletes a plugin's persisted storage (called on uninstall).
    pub async fn clear_storage(id: String) {
        worker::start(nsh_core::data_dir());
        worker::clear_storage(&id);
    }
}

/// The media library (`catalog` extension point): home sections, lists, detail, search, and related titles.
#[module]
pub struct Catalog;

#[module]
impl Catalog {
    /// Returns the normalized home sections.
    pub async fn home(plugin: PluginRef) -> Result<Vec<Section>, String> {
        run!(plugin, "catalog.home", |p, s| catalog::home(&p, s))
    }

    /// Returns 1-based `page` of the named catalog list.
    pub async fn list(plugin: PluginRef, list_id: String, page: u32) -> Result<MediaPage, String> {
        run!(plugin, "catalog.list", |p, s| catalog::list(
            &p, s, &list_id, page
        ))
    }

    /// Returns an entry's normalized detail, or null when not found.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<MediaDetail>, String> {
        run!(plugin, "catalog.detail", |p, s| catalog::detail(&p, s, &id))
    }

    /// Returns 1-based `page` of a catalog keyword search.
    pub async fn search(
        plugin: PluginRef,
        keyword: String,
        page: u32,
    ) -> Result<MediaPage, String> {
        run!(plugin, "catalog.search", |p, s| catalog::search(
            &p, s, &keyword, page
        ))
    }

    /// Returns media related to `id` (empty when the plugin provides none).
    pub async fn related(plugin: PluginRef, id: String) -> Result<Vec<Media>, String> {
        run!(plugin, "catalog.related", |p, s| catalog::related(
            &p, s, &id
        ))
    }
}

/// Playback sources (`source` extension point): validating instances, searching, browsing, details, and resolving URLs.
#[module]
pub struct Sources;

#[module]
impl Sources {
    /// Tests a playback source instance via `source.validate()` (passing when absent), returning tidied settings or null.
    pub async fn validate(plugin: PluginRef) -> Result<Option<BTreeMap<String, String>>, String> {
        run!(plugin, "source.validate", |p, s| source::validate(&p, s))
    }

    /// Returns 1-based `page` of a playback source keyword search.
    pub async fn search(
        plugin: PluginRef,
        keyword: String,
        page: u32,
    ) -> Result<SourcePage, String> {
        run!(plugin, "source.search", |p, s| source::search(
            &p, s, &keyword, page
        ))
    }

    /// Lists one directory (`path` empty for root), or null when the plugin does not export `browse`.
    pub async fn browse(plugin: PluginRef, path: String) -> Result<Option<BrowsePage>, String> {
        run!(plugin, "source.browse", |p, s| source::browse(&p, s, &path))
    }

    /// Returns a title's lines and episodes, or null when not found.
    pub async fn detail(plugin: PluginRef, id: String) -> Result<Option<SourceDetail>, String> {
        run!(plugin, "source.detail", |p, s| source::detail(&p, s, &id))
    }

    /// Resolves a source-owned episode URL (`resolve: true`) into a playable URL and headers, or null.
    pub async fn resolve(plugin: PluginRef, url: String) -> Result<Option<Resolved>, String> {
        run!(plugin, "source.resolve", |p, s| source::resolve(
            &p, s, &url
        ))
    }
}

/// Web resolvers (`resolver` extension point): turning web playback pages into playable URLs by host.
#[module]
pub struct Resolvers;

#[module]
impl Resolvers {
    /// Resolves `url` into a playable URL and headers, or null when unhandled.
    pub async fn resolve(plugin: PluginRef, url: String) -> Result<Option<Resolved>, String> {
        run!(plugin, "resolver.resolve", |p, s| resolver::resolve(
            &p, s, &url
        ))
    }

    /// Fetches HTML metadata (`og:title`/`twitter:title`/`<title>` and `og:image`/`twitter:image`)
    /// for `url`, returning `isHtml: false` immediately for direct video/audio/playlist responses.
    pub async fn fetch_page_meta(url: String, cancel: Option<String>) -> Result<PageMeta, String> {
        web_meta::fetch(url, cancel).await
    }

    /// Cancels an in-flight `Resolvers.fetchPageMeta` call carrying `token`.
    pub fn cancel(token: String) {
        web_meta::cancel(&token);
    }
}

/// Themes (`theme` extension point): appearance, color overrides, corner radii, and glass shader.
#[module]
pub struct Themes;

#[module]
impl Themes {
    /// Returns the plugin's normalized theme specification.
    pub async fn theme(plugin: PluginRef) -> Result<ThemeSpec, String> {
        run!(plugin, "theme.get", |p, s| theme::theme(&p, s))
    }
}
