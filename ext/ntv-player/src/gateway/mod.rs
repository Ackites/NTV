//! Cross-platform desktop loopback media gateway (`127.0.0.1:0`).
//!
//! Replaces Android's Java `LocalMediaProxy` and `SmbDataSource` on desktop targets with a pure
//! Rust Tokio HTTP/1.1 loopback server that `libmpv` opens instead of the origin URL:
//! - **HLS (`.m3u8`)**: fetches manifests with per-episode headers (preserving `Referer` across
//!   redirects and stripping credentials across origins), applies [`crate::ads::strip`] via
//!   [`crate::cast::rewrite::rewrite`], rewrites master/media/key/map URIs to token-scoped loopback
//!   routes, enforces strict per-session allowlists, retries transient upstream errors before
//!   headers, and prefetches up to 2 VOD segments ahead within strict 4 MiB / 8 MiB memory caps.
//! - **DASH (`.mpd`)**: rewrites absolute `<BaseURL>` elements, propagates upstream manifest
//!   redirects via `302 Found`, allowlists authorities, and proxies segments with RFC 9110 Ranges.
//! - **SMB (`smb://`)**: serves files from `ntv-smb`'s shared connection pool with full RFC 9110
//!   Range support (`200`/`206`/`416`/`HEAD`) and localized SMB error diagnostics.
//! - **Transport probing & subtitles**: reuses the shared HTTP client and `ntv-smb` for
//!   extensionless HTTP(S) transport sniffing (`#EXTM3U` / `<MPD`) and desktop external subtitle
//!   fetching.

mod dash;
mod error;
mod http_proto;
mod manifest;
mod prefetch;
mod range;
mod relay;
mod server;
mod session;
mod smb_handler;
mod upstream;

#[cfg(test)]
mod tests;

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, OnceLock},
};

use ntv_smb::{Credentials, SmbAddress};
use url::Url;

use crate::media::{PlayMedia, StreamHint, sniff_stream_transport};

pub use error::GatewayError;
pub use session::SessionKind;

use crate::cast::rewrite::{Route as RewriteRoute, proxied as hls_proxied};

use self::{
    dash::{authority_of, canonical_dash_upstream_url, dash_proxy_url},
    http_proto::{content_type_for_name, sanitize_url_filename},
    server::{RunningServer, ServerConfig},
    session::{RouteKind, SessionState, SmbTarget},
    upstream::{
        HttpUpstream, NtvSmbOpener, ReqwestUpstream, SmbOpener, ensure_rustls_crypto_provider,
    },
};

/// Leading bytes read when sniffing extensionless HTTP(S) URLs (`#EXTM3U` / `<MPD`).
const TRANSPORT_PROBE_BYTES: usize = 512;

/// Returns whether `media` should be routed through the loopback gateway on desktop.
///
/// Direct progressive HTTP(S) files without response-header overrides and direct protocols
/// (`rtmp://`, `rtsp://`, `ftp://`) can be handed straight to `libmpv`; HLS, DASH, SMB, and
/// streams carrying response-header overrides go through the gateway.
#[allow(dead_code)]
pub fn needs_gateway(media: &PlayMedia) -> bool {
    media.is_hls()
        || media.is_dash()
        || media.is_smb()
        || media
            .response_headers
            .as_ref()
            .is_some_and(|h| !h.is_empty())
}

/// Sniffs transport (`Hls`, `Dash`, `Direct`, or `Progressive`) for extensionless HTTP(S) URLs
/// with `stream_hint: Auto` by inspecting `Content-Type`, post-redirect URL, and the first 512 bytes.
///
/// Falls back to [`StreamHint::Progressive`] on network errors (matching Android `NtvPlayerView`).
#[allow(dead_code)]
pub fn probe_transport(media: &PlayMedia) -> StreamHint {
    if media.is_direct_protocol() {
        return StreamHint::Direct;
    }
    if media.is_smb() {
        return StreamHint::Progressive;
    }
    if let Some(hint) = media.stream_hint
        && hint != StreamHint::Auto
    {
        return hint;
    }
    if media.is_hls() {
        return StreamHint::Hls;
    }
    if media.is_dash() {
        return StreamHint::Dash;
    }
    let Ok(parsed) = Url::parse(media.url.trim()) else {
        return StreamHint::Progressive;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return StreamHint::Progressive;
    }
    let Ok(rt) = GatewayRuntime::get() else {
        return StreamHint::Progressive;
    };
    let http = Arc::clone(&rt.http);
    let url = media.url.clone();
    let headers = media.headers.clone();
    rt.tokio
        .block_on(probe_transport_async(http.as_ref(), &url, &headers))
}

