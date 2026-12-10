//! Stremio Protocol v3 client and Douban -> IMDb bridge exported to TSX as `Stremio`.
//!
//! Layers:
//! - `types`: public `JsObject`/`PropEnum` DTOs mirroring `.nsh/types/ntv-native.d.ts`
//! - `url`: canonicalization (`stremio://` -> `https://`), RFC 3986 encoding, SSRF guards, redaction
//! - `mapper`: pure JSON normalizers and NTV `Media`/`MediaDetail` projections
//! - `client`: bounded, cached, cancellable Protocol v3 HTTP client over NTV's `Fetcher`
//! - `bridge`: Douban -> IMDb cached resolver (Cinemeta + optional TMDB fallback)

mod bridge;
mod client;
mod mapper;
mod types;
mod url;

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, VecDeque},
    future::Future,
};

use nsh_core::prelude::*;

pub use types::{
    StremioAddonCatalogRequest, StremioAddonDescriptor, StremioBehaviorHints, StremioCatalogPage,
    StremioCatalogRequest, StremioCatalogSpec, StremioConfigField, StremioConfigKind,
    StremioExtraMap, StremioExtraSpec, StremioImdbResolveRequest, StremioLink, StremioManifest,
    StremioManifestResult, StremioMetaDetail, StremioMetaPreview, StremioMetaRequest,
    StremioResourceSpec, StremioStream, StremioStreamKind, StremioStreamRequest, StremioSubtitle,
    StremioSubtitleFormat, StremioSubtitleRequest, StremioTrailer, StremioUnsupportedReason,
    StremioVideo,
};

use self::client::{ClientError, StremioClient};
use crate::infrastructure::{
    http,
    script::{Services, cancel::CancelToken},
    worker,
};

/// Maximum early cancellations remembered before their matching `Stremio.*` call starts.
const MAX_EARLY_CANCELS: usize = 256;

#[derive(Default)]
struct CancelRegistry {
    running: HashMap<String, CancelToken>,
    early: VecDeque<String>,
}

thread_local! {
    static CANCEL_REGISTRY: RefCell<CancelRegistry> = RefCell::default();
}

struct CancelGuard {
    key: Option<String>,
    token: CancelToken,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            CANCEL_REGISTRY.with_borrow_mut(|r| {
                r.running.remove(&key);
            });
        }
    }
}

fn register_cancel(token_id: Option<String>) -> CancelGuard {
    let key = token_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let token = CancelToken::default();
    if let Some(k) = &key {
        CANCEL_REGISTRY.with_borrow_mut(|r| {
            if let Some(pos) = r.early.iter().position(|e| e == k) {
                r.early.remove(pos);
                token.cancel();
            }
            r.running.insert(k.clone(), token.clone());
        });
    }
    CancelGuard { key, token }
}

fn cancel_by_id(token_id: &str) {
    let key = token_id.trim();
    if key.is_empty() {
        return;
    }
    CANCEL_REGISTRY.with_borrow_mut(|r| match r.running.get(key) {
        Some(token) => token.cancel(),
        None => {
            if r.early.len() >= MAX_EARLY_CANCELS {
                r.early.pop_front();
            }
            r.early.push_back(key.to_owned());
        }
    });
}

/// Runs a Stremio client operation off the UI thread on the shared worker pool while proxying
/// network requests through the engine thread's `host_limit` + `nsh_core::fetch`.
async fn invoke<T, F, Fut>(label: &str, token: Option<String>, call: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(StremioClient, CancelToken) -> Fut + Send + 'static,
    Fut: Future<Output = Result<T, ClientError>> + 'static,
{
    let guard = register_cancel(token);
    let cancel_token = guard.token.clone();
    let work =
        move |services: Services| -> futures::future::LocalBoxFuture<'static, Result<T, String>> {
            let client = StremioClient::new(services.fetcher);
            let cancel = services.cancel;
            Box::pin(async move { call(client, cancel).await.map_err(|e| e.to_string()) })
        };
    worker::start(nsh_core::data_dir());
    worker::run(label.to_owned(), http::engine(), cancel_token, work).await?
}

/// Stremio Protocol v3 client and Douban -> IMDb bridge.
#[module]
pub struct Stremio;

#[module]
impl Stremio {
    /// Fetches, validates, and normalizes an addon `manifest.json` (`stremio://` supported).
    pub async fn fetch_manifest(
        url: String,
        token: Option<String>,
    ) -> Result<StremioManifestResult, String> {
        invoke(
            "stremio.manifest",
            token,
            move |client, cancel| async move { client.fetch_manifest(&url, &cancel).await },
        )
        .await
    }

    /// Builds a configured manifest URL embedding `values` as an RFC 3986 percent-encoded JSON
    /// path segment before `/manifest.json`.
    pub fn build_configured_url(
        manifest_url: String,
        values: BTreeMap<String, String>,
    ) -> Result<String, String> {
        url::build_configured_url(&manifest_url, &values).map_err(|e| e.to_string())
    }

    /// Redacts secret configuration path segments, query tokens, and credentials from `url`.
    pub fn redact_url(url: String) -> String {
        url::redact_url(&url)
    }

