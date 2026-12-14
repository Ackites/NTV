//! Upstream HTTP(S) and SMB2/3 transport ports and production adapters.
//!
//! - [`ReqwestUpstream`] wraps a shared `reqwest::Client` (using `rustls` with `ring` and platform
//!   root verification via `rustls-platform-verifier`), disables automatic `Referer` rewriting on
//!   redirects so episode `Referer` headers survive redirect hops, relies on `reqwest`'s built-in
//!   cross-origin credential stripping (`Authorization`, `Cookie`, `Proxy-Authorization`), and
//!   enforces 15-second connect and read timeouts.
//! - [`NtvSmbOpener`] wraps `ntv_smb::SmbFile` (sharing the process-wide SMB2/3 connection pool),
//!   executing its blocking `smol` calls inside `tokio::task::spawn_blocking` so Tokio worker
//!   threads are never blocked.

use std::{collections::BTreeMap, future::Future, io::Read, pin::Pin, sync::Arc, time::Duration};

use flate2::read::GzDecoder;
use ntv_smb::{Credentials, SmbAddress, SmbError, SmbFile};
use reqwest::header::{
    ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_RANGE, CONTENT_TYPE, HeaderMap, HeaderName,
    HeaderValue, RANGE, USER_AGENT,
};

use super::{
    error::{GatewayError, UpstreamError},
    range::{ByteRange, parse_content_range_total},
};

/// Upstream TCP/TLS connection timeout (matches Android `Http.TIMEOUT_MS`).
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Upstream per-read idle timeout (matches Android `Http.TIMEOUT_MS`).
pub(crate) const READ_TIMEOUT: Duration = Duration::from_secs(15);
/// Maximum playlist or manifest size buffered in memory (8 MiB, matches `LocalMediaProxy.MAX_MANIFEST`).
pub(crate) const MAX_MANIFEST_BYTES: usize = 8 * 1024 * 1024;
/// Default User-Agent when the episode does not specify one (never exposing `reqwest/...`).
pub(crate) const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (Linux; Android 15) NTV/0.1";
/// Maximum idle connections retained per upstream host.
const POOL_MAX_IDLE_PER_HOST: usize = 16;
/// Idle connection keep-alive duration (matches Android `Http.CLIENT`).
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// Installs `rustls`'s `ring` crypto provider idempotently.
///
/// The workspace lockfile unifies `rustls` with both `ring` (NSH/gateway) and `aws-lc-rs`
/// (`librqbit`), which causes `rustls 0.23` to panic unless a process-wide default provider is
/// explicitly installed before constructing a `reqwest::Client`.
pub(crate) fn ensure_rustls_crypto_provider() {
    // NSH's host stack uses `rustls` with `ring` (avoiding `aws-lc-rs` / NASM build deps in
    // ntv-player); newer rustls 0.23 patch releases deprecate `ring::default_provider` for PQ.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Boxed future returned by [`HttpUpstream::get`].
pub(crate) type UpstreamFuture<'a> =
    Pin<Box<dyn Future<Output = Result<UpstreamResponse, UpstreamError>> + Send + 'a>>;

/// Streaming body returned by an upstream HTTP response.
pub(crate) enum UpstreamBody {
    Reqwest(reqwest::Response),
    #[cfg(test)]
    Mock(Box<dyn MockBodyStream>),
}

#[cfg(test)]
pub(crate) type MockChunkFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Option<Vec<u8>>, UpstreamError>> + Send + 'a>>;

#[cfg(test)]
pub(crate) trait MockBodyStream: Send {
    fn next_chunk<'a>(&'a mut self) -> MockChunkFuture<'a>;
}

/// Opened upstream HTTP(S) response metadata plus its streaming body.
pub(crate) struct UpstreamResponse {
    /// Upstream HTTP status code (`200` or `206`).
    pub(crate) status: u16,
    /// Post-redirect effective URL (for HLS relative resolution and DASH 302 handling).
    pub(crate) effective_url: String,
    /// Declared `Content-Length` if present.
    pub(crate) content_length: Option<u64>,
    /// Raw `Content-Range` header value if present.
    pub(crate) content_range: Option<String>,
    /// Raw `Content-Type` header value if present.
    pub(crate) content_type: Option<String>,
    /// Raw `Content-Encoding` header value if present.
    pub(crate) content_encoding: Option<String>,
    /// Streaming response body.
    pub(crate) body: UpstreamBody,
}