async fn probe_transport_async(
    http: &dyn HttpUpstream,
    url: &str,
    headers: &BTreeMap<String, String>,
) -> StreamHint {
    let Ok(mut resp) = http.get(url, headers, None).await else {
        return StreamHint::Progressive;
    };
    let head = resp
        .body
        .read_prefix(TRANSPORT_PROBE_BYTES)
        .await
        .unwrap_or_default();
    sniff_stream_transport(&resp.effective_url, resp.content_type.as_deref(), &head)
}

/// Fetches an external subtitle over HTTP(S) or SMB2/3, capped strictly at `max_bytes`.
///
/// Reuses the gateway's shared HTTP client (preserving `Referer`, stripping credentials across
/// origins) and `ntv-smb`'s shared connection pool so desktop `PlayerHost::fetch_subtitle` shares
/// the same transport stack as playback.
#[allow(dead_code)]
pub fn fetch_subtitle(
    url: &str,
    headers: &BTreeMap<String, String>,
    max_bytes: usize,
) -> Result<(Option<String>, Vec<u8>), String> {
    let url = url.trim();
    if url.is_empty() || max_bytes == 0 {
        return Err("empty subtitle URL or zero byte limit".to_owned());
    }
    let rt = GatewayRuntime::get().map_err(|e| e.to_string())?;
    let http = Arc::clone(&rt.http);
    let smb = Arc::clone(&rt.smb);
    rt.tokio.block_on(fetch_subtitle_async(
        http.as_ref(),
        smb,
        url,
        headers,
        max_bytes,
    ))
}

async fn fetch_subtitle_async(
    http: &dyn HttpUpstream,
    smb: Arc<dyn SmbOpener>,
    url: &str,
    headers: &BTreeMap<String, String>,
    max_bytes: usize,
) -> Result<(Option<String>, Vec<u8>), String> {
    if SmbAddress::is_smb(url) {
        let address = SmbAddress::parse(url).map_err(|e| e.to_string())?;
        let credentials =
            Credentials::from_headers(headers.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .map_err(|e| e.to_string())?;
        let bytes = tokio::task::spawn_blocking(move || {
            let file = smb
                .open(&address, &credentials)
                .map_err(|e| e.to_string())?;
            let len = file.len();
            if len > max_bytes as u64 {
                return Err(format!("subtitle exceeds limit of {max_bytes} bytes"));
            }
            let target_len = usize::try_from(len)
                .map_err(|_| format!("subtitle exceeds limit of {max_bytes} bytes"))?;
            let mut out = vec![0u8; target_len];
            let mut offset = 0usize;
            while offset < target_len {
                let n = file
                    .read_at(&mut out[offset..], offset as u64)
                    .map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                offset += n;
            }
            out.truncate(offset);
            Ok::<Vec<u8>, String>(out)
        })
        .await
        .map_err(|e| format!("subtitle SMB task failed: {e}"))??;
        return Ok((None, bytes));
    }

    let parsed = Url::parse(url).map_err(|e| format!("invalid subtitle URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "unsupported subtitle URL scheme: {}",
            parsed.scheme()
        ));
    }
    let mut resp = http
        .get(url, headers, None)
        .await
        .map_err(|e| e.to_string())?;
    let bytes = resp
        .body
        .read_all_bounded(resp.content_length, max_bytes)
        .await
        .map_err(|e| e.to_string())?;
    Ok((resp.content_type, bytes))
}

/// Active loopback gateway session for a single playback item.
///
/// Dropping or calling [`Self::close`] cancels all in-flight upstream requests, retry backoffs,
/// and VOD prefetch tasks, revokes the session token, releases any SMB file handle, and shuts down
/// the loopback listener once the last session closes.
#[allow(dead_code)]
pub struct GatewaySession {
    url: String,
    kind: SessionKind,
    state: Arc<SessionState>,
    on_close: Option<Box<dyn FnOnce() + Send>>,
}

#[allow(dead_code)]
impl GatewaySession {
    /// The loopback URL (`http://127.0.0.1:<port>/...`) to hand to `libmpv`.
    pub fn url(&self) -> &str {
        &self.url
    }

    /// The transport mode selected for this session.
    pub fn kind(&self) -> SessionKind {
        self.kind
    }

    /// Atomically takes and clears the last classified upstream error JSON recorded for this
    /// session (matching [`crate::mpv::errors::build_error_payload`]).
    pub fn take_last_error(&self) -> Option<String> {
        self.state.take_last_error()
    }

    /// Explicitly closes and tears down the session (equivalent to dropping it).
    pub fn close(self) {
        drop(self);
    }
}