    /// Fetches a page of normalized items from a Stremio catalog endpoint.
    pub async fn fetch_catalog(
        req: StremioCatalogRequest,
        token: Option<String>,
    ) -> Result<StremioCatalogPage, String> {
        invoke("stremio.catalog", token, move |client, cancel| async move {
            client.fetch_catalog(&req, &cancel).await
        })
        .await
    }

    /// Fetches normalized media detail and episode videos from a Stremio meta endpoint, or null.
    pub async fn fetch_meta(
        req: StremioMetaRequest,
        token: Option<String>,
    ) -> Result<Option<StremioMetaDetail>, String> {
        invoke("stremio.meta", token, move |client, cancel| async move {
            client.fetch_meta(&req, &cancel).await
        })
        .await
    }

    /// Fetches and classifies playable/external/torrent/unsupported streams for a media item.
    pub async fn fetch_streams(
        req: StremioStreamRequest,
        token: Option<String>,
    ) -> Result<Vec<StremioStream>, String> {
        invoke("stremio.streams", token, move |client, cancel| async move {
            client.fetch_streams(&req, &cancel).await
        })
        .await
    }

    /// Fetches normalized external subtitles for a media item (optionally matching video hash/size/filename).
    pub async fn fetch_subtitles(
        req: StremioSubtitleRequest,
        token: Option<String>,
    ) -> Result<Vec<StremioSubtitle>, String> {
        invoke(
            "stremio.subtitles",
            token,
            move |client, cancel| async move { client.fetch_subtitles(&req, &cancel).await },
        )
        .await
    }

    /// Fetches validated addon descriptors from a Stremio `addon_catalog` directory.
    pub async fn fetch_addon_catalog(
        req: StremioAddonCatalogRequest,
        token: Option<String>,
    ) -> Result<Vec<StremioAddonDescriptor>, String> {
        invoke(
            "stremio.addon_catalog",
            token,
            move |client, cancel| async move { client.fetch_addon_catalog(&req, &cancel).await },
        )
        .await
    }

    /// Resolves a Douban/localized media title to a canonical IMDb ID (`tt...`) via Cinemeta and
    /// optional TMDB fallback, or returns null when no unambiguous high-confidence match exists.
    pub async fn resolve_imdb_id(
        req: StremioImdbResolveRequest,
        token: Option<String>,
    ) -> Result<Option<String>, String> {
        invoke(
            "stremio.resolve_imdb_id",
            token,
            move |client, cancel| async move { bridge::resolve_imdb_id(&client, &req, &cancel).await },
        )
        .await
    }

    /// Cancels an in-flight `Stremio.*` call carrying `token`, aborting pending network I/O.
    pub fn cancel(token: String) {
        cancel_by_id(&token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::script::block_on;

    #[test]
    fn string_cancel_registry_handles_running_and_early_tokens() {
        let running = register_cancel(Some("req-1".to_owned()));
        assert!(!running.token.is_cancelled());
        Stremio::cancel("req-1".to_owned());
        assert!(running.token.is_cancelled());
        block_on(running.token.cancelled());
        drop(running);

        // Early cancellation voids the request as soon as it registers.
        Stremio::cancel("req-early".to_owned());
        let early = register_cancel(Some("req-early".to_owned()));
        assert!(early.token.is_cancelled());
        drop(early);

        // Blank/absent token is non-cancellable.
        assert!(!register_cancel(None).token.is_cancelled());
        assert!(!register_cancel(Some("   ".to_owned())).token.is_cancelled());
    }

    #[test]
    fn module_exports_all_expected_functions_in_native_registry() {
        let reg = crate::registry();
        let stremio = reg
            .module_specs()
            .into_iter()
            .find(|m| m.name == "Stremio")
            .expect("Stremio module must be registered in ntv-native");

        let expected: &[(&str, bool)] = &[
            ("fetchManifest", true),
            ("buildConfiguredUrl", false),
            ("redactUrl", false),
            ("fetchCatalog", true),
            ("fetchMeta", true),
            ("fetchStreams", true),
            ("fetchSubtitles", true),
            ("fetchAddonCatalog", true),
            ("resolveImdbId", true),
            ("cancel", false),
        ];
        assert_eq!(stremio.functions.len(), expected.len());
        for &(name, is_async) in expected {
            let func = stremio
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap_or_else(|| panic!("missing Stremio.{name}"));
            assert_eq!(func.promises(), is_async, "Stremio.{name} async mismatch");
            if is_async {
                let last_param = func.params.last().expect("async method must take token");
                assert_eq!(last_param.0, "token");
                assert!(last_param.2, "Stremio.{name} token param must be optional");
            }
        }

        // Direct smoke checks for synchronous module exports.
        assert_eq!(
            Stremio::redact_url(
                "https://torrentio.strem.fun/realdebrid=SECRET/manifest.json".to_owned()
            ),
            "https://torrentio.strem.fun/[redacted]/manifest.json"
        );
        let built = Stremio::build_configured_url(
            "stremio://addon.example/manifest.json".to_owned(),
            BTreeMap::from([("key".to_owned(), "val".to_owned())]),
        )
        .unwrap();
        assert_eq!(
            built,
            "https://addon.example/%7B%22key%22%3A%22val%22%7D/manifest.json"
        );
    }
}