impl UpstreamBody {
    /// Reads the next non-empty chunk from the upstream body and writes up to `limit` bytes
    /// directly to `writer` without intermediate heap copies.
    pub(crate) async fn write_next_chunk<W: tokio::io::AsyncWrite + Unpin>(
        &mut self,
        writer: &mut W,
        limit: Option<u64>,
    ) -> Result<Option<u64>, UpstreamError> {
        use tokio::io::AsyncWriteExt;
        loop {
            match self {
                Self::Reqwest(resp) => {
                    let Some(chunk) = resp.chunk().await.map_err(classify_reqwest_error)? else {
                        return Ok(None);
                    };
                    if chunk.is_empty() {
                        continue;
                    }
                    let slice = chunk.as_ref();
                    let take = match limit {
                        Some(rem) => (slice.len() as u64).min(rem) as usize,
                        None => slice.len(),
                    };
                    if take == 0 {
                        return Ok(Some(0));
                    }
                    writer
                        .write_all(&slice[..take])
                        .await
                        .map_err(|_| UpstreamError::Cancelled)?;
                    return Ok(Some(take as u64));
                }
                #[cfg(test)]
                Self::Mock(stream) => {
                    let Some(chunk) = stream.next_chunk().await? else {
                        return Ok(None);
                    };
                    if chunk.is_empty() {
                        continue;
                    }
                    let take = match limit {
                        Some(rem) => (chunk.len() as u64).min(rem) as usize,
                        None => chunk.len(),
                    };
                    if take == 0 {
                        return Ok(Some(0));
                    }
                    writer
                        .write_all(&chunk[..take])
                        .await
                        .map_err(|_| UpstreamError::Cancelled)?;
                    return Ok(Some(take as u64));
                }
            }
        }
    }

    /// Reads the next non-empty chunk from the upstream body, or `Ok(None)` on EOF.
    ///
    /// Uses a callback on the borrowed slice so the `Reqwest` path writes directly from hyper's
    /// `Bytes` buffer without extra heap copies.
    pub(crate) async fn next_chunk_with<F, Fut, T>(
        &mut self,
        f: F,
    ) -> Result<Option<T>, UpstreamError>
    where
        F: FnOnce(&[u8]) -> Fut,
        Fut: Future<Output = Result<T, UpstreamError>>,
    {
        loop {
            match self {
                Self::Reqwest(resp) => {
                    let Some(chunk) = resp.chunk().await.map_err(classify_reqwest_error)? else {
                        return Ok(None);
                    };
                    if chunk.is_empty() {
                        continue;
                    }
                    return f(chunk.as_ref()).await.map(Some);
                }
                #[cfg(test)]
                Self::Mock(stream) => {
                    let Some(chunk) = stream.next_chunk().await? else {
                        return Ok(None);
                    };
                    if chunk.is_empty() {
                        continue;
                    }
                    return f(&chunk).await.map(Some);
                }
            }
        }
    }

    /// Reads the entire body up to `max_bytes`, failing immediately with [`UpstreamError::ManifestTooLarge`]
    /// if the stream exceeds `max_bytes`.
    pub(crate) async fn read_all_bounded(
        &mut self,
        declared_len: Option<u64>,
        max_bytes: usize,
    ) -> Result<Vec<u8>, UpstreamError> {
        if let Some(len) = declared_len
            && len > max_bytes as u64
        {
            return Err(UpstreamError::ManifestTooLarge(max_bytes));
        }
        let init_cap = declared_len
            .and_then(|l| usize::try_from(l).ok())
            .map_or(16 * 1024, |l| l.min(max_bytes).min(256 * 1024));
        let mut out = Vec::with_capacity(init_cap);
        loop {
            let chunk_res = self
                .next_chunk_with(|slice| {
                    let exceeds = out.len().saturating_add(slice.len()) > max_bytes;
                    if !exceeds {
                        out.extend_from_slice(slice);
                    }
                    async move {
                        if exceeds {
                            Err(UpstreamError::ManifestTooLarge(max_bytes))
                        } else {
                            Ok(())
                        }
                    }
                })
                .await?;
            if chunk_res.is_none() {
                break;
            }
        }
        Ok(out)
    }

