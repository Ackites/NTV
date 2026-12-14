//! Stremio Protocol v3 HTTP client over NTV's existing [`Fetcher`] transport.
//!
//! Enforces per-endpoint timeouts, bounded response sizes, hop-by-hop SSRF redirect validation,
//! cooperative cancellation via [`CancelToken`], secret-redacted error reporting, and Stremio
//! `cacheMaxAge` / `staleError` / HTTP `Cache-Control` / `ETag` response caching.

use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    pin::pin,
    rc::Rc,
    sync::{Arc, Mutex, OnceLock},
    task::Poll,
    time::{Duration, Instant},
};

use futures_timer::Delay;
use url::Url;

use super::{
    mapper::{
        extract_cache_hints, parse_addon_catalog, parse_catalog_page, parse_manifest,
        parse_meta_detail, parse_streams, parse_subtitles,
    },
    types::{
        StremioAddonCatalogRequest, StremioAddonDescriptor, StremioCatalogPage,
        StremioCatalogRequest, StremioManifestResult, StremioMetaDetail, StremioMetaRequest,
        StremioStream, StremioStreamRequest, StremioSubtitle, StremioSubtitleRequest,
    },
    url::{
        DEFAULT_ALLOW_LOOPBACK, UrlError, build_resource_url, derive_configure_url,
        is_loopback_url, normalize_manifest_url, redact_url, sanitize_error_text,
        validate_fetch_url,
    },
};
use crate::{
    i18n::tr,
    infrastructure::{
        http::{HttpError, Reply, Request},
        script::{Fetcher, cancel::CancelToken},
    },
};

/// Maximum response payload for `manifest.json` (512 KiB).
pub const MAX_MANIFEST_BYTES: usize = 512 * 1024;
/// Maximum response payload for catalog, meta, stream, subtitle, and addon_catalog endpoints (4 MiB).
pub const MAX_RESOURCE_BYTES: usize = 4 * 1024 * 1024;

/// Per-endpoint timeouts matching the Stremio protocol blueprint.
pub const TIMEOUT_MANIFEST: Duration = Duration::from_secs(10);
pub const TIMEOUT_CATALOG_META: Duration = Duration::from_secs(12);
pub const TIMEOUT_STREAMS_SUBTITLES: Duration = Duration::from_secs(15);

/// Maximum HTTP redirects followed per request.
const MAX_REDIRECTS: usize = 5;
/// Upper bound on any cached response TTL (24 hours).
const MAX_CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// Upper bound on stale-if-error window (7 days).
const MAX_STALE_ERROR: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Total byte budget across all cached Stremio HTTP responses (16 MiB).
const CACHE_BUDGET_BYTES: usize = 16 * 1024 * 1024;
/// Credential headers stripped when a redirect crosses origins.
const CREDENTIAL_HEADERS: &[&str] = &["authorization", "cookie", "proxy-authorization"];

/// Why a Stremio HTTP or protocol operation failed (guaranteed free of raw URL secrets).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientError {
    Url(UrlError),
    Cancelled,
    Timeout(String),
    Network { url: String, reason: String },
    HttpStatus { url: String, status: u16 },
    TooLarge { url: String, max_kb: usize },
    BadRedirect(String),
    TooManyRedirects(String),
    InvalidJson { url: String, reason: String },
    InvalidManifest(String),
}

impl From<UrlError> for ClientError {
    fn from(err: UrlError) -> Self {
        Self::Url(err)
    }
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Url(err) => err.fmt(f),
            Self::Cancelled => f.write_str(&tr!("stremio.cancelled")),
            Self::Timeout(url) => f.write_str(&tr!("stremio.timeout", url = url)),
            Self::Network { url, reason } => {
                f.write_str(&tr!("stremio.network", url = url, reason = reason))
            }
            Self::HttpStatus { url, status } => {
                f.write_str(&tr!("stremio.http_status", url = url, status = status))
            }
            Self::TooLarge { url, max_kb } => {
                f.write_str(&tr!("stremio.too_large", url = url, max = max_kb))
            }
            Self::BadRedirect(url) => f.write_str(&tr!("stremio.bad_redirect", url = url)),
            Self::TooManyRedirects(url) => {
                f.write_str(&tr!("stremio.too_many_redirects", url = url))
            }
            Self::InvalidJson { url, reason } => {
                f.write_str(&tr!("stremio.invalid_json", url = url, reason = reason))
            }
            Self::InvalidManifest(msg) => f.write_str(msg),
        }
    }
}

#[derive(Clone)]
struct CachedEntry {
    body: Arc<[u8]>,
    fresh_until: Instant,
    stale_error_until: Instant,
    max_age: Duration,
    stale_error: Duration,
    etag: Option<String>,
    last_modified: Option<String>,
    used: u64,
}

struct CacheState {
    entries: HashMap<String, CachedEntry>,
    bytes: usize,
    tick: u64,
    budget: usize,
}

impl CacheState {
    fn new(budget: usize) -> Self {
        Self {
            entries: HashMap::new(),
            bytes: 0,
            tick: 0,
            budget,
        }
    }

    fn get(&mut self, key: &str, now: Instant) -> Option<CachedEntry> {
        let keep = self.entries.get(key).is_some_and(|e| {
            now < e.fresh_until
                || now < e.stale_error_until
                || e.etag.is_some()
                || e.last_modified.is_some()
        });
        if !keep {
            self.remove(key);
            return None;
        }
        self.tick += 1;
        let entry = self.entries.get_mut(key)?;
        entry.used = self.tick;
        Some(entry.clone())
    }