impl Drop for GatewaySession {
    fn drop(&mut self) {
        self.state.close();
        if let Some(callback) = self.on_close.take() {
            callback();
        }
    }
}

/// Opens a new token-scoped loopback session for `media` on the process-wide desktop gateway.
///
/// Validates URLs and SMB credentials synchronously without blocking on network I/O or spawning
/// runtime threads on invalid input; the loopback server starts lazily on the first valid session
/// and shuts down when the last session closes.
#[allow(dead_code)]
pub fn open(media: &PlayMedia) -> Result<GatewaySession, GatewayError> {
    let validated = validate_media(media)?;
    let token = generate_token()?;
    let rt = GatewayRuntime::get()?;
    let mut guard = rt.server.lock().unwrap_or_else(|e| e.into_inner());
    let server = match guard.as_ref() {
        Some(existing) => Arc::clone(existing),
        None => {
            let started = rt.tokio.block_on(RunningServer::start(
                Arc::clone(&rt.http),
                Arc::clone(&rt.smb),
                ServerConfig::default(),
            ))?;
            let arc = Arc::new(started);
            *guard = Some(Arc::clone(&arc));
            arc
        }
    };
    // Hold `rt.server` across `insert_session` so a concurrent drop of the previous last session
    // cannot observe `remaining == 0` and shut down `server` before this session is registered.
    let server_for_close = Arc::clone(&server);
    let session = register_validated_session(&server, token, validated, move |session_id| {
        let mut slot = rt.server.lock().unwrap_or_else(|e| e.into_inner());
        let remaining = server_for_close.remove_session(&session_id);
        if remaining == 0
            && slot
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &server_for_close))
            && let Some(stopped) = slot.take()
        {
            stopped.shutdown();
        }
    });
    drop(guard);
    Ok(session)
}

/// Standalone testable gateway instance owning an isolated [`RunningServer`].
#[cfg(test)]
pub(crate) struct GatewayServer {
    server: Arc<RunningServer>,
}

#[cfg(test)]
impl GatewayServer {
    pub(crate) async fn start(
        http: Arc<dyn HttpUpstream>,
        smb: Arc<dyn SmbOpener>,
        config: ServerConfig,
    ) -> Result<Self, GatewayError> {
        let server = RunningServer::start(http, smb, config).await?;
        Ok(Self {
            server: Arc::new(server),
        })
    }

    pub(crate) fn local_addr(&self) -> std::net::SocketAddr {
        self.server.local_addr()
    }

    pub(crate) fn open(&self, media: &PlayMedia) -> Result<GatewaySession, GatewayError> {
        let validated = validate_media(media)?;
        let token = generate_token()?;
        let server = Arc::clone(&self.server);
        Ok(register_validated_session(
            &self.server,
            token,
            validated,
            move |session_id| {
                let _ = server.remove_session(&session_id);
            },
        ))
    }

    pub(crate) fn shutdown(&self) {
        self.server.shutdown();
    }
}

enum ValidatedTarget {
    Smb {
        address: SmbAddress,
        credentials: Credentials,
        safe_name: String,
        fallback_mime: &'static str,
    },
    Dash {
        raw_url: String,
        parsed: Url,
        authority: String,
        canonical: String,
    },
    Hls {
        raw_url: String,
    },
    Http {
        safe_name: String,
    },
}

struct ValidatedMedia {
    media: PlayMedia,
    target: ValidatedTarget,
}

fn validate_media(media: &PlayMedia) -> Result<ValidatedMedia, GatewayError> {
    let raw_url = media.url.trim();
    if raw_url.is_empty() {
        return Err(GatewayError::InvalidMedia("media URL is empty".to_owned()));
    }

    let target = if media.is_smb() {
        let address =
            SmbAddress::parse(raw_url).map_err(|e| GatewayError::InvalidMedia(e.to_string()))?;
        let credentials =
            Credentials::from_headers(media.headers.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .map_err(|e| GatewayError::InvalidMedia(e.to_string()))?;
        let safe_name = sanitize_url_filename(address.path());
        let fallback_mime = content_type_for_name(address.path());
        ValidatedTarget::Smb {
            address,
            credentials,
            safe_name,
            fallback_mime,
        }
    } else if media.is_dash() {
        let parsed = Url::parse(raw_url)
            .map_err(|e| GatewayError::InvalidMedia(format!("invalid DASH URL: {e}")))?;
        let authority = authority_of(&parsed).ok_or_else(|| {
            GatewayError::InvalidMedia("DASH URL requires http(s) host".to_owned())
        })?;
        let canonical = canonical_dash_upstream_url(&parsed)
            .ok_or_else(|| GatewayError::InvalidMedia("invalid DASH URL".to_owned()))?;
        ValidatedTarget::Dash {
            raw_url: raw_url.to_owned(),
            parsed,
            authority,
            canonical,
        }
    } else if media.is_hls() {
        let parsed = Url::parse(raw_url)
            .map_err(|e| GatewayError::InvalidMedia(format!("invalid HLS URL: {e}")))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(GatewayError::InvalidMedia(format!(
                "unsupported HLS URL scheme: {}",
                parsed.scheme()
            )));
        }
        ValidatedTarget::Hls {
            raw_url: raw_url.to_owned(),
        }
    } else {
        let parsed = Url::parse(raw_url)
            .map_err(|e| GatewayError::InvalidMedia(format!("invalid media URL: {e}")))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(GatewayError::InvalidMedia(format!(
                "unsupported media URL scheme: {}",
                parsed.scheme()
            )));
        }
        let safe_name = sanitize_url_filename(if media.key.is_empty() {
            raw_url
        } else {
            &media.key
        });
        ValidatedTarget::Http { safe_name }
    };

    Ok(ValidatedMedia {
        media: media.clone(),
        target,
    })
}