    /// Reads up to `max_bytes` leading bytes (used by transport sniffing).
    pub(crate) async fn read_prefix(&mut self, max_bytes: usize) -> Result<Vec<u8>, UpstreamError> {
        let mut out = Vec::with_capacity(max_bytes.min(1024));
        while out.len() < max_bytes {
            let rem = max_bytes - out.len();
            let got = self
                .next_chunk_with(|slice| {
                    let take = slice.len().min(rem);
                    out.extend_from_slice(&slice[..take]);
                    async move { Ok(()) }
                })
                .await?;
            if got.is_none() {
                break;
            }
        }
        Ok(out)
    }
}

/// Decodes an optional gzip-encoded manifest body with a strict `max_bytes` output limit.
pub(crate) fn maybe_decompress_manifest(
    bytes: Vec<u8>,
    content_encoding: Option<&str>,
    max_bytes: usize,
) -> Result<Vec<u8>, UpstreamError> {
    let header_gzip = content_encoding.is_some_and(|enc| enc.to_ascii_lowercase().contains("gzip"));
    let magic_gzip = bytes.len() >= 2 && bytes[0] == 0x1F && bytes[1] == 0x8B;
    if !header_gzip && !magic_gzip {
        return Ok(bytes);
    }
    let limit = (max_bytes as u64).saturating_add(1);
    let mut decoder = GzDecoder::new(bytes.as_slice()).take(limit);
    let mut out = Vec::with_capacity(bytes.len().min(max_bytes));
    decoder
        .read_to_end(&mut out)
        .map_err(|e| UpstreamError::Network(format!("gzip manifest decode failed: {e}")))?;
    if out.len() > max_bytes {
        return Err(UpstreamError::ManifestTooLarge(max_bytes));
    }
    Ok(out)
}

/// Port for issuing upstream HTTP(S) GET requests.
pub(crate) trait HttpUpstream: Send + Sync + 'static {
    fn get<'a>(
        &'a self,
        url: &'a str,
        headers: &'a BTreeMap<String, String>,
        range: Option<ByteRange>,
    ) -> UpstreamFuture<'a>;
}

/// Production HTTP(S) upstream backed by a shared `reqwest::Client`.
pub(crate) struct ReqwestUpstream {
    client: reqwest::Client,
}

impl ReqwestUpstream {
    /// Builds a shared `reqwest::Client` configured for media streaming.
    pub(crate) fn new() -> Result<Self, GatewayError> {
        Self::build(false)
    }

    /// Builds a client bypassing environment proxies (for deterministic loopback integration tests).
    #[cfg(test)]
    pub(crate) fn new_no_proxy() -> Result<Self, GatewayError> {
        Self::build(true)
    }

    fn build(no_proxy: bool) -> Result<Self, GatewayError> {
        ensure_rustls_crypto_provider();
        let mut builder = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(READ_TIMEOUT)
            .pool_max_idle_per_host(POOL_MAX_IDLE_PER_HOST)
            .pool_idle_timeout(POOL_IDLE_TIMEOUT)
            // Keep episode-supplied Referer intact across redirects instead of overwriting it with
            // the intermediate redirect URL. Cross-origin Authorization/Cookie/Proxy-Authorization
            // stripping remains active via reqwest's redirect policy.
            .referer(false)
            .redirect(reqwest::redirect::Policy::limited(10));
        if no_proxy {
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|e| GatewayError::RuntimeInit(format!("reqwest client: {e}")))?;
        Ok(Self { client })
    }
}