    fn put(&mut self, key: String, mut entry: CachedEntry, now: Instant) {
        let size = entry.body.len();
        if size > MAX_RESOURCE_BYTES || size > self.budget {
            return;
        }
        self.remove(&key);
        if self.bytes + size > self.budget {
            let target = (self.budget - self.budget / 10).saturating_sub(size);
            self.evict_to(target, now);
        }
        self.tick += 1;
        entry.used = self.tick;
        self.bytes += size;
        self.entries.insert(key, entry);
    }

    fn remove(&mut self, key: &str) {
        if let Some(old) = self.entries.remove(key) {
            self.bytes -= old.body.len();
        }
    }

    fn evict_to(&mut self, target: usize, now: Instant) {
        self.entries.retain(|_, e| {
            let live = now < e.fresh_until || now < e.stale_error_until;
            if !live {
                self.bytes -= e.body.len();
            }
            live
        });
        if self.bytes <= target {
            return;
        }
        let mut by_age: Vec<(String, u64)> = self
            .entries
            .iter()
            .map(|(k, e)| (k.clone(), e.used))
            .collect();
        by_age.sort_unstable_by_key(|&(_, used)| used);
        for (key, _) in by_age {
            if self.bytes <= target {
                break;
            }
            self.remove(&key);
        }
    }
}

/// Thread-safe byte-budgeted LRU + TTL cache honoring Stremio `cacheMaxAge`, `staleError`,
/// `Cache-Control`, and `ETag` / `Last-Modified` revalidation.
#[derive(Clone)]
pub struct StremioHttpCache(Arc<Mutex<CacheState>>);

impl StremioHttpCache {
    /// Returns the process-wide shared Stremio HTTP cache.
    pub fn global() -> &'static Self {
        static CACHE: OnceLock<StremioHttpCache> = OnceLock::new();
        CACHE.get_or_init(Self::new)
    }

    /// Creates a fresh isolated cache instance (primarily for unit tests).
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(CacheState::new(CACHE_BUDGET_BYTES))))
    }

    fn get(&self, key: &str, now: Instant) -> Option<CachedEntry> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key, now)
    }

    fn put(&self, key: String, entry: CachedEntry, now: Instant) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .put(key, entry, now);
    }
}

impl Default for StremioHttpCache {
    fn default() -> Self {
        Self::new()
    }
}

/// Stremio Protocol v3 HTTP client backed by an NTV [`Fetcher`].
#[derive(Clone)]
pub struct StremioClient {
    fetcher: Rc<dyn Fetcher>,
    cache: StremioHttpCache,
    allow_loopback: bool,
}

impl StremioClient {
    /// Production client using the shared Stremio cache with platform SSRF rules (loopback allowed
    /// on desktop for local addons, blocked on Android).
    pub fn new(fetcher: Rc<dyn Fetcher>) -> Self {
        Self {
            fetcher,
            cache: StremioHttpCache::global().clone(),
            allow_loopback: DEFAULT_ALLOW_LOOPBACK,
        }
    }

    /// Creates a client with an isolated cache and configurable loopback allowance for tests.
    #[cfg(test)]
    pub fn for_test(fetcher: Rc<dyn Fetcher>, allow_loopback: bool) -> Self {
        Self {
            fetcher,
            cache: StremioHttpCache::new(),
            allow_loopback,
        }
    }

    /// Fetches, validates, and normalizes an addon `manifest.json`.
    pub async fn fetch_manifest(
        &self,
        raw_url: &str,
        cancel: &CancelToken,
    ) -> Result<StremioManifestResult, ClientError> {
        let normalized = normalize_manifest_url(raw_url, self.allow_loopback)?;
        let body = self
            .fetch_json_bytes(
                &normalized.transport_url,
                Vec::new(),
                MAX_MANIFEST_BYTES,
                TIMEOUT_MANIFEST,
                true,
                cancel,
            )
            .await?;
        let manifest =
            parse_manifest(&body).map_err(|e| ClientError::InvalidManifest(e.to_string()))?;
        let configure_url = manifest
            .is_configurable()
            .then(|| derive_configure_url(&normalized.transport_url))
            .flatten();

        Ok(StremioManifestResult {
            transport_url: normalized.transport_url,
            canonical_url: normalized.canonical_url,
            redacted_url: normalized.redacted_url,
            configure_url,
            manifest,
        })
    }

    /// Fetches and normalizes a Stremio catalog page (`catalog/{type}/{id}[/{extra}].json`).
    pub async fn fetch_catalog(
        &self,
        req: &StremioCatalogRequest,
        cancel: &CancelToken,
    ) -> Result<StremioCatalogPage, ClientError> {
        let url = build_resource_url(
            &req.transport_url,
            "catalog",
            &req.media_type,
            &req.id,
            req.extra.as_ref().map(|e| e.as_map()),
            self.allow_loopback,
        )?;
        let body = self
            .fetch_json_bytes(
                &url,
                Vec::new(),
                MAX_RESOURCE_BYTES,
                TIMEOUT_CATALOG_META,
                true,
                cancel,
            )
            .await?;
        parse_catalog_page(&body).map_err(|e| ClientError::InvalidJson {
            url: redact_url(&url),
            reason: sanitize_error_text(&e.to_string(), &[&url, &req.transport_url]),
        })
    }

    /// Fetches and normalizes a Stremio meta detail (`meta/{type}/{id}.json`), returning `Ok(None)`
    /// when the addon reports HTTP 404 or `{ "meta": null }`.
    pub async fn fetch_meta(
        &self,
        req: &StremioMetaRequest,
        cancel: &CancelToken,
    ) -> Result<Option<StremioMetaDetail>, ClientError> {
        let url = build_resource_url(
            &req.transport_url,
            "meta",
            &req.media_type,
            &req.id,
            None,
            self.allow_loopback,
        )?;
        let body = match self
            .fetch_json_bytes(
                &url,
                Vec::new(),
                MAX_RESOURCE_BYTES,
                TIMEOUT_CATALOG_META,
                true,
                cancel,
            )
            .await
        {
            Ok(body) => body,
            Err(ClientError::HttpStatus { status: 404, .. }) => return Ok(None),
            Err(err) => return Err(err),
        };
        parse_meta_detail(&body).map_err(|e| ClientError::InvalidJson {
            url: redact_url(&url),
            reason: sanitize_error_text(&e.to_string(), &[&url, &req.transport_url]),
        })
    }