fn register_validated_session<F>(
    server: &Arc<RunningServer>,
    token: String,
    validated: ValidatedMedia,
    on_remove: F,
) -> GatewaySession
where
    F: FnOnce(String) + Send + 'static,
{
    let base = format!("http://127.0.0.1:{}/{token}", server.port());

    let (kind, playback_url, state) = match validated.target {
        ValidatedTarget::Smb {
            address,
            credentials,
            safe_name,
            fallback_mime,
        } => {
            let smb = SmbTarget::new(address, credentials, fallback_mime);
            let state =
                SessionState::new(token.clone(), SessionKind::Smb, validated.media, Some(smb));
            let url = format!("{base}/smb/{safe_name}");
            (SessionKind::Smb, url, state)
        }
        ValidatedTarget::Dash {
            raw_url,
            parsed,
            authority,
            canonical,
        } => {
            let url = dash_proxy_url(&base, &parsed).unwrap_or_else(|| format!("{base}/d/"));
            let state = SessionState::new(token.clone(), SessionKind::Dash, validated.media, None);
            state.allow_dash_host(authority);
            state.register_dash_manifest(raw_url);
            state.register_dash_manifest(canonical);
            (SessionKind::Dash, url, state)
        }
        ValidatedTarget::Hls { raw_url } => {
            let url = hls_proxied(&base, RewriteRoute::List, "m3u8", &raw_url);
            let state = SessionState::new(token.clone(), SessionKind::Hls, validated.media, None);
            state.allow_hls(RouteKind::List, raw_url);
            (SessionKind::Hls, url, state)
        }
        ValidatedTarget::Http { safe_name } => {
            let url = format!("{base}/f/{safe_name}");
            let state = SessionState::new(token.clone(), SessionKind::Http, validated.media, None);
            (SessionKind::Http, url, state)
        }
    };

    server.insert_session(Arc::clone(&state));
    let session_id = token;
    GatewaySession {
        url: playback_url,
        kind,
        state,
        on_close: Some(Box::new(move || on_remove(session_id))),
    }
}

/// Generates a random 128-bit lowercase hexadecimal token (32 ASCII hex chars).
fn generate_token() -> Result<String, GatewayError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| GatewayError::TokenGeneration(e.to_string()))?;
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    Ok(out)
}

/// Lazily initialized background Tokio runtime and shared upstream transports for the desktop gateway.
struct GatewayRuntime {
    tokio: tokio::runtime::Runtime,
    http: Arc<dyn HttpUpstream>,
    smb: Arc<dyn SmbOpener>,
    server: Mutex<Option<Arc<RunningServer>>>,
}

static RUNTIME: OnceLock<Result<GatewayRuntime, GatewayError>> = OnceLock::new();

impl GatewayRuntime {
    fn get() -> Result<&'static Self, GatewayError> {
        let entry = RUNTIME.get_or_init(|| {
            ensure_rustls_crypto_provider();
            let tokio = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("ntv-gateway")
                .enable_all()
                .build()
                .map_err(|e| GatewayError::RuntimeInit(e.to_string()))?;
            let http: Arc<dyn HttpUpstream> = Arc::new(ReqwestUpstream::new()?);
            let smb: Arc<dyn SmbOpener> = Arc::new(NtvSmbOpener);
            Ok(Self {
                tokio,
                http,
                smb,
                server: Mutex::new(None),
            })
        });
        entry.as_ref().map_err(Clone::clone)
    }
}