impl HttpUpstream for ReqwestUpstream {
    fn get<'a>(
        &'a self,
        url: &'a str,
        headers: &'a BTreeMap<String, String>,
        range: Option<ByteRange>,
    ) -> UpstreamFuture<'a> {
        Box::pin(async move {
            let header_map = build_request_headers(headers, range);
            let resp = self
                .client
                .get(url)
                .headers(header_map)
                .send()
                .await
                .map_err(classify_reqwest_error)?;

            let status = resp.status().as_u16();
            if status == 416 {
                let total = resp
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range_total);
                return Err(UpstreamError::RangeNotSatisfiable { total });
            }
            if !(200..300).contains(&status) {
                return Err(UpstreamError::HttpStatus(status));
            }

            let effective_url = resp.url().as_str().to_owned();
            let content_length = resp.content_length();
            let content_range = resp
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let content_type = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
            let content_encoding = resp
                .headers()
                .get(CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());

            Ok(UpstreamResponse {
                status,
                effective_url,
                content_length,
                content_range,
                content_type,
                content_encoding,
                body: UpstreamBody::Reqwest(resp),
            })
        })
    }
}

/// Builds a sanitized `HeaderMap` for an upstream HTTP(S) request.
pub(crate) fn build_request_headers(
    headers: &BTreeMap<String, String>,
    range: Option<ByteRange>,
) -> HeaderMap {
    let mut map = HeaderMap::new();
    let mut has_user_agent = false;
    let mut has_accept_encoding = false;

    for (raw_name, raw_value) in headers {
        let name_trimmed = raw_name.trim();
        let value_trimmed = raw_value.trim();
        if name_trimmed.is_empty() || value_trimmed.is_empty() {
            continue;
        }
        // Never forward hop-by-hop or framing headers from episode metadata, and let our own
        // `range` argument control `Range`.
        if name_trimmed.eq_ignore_ascii_case("host")
            || name_trimmed.eq_ignore_ascii_case("content-length")
            || name_trimmed.eq_ignore_ascii_case("transfer-encoding")
            || name_trimmed.eq_ignore_ascii_case("connection")
            || name_trimmed.eq_ignore_ascii_case("range")
        {
            continue;
        }
        let Ok(name) = HeaderName::from_bytes(name_trimmed.as_bytes()) else {
            continue;
        };
        let Ok(value) = HeaderValue::from_str(value_trimmed) else {
            continue;
        };
        if name == USER_AGENT {
            has_user_agent = true;
        } else if name == ACCEPT_ENCODING {
            has_accept_encoding = true;
        }
        map.insert(name, value);
    }

    if !has_user_agent {
        map.insert(USER_AGENT, HeaderValue::from_static(DEFAULT_USER_AGENT));
    }
    if !has_accept_encoding {
        map.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    }
    if let Some(r) = range
        && let Ok(val) = HeaderValue::from_str(&r.to_header_value())
    {
        map.insert(RANGE, val);
    }
    map
}

fn classify_reqwest_error(err: reqwest::Error) -> UpstreamError {
    if let Some(status) = err.status() {
        return UpstreamError::HttpStatus(status.as_u16());
    }
    if err.is_timeout() || err.to_string().to_ascii_lowercase().contains("timed out") {
        return UpstreamError::Timeout(err.to_string());
    }
    UpstreamError::Network(err.to_string())
}

/// Thread-safe positional SMB file abstraction (backed by [`ntv_smb::SmbFile`] in production).
pub(crate) trait PositionalFile: Send + Sync + 'static {
    fn len(&self) -> u64;
    fn read_at(&self, buf: &mut [u8], position: u64) -> Result<usize, SmbError>;
}

/// Port for opening SMB files by address and credentials.
pub(crate) trait SmbOpener: Send + Sync + 'static {
    fn open(
        &self,
        address: &SmbAddress,
        credentials: &Credentials,
    ) -> Result<Arc<dyn PositionalFile>, SmbError>;
}

struct NtvSmbFile(SmbFile);

impl PositionalFile for NtvSmbFile {
    fn len(&self) -> u64 {
        self.0.len()
    }

    fn read_at(&self, buf: &mut [u8], position: u64) -> Result<usize, SmbError> {
        self.0.read_at(buf, position)
    }
}

/// Production SMB opener delegating to `ntv-smb`'s shared process-wide connection pool.
pub(crate) struct NtvSmbOpener;

impl SmbOpener for NtvSmbOpener {
    fn open(
        &self,
        address: &SmbAddress,
        credentials: &Credentials,
    ) -> Result<Arc<dyn PositionalFile>, SmbError> {
        let file = SmbFile::open(address, credentials)?;
        Ok(Arc::new(NtvSmbFile(file)))
    }
}