    /// Fetches and classifies streams (`stream/{type}/{id}.json`).
    pub async fn fetch_streams(
        &self,
        req: &StremioStreamRequest,
        cancel: &CancelToken,
    ) -> Result<Vec<StremioStream>, ClientError> {
        let url = build_resource_url(
            &req.transport_url,
            "stream",
            &req.media_type,
            &req.id,
            None,
            self.allow_loopback,
        )?;
        let body = self
            .fetch_json_bytes(
                &url,
                Vec::new(),
                MAX_RESOURCE_BYTES,
                TIMEOUT_STREAMS_SUBTITLES,
                true,
                cancel,
            )
            .await?;
        parse_streams(&body).map_err(|e| ClientError::InvalidJson {
            url: redact_url(&url),
            reason: sanitize_error_text(&e.to_string(), &[&url, &req.transport_url]),
        })
    }

    /// Fetches and normalizes subtitles (`subtitles/{type}/{id}[/{extra}].json`).
    pub async fn fetch_subtitles(
        &self,
        req: &StremioSubtitleRequest,
        cancel: &CancelToken,
    ) -> Result<Vec<StremioSubtitle>, ClientError> {
        let mut extra = BTreeMap::new();
        if let Some(hash) = req
            .video_hash
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            extra.insert("videoHash".to_owned(), hash.to_owned());
        }
        if let Some(size) = req.video_size.filter(|&s| s > 0) {
            extra.insert("videoSize".to_owned(), size.to_string());
        }
        if let Some(name) = req
            .filename
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            extra.insert("filename".to_owned(), name.to_owned());
        }
        let extra_ref = (!extra.is_empty()).then_some(&extra);
        let url = build_resource_url(
            &req.transport_url,
            "subtitles",
            &req.media_type,
            &req.id,
            extra_ref,
            self.allow_loopback,
        )?;
        let body = self
            .fetch_json_bytes(
                &url,
                Vec::new(),
                MAX_RESOURCE_BYTES,
                TIMEOUT_STREAMS_SUBTITLES,
                true,
                cancel,
            )
            .await?;
        parse_subtitles(&body).map_err(|e| ClientError::InvalidJson {
            url: redact_url(&url),
            reason: sanitize_error_text(&e.to_string(), &[&url, &req.transport_url]),
        })
    }

    /// Fetches and validates an `addon_catalog` directory (`addon_catalog/{type}/{id}.json`).
    pub async fn fetch_addon_catalog(
        &self,
        req: &StremioAddonCatalogRequest,
        cancel: &CancelToken,
    ) -> Result<Vec<StremioAddonDescriptor>, ClientError> {
        let url = build_resource_url(
            &req.transport_url,
            "addon_catalog",
            &req.media_type,
            &req.id,
            None,
            self.allow_loopback,
        )?;
        let body = self
            .fetch_json_bytes(
                &url,
                Vec::new(),
                MAX_RESOURCE_BYTES,
                TIMEOUT_CATALOG_META,
                true,
                cancel,
            )
            .await?;
        parse_addon_catalog(&body, self.allow_loopback).map_err(|e| ClientError::InvalidJson {
            url: redact_url(&url),
            reason: sanitize_error_text(&e.to_string(), &[&url, &req.transport_url]),
        })
    }

    /// Executes a validated GET request with optional caching, bounded payload size, redirect
    /// SSRF guards, per-request timeout, and cooperative cancellation.
    pub async fn fetch_json_bytes(
        &self,
        url: &str,
        extra_headers: Vec<(String, String)>,
        max_bytes: usize,
        timeout: Duration,
        use_cache: bool,
        cancel: &CancelToken,
    ) -> Result<Arc<[u8]>, ClientError> {
        if cancel.is_cancelled() {
            return Err(ClientError::Cancelled);
        }
        let validated = validate_fetch_url(url, self.allow_loopback)?;
        let target_url = validated.to_string();
        let redacted = redact_url(&target_url);

        let now = Instant::now();
        let can_cache = use_cache && extra_headers.is_empty();
        let cached = if can_cache {
            self.cache.get(&target_url, now)
        } else {
            None
        };
        if let Some(entry) = &cached
            && now < entry.fresh_until
        {
            log::debug!("ntv.stremio: cache hit {redacted}");
            return Ok(entry.body.clone());
        }

        let mut headers = extra_headers;
        if !headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("accept"))
        {
            headers.push(("Accept".to_owned(), "application/json".to_owned()));
        }
        if let Some(entry) = &cached {
            if let Some(etag) = &entry.etag {
                headers.push(("If-None-Match".to_owned(), etag.clone()));
            }
            if let Some(last_mod) = &entry.last_modified {
                headers.push(("If-Modified-Since".to_owned(), last_mod.clone()));
            }
        }

        let outcome = self
            .exchange_with_redirects(&target_url, headers, max_bytes, timeout, cancel)
            .await;

        let reply = match outcome {
            Ok(reply) => reply,
            Err(err) => {
                // On transient errors (timeout/network/5xx), honor Stremio `staleError` window.
                let transient = matches!(
                    err,
                    ClientError::Timeout(_)
                        | ClientError::Network { .. }
                        | ClientError::HttpStatus {
                            status: 500..=599,
                            ..
                        }
                );
                if transient
                    && let Some(entry) = cached
                    && Instant::now() < entry.stale_error_until
                {
                    log::debug!("ntv.stremio: serving stale-on-error {redacted}");
                    return Ok(entry.body);
                }
                return Err(err);
            }
        };

        let fetched_at = Instant::now();
        if reply.status == 304
            && let Some(mut entry) = cached
        {
            let cc = parse_cache_control(reply.header("cache-control"));
            if !cc.no_store {
                let max_age = cc
                    .max_age
                    .map(Duration::from_secs)
                    .unwrap_or(entry.max_age)
                    .min(MAX_CACHE_TTL);
                let stale_error = cc
                    .stale_if_error
                    .map(Duration::from_secs)
                    .unwrap_or(entry.stale_error)
                    .min(MAX_STALE_ERROR);
                entry.max_age = max_age;
                entry.stale_error = stale_error;
                entry.fresh_until = fetched_at + max_age;
                entry.stale_error_until = fetched_at + max_age + stale_error;
                if let Some(etag) = reply.header("etag") {
                    entry.etag = Some(etag.to_owned());
                }
                if let Some(lm) = reply.header("last-modified") {
                    entry.last_modified = Some(lm.to_owned());
                }
                let body = entry.body.clone();
                self.cache.put(target_url, entry, fetched_at);
                return Ok(body);
            }
            return Ok(entry.body);
        }

        if !(200..300).contains(&reply.status) {
            if (500..=599).contains(&reply.status)
                && let Some(entry) = cached
                && fetched_at < entry.stale_error_until
            {
                log::debug!("ntv.stremio: serving stale-on-5xx {redacted}");
                return Ok(entry.body);
            }
            return Err(ClientError::HttpStatus {
                url: redacted,
                status: reply.status,
            });
        }

        if reply.body.len() > max_bytes {
            return Err(ClientError::TooLarge {
                url: redacted,
                max_kb: max_bytes / 1024,
            });
        }

        let cc = parse_cache_control(reply.header("cache-control"));
        let etag = reply.header("etag").map(str::to_owned);
        let last_modified = reply.header("last-modified").map(str::to_owned);
        let body: Arc<[u8]> = Arc::from(reply.body);
        if can_cache && !cc.no_store {
            let hints = extract_cache_hints(&body);
            let max_age_secs = hints.cache_max_age.or(cc.max_age).unwrap_or(0);
            let stale_error_secs = hints.stale_error.or(cc.stale_if_error).unwrap_or(0);
            let max_age = if cc.no_cache && hints.cache_max_age.is_none() {
                Duration::ZERO
            } else {
                Duration::from_secs(max_age_secs).min(MAX_CACHE_TTL)
            };
            let stale_error = Duration::from_secs(stale_error_secs).min(MAX_STALE_ERROR);
            if !max_age.is_zero()
                || !stale_error.is_zero()
                || etag.is_some()
                || last_modified.is_some()
            {
                let entry = CachedEntry {
                    body: body.clone(),
                    fresh_until: fetched_at + max_age,
                    stale_error_until: fetched_at + max_age + stale_error,
                    max_age,
                    stale_error,
                    etag,
                    last_modified,
                    used: 0,
                };
                self.cache.put(target_url, entry, fetched_at);
            }
        }

        Ok(body)
    }

    async fn exchange_with_redirects(
        &self,
        initial_url: &str,
        headers: Vec<(String, String)>,
        max_bytes: usize,
        timeout: Duration,
        cancel: &CancelToken,
    ) -> Result<Reply, ClientError> {
        let mut request = Request::get(initial_url, headers);
        let deadline = Instant::now() + timeout;

        for _ in 0..=MAX_REDIRECTS {
            if cancel.is_cancelled() {
                return Err(ClientError::Cancelled);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(ClientError::Timeout(redact_url(&request.url)));
            }

            let reply = race_fetch(self.fetcher.send(request.clone()), cancel, remaining)
                .await
                .map_err(|stop| match stop {
                    RaceStop::Cancelled => ClientError::Cancelled,
                    RaceStop::Timeout => ClientError::Timeout(redact_url(&request.url)),
                    RaceStop::Http(HttpError::Timeout) => {
                        ClientError::Timeout(redact_url(&request.url))
                    }
                    RaceStop::Http(HttpError::Network(msg)) => ClientError::Network {
                        url: redact_url(&request.url),
                        reason: sanitize_error_text(&msg, &[initial_url, &request.url]),
                    },
                })?;

            // Early reject oversized responses advertising Content-Length above budget.
            if let Some(len) = reply
                .header("content-length")
                .and_then(|v| v.trim().parse::<usize>().ok())
                && len > max_bytes
            {
                return Err(ClientError::TooLarge {
                    url: redact_url(&request.url),
                    max_kb: max_bytes / 1024,
                });
            }

            let Some(location) = reply
                .header("location")
                .filter(|_| matches!(reply.status, 301 | 302 | 303 | 307 | 308))
            else {
                return Ok(reply);
            };

            let current = Url::parse(&request.url)
                .map_err(|_| ClientError::BadRedirect(redact_url(&request.url)))?;
            let joined = current
                .join(location)
                .map_err(|_| ClientError::BadRedirect(redact_url(&request.url)))?;
            // Only permit redirecting to loopback when the current hop is already loopback, so
            // remote internet addons cannot pivot onto localhost services on desktop builds.
            let hop_allow_loopback = self.allow_loopback && is_loopback_url(&current);
            let validated_next = validate_fetch_url(joined.as_str(), hop_allow_loopback).map_err(
                |err| match err {
                    UrlError::BlockedHost(_) | UrlError::Scheme | UrlError::Userinfo => {
                        ClientError::Url(err)
                    }
                    _ => ClientError::BadRedirect(redact_url(&request.url)),
                },
            )?;

            if current.origin() != validated_next.origin() {
                request.headers.retain(|(name, _)| {
                    !CREDENTIAL_HEADERS
                        .iter()
                        .any(|c| name.eq_ignore_ascii_case(c))
                });
            }
            request.url = validated_next.into();
        }

        Err(ClientError::TooManyRedirects(redact_url(initial_url)))
    }
}

enum RaceStop {
    Cancelled,
    Timeout,
    Http(HttpError),
}

async fn race_fetch(
    fut: impl std::future::Future<Output = Result<Reply, HttpError>>,
    cancel: &CancelToken,
    timeout: Duration,
) -> Result<Reply, RaceStop> {
    let mut fut = pin!(fut);
    let mut cancelled = pin!(cancel.cancelled());
    let mut timer = pin!(Delay::new(timeout));
    std::future::poll_fn(|cx| {
        if let Poll::Ready(res) = fut.as_mut().poll(cx) {
            return Poll::Ready(res.map_err(RaceStop::Http));
        }
        if cancelled.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(RaceStop::Cancelled));
        }
        if timer.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(RaceStop::Timeout));
        }
        Poll::Pending
    })
    .await
}

#[derive(Debug, Default, PartialEq, Eq)]
struct CacheControl {
    no_store: bool,
    no_cache: bool,
    max_age: Option<u64>,
    stale_if_error: Option<u64>,
}

fn parse_cache_control(header: Option<&str>) -> CacheControl {
    let mut cc = CacheControl::default();
    let Some(raw) = header else {
        return cc;
    };
    for directive in raw.split(',') {
        let part = directive.trim();
        if part.eq_ignore_ascii_case("no-store") {
            cc.no_store = true;
        } else if part.eq_ignore_ascii_case("no-cache") {
            cc.no_cache = true;
        } else if let Some((k, v)) = part.split_once('=') {
            let key = k.trim();
            let val = v.trim().trim_matches('"');
            if key.eq_ignore_ascii_case("max-age") || key.eq_ignore_ascii_case("s-maxage") {
                if let Ok(secs) = val.parse::<u64>() {
                    cc.max_age = Some(secs);
                }
            } else if key.eq_ignore_ascii_case("stale-if-error")
                && let Ok(secs) = val.parse::<u64>()
            {
                cc.stale_if_error = Some(secs);
            }
        }
    }
    cc
}

#[cfg(test)]
mod tests {
    use std::{
        cell::RefCell,
        io::{Read, Write},
        net::TcpListener,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use serde_json::json;

    use super::*;
    use crate::{
        infrastructure::{
            cli_net::CliFetcher,
            script::{FetchFuture, block_on},
        },
        stremio::types::StremioStreamKind,
    };

    struct MockFetcher {
        handler: Box<dyn Fn(Request) -> FetchFuture>,
    }

    impl MockFetcher {
        fn new(f: impl Fn(Request) -> FetchFuture + 'static) -> Rc<Self> {
            Rc::new(Self {
                handler: Box::new(f),
            })
        }
    }

    impl Fetcher for MockFetcher {
        fn send(&self, request: Request) -> FetchFuture {
            (self.handler)(request)
        }
    }

    fn json_reply(status: u16, headers: Vec<(&str, &str)>, body: serde_json::Value) -> Reply {
        Reply {
            status,
            headers: headers
                .into_iter()
                .map(|(k, v)| (k.to_ascii_lowercase(), v.to_owned()))
                .collect(),
            body: serde_json::to_vec(&body).unwrap(),
        }
    }

    #[test]
    fn caches_responses_honoring_cache_max_age_and_etag_revalidation() {
        let calls = Rc::new(RefCell::new(0usize));
        let calls_ref = calls.clone();
        let fetcher = MockFetcher::new(move |req| {
            let n = {
                let mut c = calls_ref.borrow_mut();
                *c += 1;
                *c
            };
            let reply = if req.url.contains("/catalog/") {
                json_reply(
                    200,
                    vec![("etag", "\"v1\"")],
                    json!({
                        "cacheMaxAge": 60,
                        "metas": [{ "id": "tt0133093", "type": "movie", "name": format!("Matrix #{n}") }]
                    }),
                )
            } else {
                json_reply(200, vec![], json!({ "streams": [] }))
            };
            Box::pin(async move { Ok(reply) })
        });

        let client = StremioClient::for_test(fetcher, false);
        let req = StremioCatalogRequest {
            transport_url: "https://addon.example/manifest.json".to_owned(),
            media_type: "movie".to_owned(),
            id: "top".to_owned(),
            extra: None,
        };
        let cancel = CancelToken::default();

        let first = block_on(client.fetch_catalog(&req, &cancel)).unwrap();
        let second = block_on(client.fetch_catalog(&req, &cancel)).unwrap();
        assert_eq!(*calls.borrow(), 1);
        assert_eq!(first.items[0].name, "Matrix #1");
        assert_eq!(second.items[0].name, "Matrix #1");
        assert_eq!(first.cache_max_age, Some(60));
    }

    #[test]
    fn revalidates_with_etag_304_and_serves_stale_on_error() {
        let calls = Rc::new(RefCell::new(0usize));
        let calls_ref = calls.clone();
        let fetcher = MockFetcher::new(move |req| {
            let n = {
                let mut c = calls_ref.borrow_mut();
                *c += 1;
                *c
            };
            let res = match n {
                1 => Ok(json_reply(
                    200,
                    vec![("etag", "\"abc\""), ("cache-control", "no-cache")],
                    json!({
                        "staleError": 300,
                        "streams": [{ "name": "Cached", "url": "https://cdn.example/1.mp4" }]
                    }),
                )),
                2 => {
                    assert_eq!(
                        req.headers
                            .iter()
                            .find(|(k, _)| k.eq_ignore_ascii_case("if-none-match"))
                            .map(|(_, v)| v.as_str()),
                        Some("\"abc\"")
                    );
                    Ok(Reply {
                        status: 304,
                        headers: vec![("cache-control".to_owned(), "no-cache".to_owned())],
                        body: Vec::new(),
                    })
                }
                _ => Err(HttpError::Network("upstream down".to_owned())),
            };
            Box::pin(async move { res })
        });

        let client = StremioClient::for_test(fetcher, false);
        let req = StremioStreamRequest {
            transport_url: "https://addon.example/manifest.json".to_owned(),
            media_type: "movie".to_owned(),
            id: "tt0133093".to_owned(),
        };
        let cancel = CancelToken::default();

        let r1 = block_on(client.fetch_streams(&req, &cancel)).unwrap();
        let r2 = block_on(client.fetch_streams(&req, &cancel)).unwrap();
        let r3 = block_on(client.fetch_streams(&req, &cancel)).unwrap();
        assert_eq!(*calls.borrow(), 3);
        assert_eq!(r1[0].name.as_deref(), Some("Cached"));
        assert_eq!(r2[0].name.as_deref(), Some("Cached"));
        assert_eq!(r3[0].name.as_deref(), Some("Cached"));
    }

    #[test]
    fn rejects_oversized_manifest_and_resource_bodies() {
        let big_manifest = vec![b' '; MAX_MANIFEST_BYTES + 1];
        let fetcher = MockFetcher::new(move |_| {
            let body = big_manifest.clone();
            Box::pin(async move {
                Ok(Reply {
                    status: 200,
                    headers: Vec::new(),
                    body,
                })
            })
        });
        let client = StremioClient::for_test(fetcher, false);
        let err = block_on(client.fetch_manifest(
            "https://addon.example/realdebrid=TOPSECRET/manifest.json",
            &CancelToken::default(),
        ))
        .unwrap_err();
        assert!(matches!(err, ClientError::TooLarge { max_kb: 512, .. }));
        assert!(!err.to_string().contains("TOPSECRET"), "{err}");

        // Content-Length pre-check rejects before body processing.
        let header_oversized = MockFetcher::new(move |_| {
            Box::pin(async move {
                Ok(Reply {
                    status: 200,
                    headers: vec![(
                        "content-length".to_owned(),
                        (MAX_RESOURCE_BYTES + 100).to_string(),
                    )],
                    body: Vec::new(),
                })
            })
        });
        let client2 = StremioClient::for_test(header_oversized, false);
        let err2 = block_on(client2.fetch_streams(
            &StremioStreamRequest {
                transport_url: "https://addon.example/manifest.json".to_owned(),
                media_type: "movie".to_owned(),
                id: "tt0133093".to_owned(),
            },
            &CancelToken::default(),
        ))
        .unwrap_err();
        assert!(matches!(err2, ClientError::TooLarge { max_kb: 4096, .. }));
    }

    #[test]
    fn blocks_ssrf_redirects_and_redacts_network_errors() {
        let redirect_fetcher = MockFetcher::new(move |_| {
            Box::pin(async move {
                Ok(Reply {
                    status: 302,
                    headers: vec![(
                        "location".to_owned(),
                        "http://169.254.169.254/latest/meta-data/".to_owned(),
                    )],
                    body: Vec::new(),
                })
            })
        });
        let client = StremioClient::for_test(redirect_fetcher, false);
        let err = block_on(client.fetch_manifest(
            "https://evil.example/manifest.json",
            &CancelToken::default(),
        ))
        .unwrap_err();
        assert!(matches!(err, ClientError::Url(UrlError::BlockedHost(_))));

        // Network errors embedding raw secret URLs are scrubbed cleanly.
        let secret_url = "https://torrentio.strem.fun/realdebrid=MY_SECRET_TOKEN/manifest.json";
        let leak_fetcher = MockFetcher::new(move |req| {
            let msg = format!("tls handshake failed for {}", req.url);
            Box::pin(async move { Err(HttpError::Network(msg)) })
        });
        let client2 = StremioClient::for_test(leak_fetcher, false);
        let err2 =
            block_on(client2.fetch_manifest(secret_url, &CancelToken::default())).unwrap_err();
        let text = err2.to_string();
        assert!(!text.contains("MY_SECRET_TOKEN"), "leaked secret: {text}");
        assert!(text.contains("[redacted]"), "{text}");
    }

    #[test]
    fn honors_cooperative_cancellation() {
        let hanging = MockFetcher::new(|_| Box::pin(std::future::pending()));
        let client = StremioClient::for_test(hanging, false);
        let cancel = CancelToken::default();
        let trigger = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(25));
            trigger.cancel();
        });
        let err = block_on(client.fetch_manifest("https://addon.example/manifest.json", &cancel))
            .unwrap_err();
        assert_eq!(err, ClientError::Cancelled);
    }

    #[test]
    fn enforces_timeout_no_store_meta_404_and_redirect_security() {
        // Timeout fires cleanly and redacts secret config segments.
        let hanging = MockFetcher::new(|_| Box::pin(std::future::pending()));
        let client = StremioClient::for_test(hanging, false);
        let secret_url = "https://addon.example/rd=TIMEOUT_SECRET/manifest.json";
        let err = block_on(client.fetch_json_bytes(
            secret_url,
            Vec::new(),
            MAX_MANIFEST_BYTES,
            Duration::from_millis(30),
            false,
            &CancelToken::default(),
        ))
        .unwrap_err();
        assert!(matches!(err, ClientError::Timeout(_)));
        assert!(!err.to_string().contains("TIMEOUT_SECRET"), "{err}");

        // Cache-Control: no-store bypasses caching even when JSON contains cacheMaxAge.
        let calls = Rc::new(RefCell::new(0usize));
        let calls_ref = calls.clone();
        let no_store = MockFetcher::new(move |_| {
            *calls_ref.borrow_mut() += 1;
            Box::pin(async {
                Ok(json_reply(
                    200,
                    vec![("cache-control", "no-store")],
                    json!({ "cacheMaxAge": 3600, "streams": [] }),
                ))
            })
        });
        let client_ns = StremioClient::for_test(no_store, false);
        let req = StremioStreamRequest {
            transport_url: "https://addon.example/manifest.json".to_owned(),
            media_type: "movie".to_owned(),
            id: "tt0133093".to_owned(),
        };
        block_on(client_ns.fetch_streams(&req, &CancelToken::default())).unwrap();
        block_on(client_ns.fetch_streams(&req, &CancelToken::default())).unwrap();
        assert_eq!(*calls.borrow(), 2);

        // fetch_meta maps HTTP 404 to Ok(None) while propagating HTTP 500 as Err.
        let status_fetcher = MockFetcher::new(|req| {
            let status = if req.url.contains("tt0000404") {
                404
            } else {
                500
            };
            Box::pin(async move {
                Ok(Reply {
                    status,
                    headers: Vec::new(),
                    body: Vec::new(),
                })
            })
        });
        let client_st = StremioClient::for_test(status_fetcher, false);
        assert_eq!(
            block_on(client_st.fetch_meta(
                &StremioMetaRequest {
                    transport_url: "https://addon.example/manifest.json".to_owned(),
                    media_type: "movie".to_owned(),
                    id: "tt0000404".to_owned(),
                },
                &CancelToken::default(),
            ))
            .unwrap(),
            None
        );
        assert!(matches!(
            block_on(client_st.fetch_meta(
                &StremioMetaRequest {
                    transport_url: "https://addon.example/manifest.json".to_owned(),
                    media_type: "movie".to_owned(),
                    id: "tt0000500".to_owned(),
                },
                &CancelToken::default(),
            )),
            Err(ClientError::HttpStatus { status: 500, .. })
        ));

        // Cross-origin redirect strips Authorization/Cookie headers; excessive redirects error out.
        let cross_origin = MockFetcher::new(|req| {
            if req.url.starts_with("https://a.example/") {
                Box::pin(async {
                    Ok(Reply {
                        status: 302,
                        headers: vec![(
                            "location".to_owned(),
                            "https://b.example/final.json".to_owned(),
                        )],
                        body: Vec::new(),
                    })
                })
            } else {
                assert!(
                    !req.headers
                        .iter()
                        .any(|(k, _)| k.eq_ignore_ascii_case("authorization")
                            || k.eq_ignore_ascii_case("cookie"))
                );
                Box::pin(async { Ok(json_reply(200, vec![], json!({ "ok": true }))) })
            }
        });
        let client_redir = StremioClient::for_test(cross_origin, false);
        let body = block_on(client_redir.fetch_json_bytes(
            "https://a.example/start.json",
            vec![
                ("Authorization".to_owned(), "Bearer secret".to_owned()),
                ("Cookie".to_owned(), "sid=1".to_owned()),
            ],
            MAX_RESOURCE_BYTES,
            TIMEOUT_CATALOG_META,
            false,
            &CancelToken::default(),
        ))
        .unwrap();
        assert_eq!(body.as_ref(), br#"{"ok":true}"#);

        let loop_fetcher = MockFetcher::new(|req| {
            let next = req.url.clone();
            Box::pin(async move {
                Ok(Reply {
                    status: 302,
                    headers: vec![("location".to_owned(), next)],
                    body: Vec::new(),
                })
            })
        });
        let client_loop = StremioClient::for_test(loop_fetcher, false);
        let loop_err = block_on(client_loop.fetch_manifest(
            "https://addon.example/rd=LOOPSECRET/manifest.json",
            &CancelToken::default(),
        ))
        .unwrap_err();
        assert!(matches!(loop_err, ClientError::TooManyRedirects(_)));
        assert!(!loop_err.to_string().contains("LOOPSECRET"), "{loop_err}");
    }

    #[test]
    fn real_loopback_http_server_round_trips_all_endpoints() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let served = Arc::new(AtomicUsize::new(0));
        let served_ref = served.clone();

        let server = std::thread::spawn(move || {
            for _ in 0..6 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                served_ref.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                let body = match path {
                    "/manifest.json" => json!({
                        "id": "org.test.local",
                        "version": "1.0.0",
                        "name": "Local Test",
                        "types": ["movie", "series"],
                        "resources": ["catalog", "meta", "stream", "subtitles", "addon_catalog"],
                        "catalogs": [{ "type": "movie", "id": "top", "name": "Top" }],
                        "addonCatalogs": [{ "type": "all", "id": "community", "name": "Community" }]
                    })
                    .to_string(),
                    p if p.starts_with("/catalog/movie/top") => json!({
                        "cacheMaxAge": 120,
                        "metas": [{ "id": "tt0133093", "type": "movie", "name": "The Matrix", "releaseInfo": "1999" }]
                    })
                    .to_string(),
                    "/meta/movie/tt0133093.json" => json!({
                        "meta": { "id": "tt0133093", "type": "movie", "name": "The Matrix", "releaseInfo": "1999", "imdbRating": "8.7" }
                    })
                    .to_string(),
                    "/stream/movie/tt0133093.json" => json!({
                        "streams": [{ "name": "Direct", "url": "https://cdn.example/matrix.mp4" }]
                    })
                    .to_string(),
                    p if p.starts_with("/subtitles/movie/tt0133093/") => json!({
                        "subtitles": [{ "id": "s1", "url": "https://subs.example/en.srt", "lang": "eng" }]
                    })
                    .to_string(),
                    "/addon_catalog/all/community.json" => json!({
                        "addons": [{
                            "transportUrl": "https://v3-cinemeta.strem.io/manifest.json",
                            "transportName": "http",
                            "manifest": {
                                "id": "com.linvo.cinemeta",
                                "version": "3.0.0",
                                "name": "Cinemeta",
                                "types": ["movie"],
                                "resources": ["meta"]
                            }
                        }]
                    })
                    .to_string(),
                    _ => "{}".to_owned(),
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let fetcher = Rc::new(CliFetcher::new(HashMap::new(), false, None));
        let client = StremioClient::for_test(fetcher, true);
        let base = format!("http://{addr}/manifest.json");
        let cancel = CancelToken::default();

        let manifest = block_on(client.fetch_manifest(&base, &cancel)).unwrap();
        assert_eq!(manifest.manifest.id, "org.test.local");

        let catalog = block_on(client.fetch_catalog(
            &StremioCatalogRequest {
                transport_url: base.clone(),
                media_type: "movie".to_owned(),
                id: "top".to_owned(),
                extra: None,
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(catalog.items.len(), 1);
        assert_eq!(catalog.items[0].id, "tt0133093");

        let meta = block_on(client.fetch_meta(
            &StremioMetaRequest {
                transport_url: base.clone(),
                media_type: "movie".to_owned(),
                id: "tt0133093".to_owned(),
            },
            &cancel,
        ))
        .unwrap()
        .unwrap();
        assert_eq!(meta.detail.media.title, "The Matrix");

        let streams = block_on(client.fetch_streams(
            &StremioStreamRequest {
                transport_url: base.clone(),
                media_type: "movie".to_owned(),
                id: "tt0133093".to_owned(),
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(streams[0].kind, StremioStreamKind::Url);

        let subs = block_on(client.fetch_subtitles(
            &StremioSubtitleRequest {
                transport_url: base.clone(),
                media_type: "movie".to_owned(),
                id: "tt0133093".to_owned(),
                video_hash: Some("8e245d9679d31e12".to_owned()),
                video_size: Some(1024),
                filename: Some("The.Matrix.1999.mkv".to_owned()),
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(subs.len(), 1);
        assert_eq!(
            subs[0].format,
            crate::stremio::types::StremioSubtitleFormat::Srt
        );

        let addons = block_on(client.fetch_addon_catalog(
            &StremioAddonCatalogRequest {
                transport_url: base,
                media_type: "all".to_owned(),
                id: "community".to_owned(),
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(addons.len(), 1);
        assert_eq!(addons[0].manifest.id, "com.linvo.cinemeta");

        server.join().unwrap();
        assert_eq!(served.load(Ordering::SeqCst), 6);
    }

    #[test]
    fn desktop_client_allows_loopback_addons_but_blocks_remote_to_loopback_redirect_pivot() {
        let cancel = CancelToken::default();

        // 1. Direct loopback manifest fetch succeeds on desktop (blocked on Android).
        let local_fetcher = MockFetcher::new(|req| {
            let url = req.url;
            Box::pin(async move {
                if url == "http://127.0.0.1:7000/manifest.json" {
                    Ok(Reply::text(
                        r#"{"id":"local.addon","version":"1.0.0","name":"Local","resources":["catalog"],"types":["movie"],"catalogs":[]}"#,
                    ))
                } else {
                    Err(HttpError::Network("unexpected url".to_owned()))
                }
            })
        });
        let prod_client = StremioClient::new(local_fetcher);
        let local_res = block_on(prod_client.fetch_manifest("http://127.0.0.1:7000/", &cancel));
        #[cfg(not(target_os = "android"))]
        assert_eq!(local_res.unwrap().manifest.id, "local.addon");
        #[cfg(target_os = "android")]
        assert!(matches!(
            local_res,
            Err(ClientError::Url(UrlError::BlockedHost(_)))
        ));

        // 2. Even with allow_loopback=true, a remote addon redirecting onto loopback is blocked.
        let pivot_fetcher = MockFetcher::new(|_| {
            Box::pin(async {
                Ok(Reply {
                    status: 302,
                    headers: vec![(
                        "location".to_owned(),
                        "http://127.0.0.1:11470/manifest.json".to_owned(),
                    )],
                    body: Vec::new(),
                })
            })
        });
        let pivot_client = StremioClient::for_test(pivot_fetcher, true);
        let pivot_err =
            block_on(pivot_client.fetch_manifest("https://evil.example/manifest.json", &cancel))
                .unwrap_err();
        assert!(
            matches!(pivot_err, ClientError::Url(UrlError::BlockedHost(_))),
            "remote->loopback redirect must be blocked: {pivot_err:?}"
        );

        // 3. Loopback->loopback redirect succeeds when allow_loopback=true.
        let local_redir = MockFetcher::new(|req| {
            let url = req.url;
            Box::pin(async move {
                if url == "http://127.0.0.1:7000/manifest.json" {
                    Ok(Reply {
                        status: 302,
                        headers: vec![(
                            "location".to_owned(),
                            "http://localhost:7000/v1/manifest.json".to_owned(),
                        )],
                        body: Vec::new(),
                    })
                } else {
                    Ok(Reply::text(
                        r#"{"id":"local.redir","version":"1.0.0","name":"Local","resources":["catalog"],"types":["movie"],"catalogs":[]}"#,
                    ))
                }
            })
        });
        let local_redir_client = StremioClient::for_test(local_redir, true);
        let redir_res = block_on(
            local_redir_client.fetch_manifest("http://127.0.0.1:7000/manifest.json", &cancel),
        )
        .unwrap();
        assert_eq!(redir_res.manifest.id, "local.redir");
    }
}
