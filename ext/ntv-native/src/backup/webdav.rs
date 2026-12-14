//! WebDAV cross-device backup sync client (`PROPFIND`/`MKCOL`/`GET`/`PUT` + `If-Match`) and
//! atomic desktop local file export.
//!
//! Security & reliability invariants:
//! - Only `http://` and `https://` URLs are accepted; embedded credentials (`user:pass@host`),
//!   query strings, and control characters are rejected. Local LAN/loopback hosts are permitted so
//!   users can sync with self-hosted NAS/WebDAV servers (Synology, Nextcloud, AList, etc.).
//! - Credentials are sent via `Authorization: Basic ...` and stripped automatically if a redirect
//!   crosses origins; passwords and auth tokens are never logged or echoed in errors.
//! - Payloads are bounded to 16 MiB (`MAX_ENVELOPE_BYTES`) on both pull and push, and every
//!   network request honors cooperative cancellation via [`CancelToken`] and a per-call timeout.
//! - Desktop local export strictly rejects path traversal, separators, reserved Windows device
//!   names, and control characters, and writes atomically via a same-directory temp file + rename.

use std::{
    fmt,
    fs::{self, File},
    io::Write,
    path::{Component, Path, PathBuf},
    pin::pin,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    task::Poll,
    time::{Duration, Instant},
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use futures_timer::Delay;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use url::Url;

use super::crypto::{MAX_ENVELOPE_BYTES, MAX_ENVELOPE_MIB};
use crate::{
    domain::is_windows_reserved_name,
    i18n::tr,
    infrastructure::{
        atomic_io::rename_atomic,
        http::{HttpError, Reply, Request},
        script::{Fetcher, cancel::CancelToken},
    },
};

/// Default remote filename for unencrypted JSON sync payloads.
pub const DEFAULT_PLAIN_FILENAME: &str = "ntv-sync.json";
/// Default remote filename for encrypted `.ntvbak` sync payloads.
pub const DEFAULT_ENCRYPTED_FILENAME: &str = "ntv-sync.ntvbak";
/// Maximum total time for a single WebDAV operation.
pub const WEBDAV_TIMEOUT: Duration = Duration::from_secs(20);
/// Maximum HTTP redirect hops followed for a single WebDAV request.
const MAX_REDIRECTS: usize = 5;
/// Maximum byte length allowed for a single path or filename segment.
const MAX_FILENAME_BYTES: usize = 180;
/// Minimal RFC 4918 PROPFIND body requesting only `resourcetype` at `Depth: 0`.
const PROPFIND_BODY: &[u8] = b"<?xml version=\"1.0\" encoding=\"utf-8\"?><d:propfind xmlns:d=\"DAV:\"><d:prop><d:resourcetype/></d:prop></d:propfind>";
/// Placeholder inserted when redacting credentials from transport error messages.
const REDACTED: &str = "[redacted]";

/// Monotonic counter ensuring unique temporary file names for concurrent local exports.
static EXPORT_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// WebDAV server connection configuration passed to `Backup.webdavTest`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavConfig {
    pub url: String,
    pub username: Option<String>,
    pub password: Option<String>,
}

/// Request payload for `Backup.webdavPull`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavFileRequest {
    pub url: String,
    pub username: Option<String>,
    pub password: Option<String>,
    /// Optional remote path relative to `url` (defaults to `ntv-sync.json` or `ntv-sync.ntvbak`).
    pub path: Option<String>,
    /// When true and `path` is empty or ends with `/`, defaults to `ntv-sync.ntvbak`.
    pub encrypted: Option<bool>,
}

/// Request payload for `Backup.webdavPush`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavPushRequest {
    pub url: String,
    pub username: Option<String>,
    pub password: Option<String>,
    /// Optional remote path relative to `url` (defaults to `ntv-sync.json` or `ntv-sync.ntvbak`).
    pub path: Option<String>,
    /// When true and `path` is empty or ends with `/`, defaults to `ntv-sync.ntvbak`.
    pub encrypted: Option<bool>,
    /// UTF-8 JSON or encrypted `.ntvbak` envelope text to upload.
    pub content: String,
    /// Optional ETag sent in `If-Match` for optimistic concurrency control (412 -> `conflict: true`).
    pub expected_etag: Option<String>,
}

/// Result returned by `Backup.webdavTest`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavTestResult {
    pub ok: bool,
    pub status: Option<u32>,
    pub error: Option<String>,
}

/// Result returned by `Backup.webdavPull`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavPullResult {
    pub exists: bool,
    pub content: Option<String>,
    pub etag: Option<String>,
}

/// Result returned by `Backup.webdavPush`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavPushResult {
    pub conflict: bool,
    pub etag: Option<String>,
}

/// Result returned by `Backup.exportLocalFile`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFileResult {
    pub path: String,
    pub bytes: u64,
}

/// Errors produced by WebDAV validation or transport (guaranteed free of raw credentials).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebdavError {
    UrlEmpty,
    UrlInvalid,
    UrlScheme,
    UrlUserinfo,
    InvalidCredentials,
    InvalidPath,
    InvalidEtag,
    PayloadTooLarge,
    Cancelled,
    Timeout,
    Network(String),
    AuthFailed,
    Forbidden,
    NotFound,
    HttpStatus(u16),
    BadRedirect,
    TooManyRedirects,
    InvalidUtf8,
}

impl fmt::Display for WebdavError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UrlEmpty => f.write_str(&tr!("backup.webdav_url_empty")),
            Self::UrlInvalid => f.write_str(&tr!("backup.webdav_url_invalid")),
            Self::UrlScheme => f.write_str(&tr!("backup.webdav_url_scheme")),
            Self::UrlUserinfo => f.write_str(&tr!("backup.webdav_url_userinfo")),
            Self::InvalidCredentials => f.write_str(&tr!("backup.webdav_invalid_credentials")),
            Self::InvalidPath => f.write_str(&tr!("backup.webdav_invalid_path")),
            Self::InvalidEtag => f.write_str(&tr!("backup.webdav_invalid_etag")),
            Self::PayloadTooLarge => {
                f.write_str(&tr!("backup.payload_too_large", max = MAX_ENVELOPE_MIB))
            }
            Self::Cancelled => f.write_str(&tr!("backup.cancelled")),
            Self::Timeout => f.write_str(&tr!("backup.webdav_timeout")),
            Self::Network(reason) => f.write_str(&tr!("backup.webdav_network", reason = reason)),
            Self::AuthFailed => f.write_str(&tr!("backup.webdav_auth_failed")),
            Self::Forbidden => f.write_str(&tr!("backup.webdav_forbidden")),
            Self::NotFound => f.write_str(&tr!("backup.webdav_not_found")),
            Self::HttpStatus(status) => {
                f.write_str(&tr!("backup.webdav_http_status", status = status))
            }
            Self::BadRedirect => f.write_str(&tr!("backup.webdav_bad_redirect")),
            Self::TooManyRedirects => f.write_str(&tr!("backup.webdav_too_many_redirects")),
            Self::InvalidUtf8 => f.write_str(&tr!("backup.webdav_invalid_utf8")),
        }
    }
}

/// Errors produced by desktop local file export.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupExportError {
    InvalidFilename,
    PayloadTooLarge,
    NoExportDir,
    Io(String),
}

impl fmt::Display for BackupExportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidFilename => f.write_str(&tr!("backup.export_invalid_filename")),
            Self::PayloadTooLarge => {
                f.write_str(&tr!("backup.payload_too_large", max = MAX_ENVELOPE_MIB))
            }
            Self::NoExportDir => f.write_str(&tr!("backup.export_no_dir")),
            Self::Io(reason) => f.write_str(&tr!("backup.export_io", reason = reason)),
        }
    }
}

/// Normalized target URLs for a WebDAV file operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteTarget {
    /// Non-root base collection URL (e.g. `https://host/dav/NTV/`) if `base` has a path prefix.
    pub base_collection: Option<String>,
    /// Intermediate relative parent collections to ensure via `MKCOL` before `PUT`.
    pub parent_collections: Vec<String>,
    /// Final target file URL.
    pub file_url: String,
}

/// Validates and normalizes a WebDAV base URL (`http://` or `https://`, no userinfo/control/query).
pub fn normalize_webdav_base_url(raw: &str) -> Result<Url, WebdavError> {
    if raw.chars().any(char::is_control) {
        return Err(WebdavError::UrlInvalid);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WebdavError::UrlEmpty);
    }
    let mut parsed = Url::parse(trimmed).map_err(|_| WebdavError::UrlInvalid)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(WebdavError::UrlScheme);
    }
    if parsed.host_str().is_none() {
        return Err(WebdavError::UrlInvalid);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(WebdavError::UrlUserinfo);
    }
    if parsed.query().is_some() {
        return Err(WebdavError::UrlInvalid);
    }
    parsed.set_fragment(None);
    Ok(parsed)
}

/// Resolves a normalized remote file URL and its parent collection URLs under `base`.
pub fn resolve_remote_target(
    base: &Url,
    raw_path: Option<&str>,
    encrypted: bool,
) -> Result<RemoteTarget, WebdavError> {
    let default_name = if encrypted {
        DEFAULT_ENCRYPTED_FILENAME
    } else {
        DEFAULT_PLAIN_FILENAME
    };

    let mut segments: Vec<String> = Vec::new();
    let mut append_default = false;
    match raw_path {
        Some(raw) => {
            if raw.chars().any(char::is_control) || raw.contains(['\\', '?', '#']) {
                return Err(WebdavError::InvalidPath);
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                append_default = true;
            } else {
                let ends_with_slash = trimmed.ends_with('/');
                for seg in trimmed.split('/') {
                    if seg == ".." {
                        return Err(WebdavError::InvalidPath);
                    }
                    if seg.is_empty() || seg == "." {
                        continue;
                    }
                    if seg.len() > MAX_FILENAME_BYTES {
                        return Err(WebdavError::InvalidPath);
                    }
                    segments.push(seg.to_owned());
                }
                if segments.is_empty() || ends_with_slash {
                    append_default = true;
                }
            }
        }
        None => append_default = true,
    }
    if append_default {
        segments.push(default_name.to_owned());
    }

    let origin = origin_string(base);
    let base_path = base.path().trim_end_matches('/');
    let base_prefix = if base_path.is_empty() {
        origin
    } else {
        format!("{origin}{base_path}")
    };
    let base_collection = (!base_path.is_empty()).then(|| format!("{base_prefix}/"));

    let (file_segment, parent_segments) = segments.split_last().ok_or(WebdavError::InvalidPath)?;

    let mut parent_collections = Vec::with_capacity(parent_segments.len());
    let mut cursor = base_prefix;
    for seg in parent_segments {
        cursor.push('/');
        cursor.push_str(&encode_path_segment(seg));
        parent_collections.push(format!("{cursor}/"));
    }
    let file_url = format!("{cursor}/{}", encode_path_segment(file_segment));

    Ok(RemoteTarget {
        base_collection,
        parent_collections,
        file_url,
    })
}

/// Prepared Basic authorization header plus secret slices to scrub from any error text.
struct AuthContext {
    header: Option<String>,
    password: Option<String>,
}

impl AuthContext {
    fn new(username: Option<&str>, password: Option<&str>) -> Result<Self, WebdavError> {
        let user = username.unwrap_or_default();
        let pass = password.unwrap_or_default();
        if user.chars().any(char::is_control) || pass.chars().any(char::is_control) {
            return Err(WebdavError::InvalidCredentials);
        }
        if user.is_empty() && pass.is_empty() {
            return Ok(Self {
                header: None,
                password: None,
            });
        }
        let encoded = BASE64.encode(format!("{user}:{pass}").as_bytes());
        Ok(Self {
            header: Some(format!("Basic {encoded}")),
            password: (!pass.is_empty()).then(|| pass.to_owned()),
        })
    }

    fn apply_header(&self, headers: &mut Vec<(String, String)>) {
        if let Some(auth) = &self.header {
            headers.push(("Authorization".to_owned(), auth.clone()));
        }
    }

    fn sanitize(&self, text: &str) -> String {
        sanitize_error_reason(text, self.header.as_deref(), self.password.as_deref())
    }
}

/// WebDAV HTTP client backed by NTV's [`Fetcher`].
#[derive(Clone)]
pub struct WebdavClient {
    fetcher: Rc<dyn Fetcher>,
    timeout: Duration,
}

impl WebdavClient {
    /// Creates a client using the standard WebDAV request timeout.
    pub fn new(fetcher: Rc<dyn Fetcher>) -> Self {
        Self {
            fetcher,
            timeout: WEBDAV_TIMEOUT,
        }
    }

    #[cfg(test)]
    pub fn with_timeout(fetcher: Rc<dyn Fetcher>, timeout: Duration) -> Self {
        Self { fetcher, timeout }
    }

    /// Probes server connectivity and credentials using `PROPFIND` with `Depth: 0`.
    ///
    /// Accepts HTTP 200 and 207 as success. Validation, HTTP status (401/403/404/etc.), timeout,
    /// and network errors are returned cleanly as `Ok(WebdavTestResult { ok: false, ... })`; only
    /// explicit cancellation returns `Err(WebdavError::Cancelled)`.
    pub async fn test_connection(
        &self,
        req: &WebdavConfig,
        cancel: &CancelToken,
    ) -> Result<WebdavTestResult, WebdavError> {
        if cancel.is_cancelled() {
            return Err(WebdavError::Cancelled);
        }
        let base = match normalize_webdav_base_url(&req.url) {
            Ok(url) => url,
            Err(err) => {
                return Ok(WebdavTestResult {
                    ok: false,
                    status: None,
                    error: Some(err.to_string()),
                });
            }
        };
        let auth = match AuthContext::new(req.username.as_deref(), req.password.as_deref()) {
            Ok(auth) => auth,
            Err(err) => {
                return Ok(WebdavTestResult {
                    ok: false,
                    status: None,
                    error: Some(err.to_string()),
                });
            }
        };

        let mut headers = vec![
            ("Depth".to_owned(), "0".to_owned()),
            (
                "Content-Type".to_owned(),
                "application/xml; charset=utf-8".to_owned(),
            ),
        ];
        auth.apply_header(&mut headers);
        let request = Request {
            method: "PROPFIND".to_owned(),
            url: base.into(),
            headers,
            body: Some(PROPFIND_BODY.to_vec()),
        };

        let reply = match self.send_with_redirects(request, &auth, cancel, true).await {
            Ok(reply) => reply,
            Err(WebdavError::Cancelled) => return Err(WebdavError::Cancelled),
            Err(err) => {
                return Ok(WebdavTestResult {
                    ok: false,
                    status: None,
                    error: Some(err.to_string()),
                });
            }
        };

        Ok(match reply.status {
            200 | 207 => WebdavTestResult {
                ok: true,
                status: Some(u32::from(reply.status)),
                error: None,
            },
            401 => WebdavTestResult {
                ok: false,
                status: Some(401),
                error: Some(WebdavError::AuthFailed.to_string()),
            },
            403 => WebdavTestResult {
                ok: false,
                status: Some(403),
                error: Some(WebdavError::Forbidden.to_string()),
            },
            404 => WebdavTestResult {
                ok: false,
                status: Some(404),
                error: Some(WebdavError::NotFound.to_string()),
            },
            other => WebdavTestResult {
                ok: false,
                status: Some(u32::from(other)),
                error: Some(WebdavError::HttpStatus(other).to_string()),
            },
        })
    }

    /// Downloads the remote backup file via `GET`, returning `exists: false` on HTTP 404.
    pub async fn pull(
        &self,
        req: &WebdavFileRequest,
        cancel: &CancelToken,
    ) -> Result<WebdavPullResult, WebdavError> {
        if cancel.is_cancelled() {
            return Err(WebdavError::Cancelled);
        }
        let base = normalize_webdav_base_url(&req.url)?;
        let auth = AuthContext::new(req.username.as_deref(), req.password.as_deref())?;
        let target =
            resolve_remote_target(&base, req.path.as_deref(), req.encrypted.unwrap_or(false))?;

        let mut headers = vec![
            (
                "Accept".to_owned(),
                "application/json, application/octet-stream;q=0.9, */*;q=0.1".to_owned(),
            ),
            ("Cache-Control".to_owned(), "no-cache".to_owned()),
        ];
        auth.apply_header(&mut headers);
        let request = Request::get(target.file_url, headers);

        let reply = self
            .send_with_redirects(request, &auth, cancel, true)
            .await?;
        if let Some(len) = reply
            .header("content-length")
            .and_then(|v| v.trim().parse::<usize>().ok())
            && len > MAX_ENVELOPE_BYTES
        {
            return Err(WebdavError::PayloadTooLarge);
        }

        match reply.status {
            404 => Ok(WebdavPullResult {
                exists: false,
                content: None,
                etag: None,
            }),
            200 => {
                if reply.body.len() > MAX_ENVELOPE_BYTES {
                    return Err(WebdavError::PayloadTooLarge);
                }
                let etag = extract_etag(&reply);
                let content =
                    String::from_utf8(reply.body).map_err(|_| WebdavError::InvalidUtf8)?;
                Ok(WebdavPullResult {
                    exists: true,
                    content: Some(content),
                    etag,
                })
            }
            status => Err(map_http_status(status)),
        }
    }

    /// Uploads a backup file via `MKCOL` (parent collection creation as needed) + `PUT` with
    /// optional `If-Match` precondition; returns `conflict: true` on HTTP 412.
    pub async fn push(
        &self,
        req: &WebdavPushRequest,
        cancel: &CancelToken,
    ) -> Result<WebdavPushResult, WebdavError> {
        if cancel.is_cancelled() {
            return Err(WebdavError::Cancelled);
        }
        if req.content.len() > MAX_ENVELOPE_BYTES {
            return Err(WebdavError::PayloadTooLarge);
        }
        let base = normalize_webdav_base_url(&req.url)?;
        let auth = AuthContext::new(req.username.as_deref(), req.password.as_deref())?;
        let target =
            resolve_remote_target(&base, req.path.as_deref(), req.encrypted.unwrap_or(false))?;
        let if_match = normalize_if_match(req.expected_etag.as_deref())?;

        // Ensure every explicit relative parent directory exists before PUT.
        for (idx, collection_url) in target.parent_collections.iter().enumerate() {
            let status = self.mkcol(collection_url, &auth, cancel).await?;
            if status == 409
                && idx == 0
                && let Some(base_col) = &target.base_collection
            {
                let base_status = self.mkcol(base_col, &auth, cancel).await?;
                check_mkcol_status(base_status)?;
                let retry_status = self.mkcol(collection_url, &auth, cancel).await?;
                check_mkcol_status(retry_status)?;
            } else {
                check_mkcol_status(status)?;
            }
        }

        let mut reply = self
            .send_put(
                &target.file_url,
                &req.content,
                if_match.as_deref(),
                &auth,
                cancel,
            )
            .await?;

        // When no relative subdirectory was given and the server reports a missing parent
        // collection (409/404), create the non-root base collection once and retry PUT.
        if target.parent_collections.is_empty()
            && matches!(reply.status, 404 | 409)
            && let Some(base_col) = &target.base_collection
        {
            let mkcol_status = self.mkcol(base_col, &auth, cancel).await?;
            check_mkcol_status(mkcol_status)?;
            reply = self
                .send_put(
                    &target.file_url,
                    &req.content,
                    if_match.as_deref(),
                    &auth,
                    cancel,
                )
                .await?;
        }

        match reply.status {
            200 | 201 | 204 => Ok(WebdavPushResult {
                conflict: false,
                etag: extract_etag(&reply),
            }),
            412 => Ok(WebdavPushResult {
                conflict: true,
                etag: None,
            }),
            status => Err(map_http_status(status)),
        }
    }

    async fn mkcol(
        &self,
        collection_url: &str,
        auth: &AuthContext,
        cancel: &CancelToken,
    ) -> Result<u16, WebdavError> {
        let mut headers = Vec::new();
        auth.apply_header(&mut headers);
        let request = Request {
            method: "MKCOL".to_owned(),
            url: collection_url.to_owned(),
            headers,
            body: None,
        };
        // Do not follow 301 on MKCOL: servers commonly return 301/405 for existing collections.
        let reply = self
            .send_with_redirects(request, auth, cancel, false)
            .await?;
        Ok(reply.status)
    }

    async fn send_put(
        &self,
        file_url: &str,
        content: &str,
        if_match: Option<&str>,
        auth: &AuthContext,
        cancel: &CancelToken,
    ) -> Result<Reply, WebdavError> {
        let mut headers = vec![(
            "Content-Type".to_owned(),
            "application/json; charset=utf-8".to_owned(),
        )];
        auth.apply_header(&mut headers);
        if let Some(etag) = if_match {
            headers.push(("If-Match".to_owned(), etag.to_owned()));
        }
        let request = Request {
            method: "PUT".to_owned(),
            url: file_url.to_owned(),
            headers,
            body: Some(content.as_bytes().to_vec()),
        };
        self.send_with_redirects(request, auth, cancel, true).await
    }

    async fn send_with_redirects(
        &self,
        mut request: Request,
        auth: &AuthContext,
        cancel: &CancelToken,
        follow_redirects: bool,
    ) -> Result<Reply, WebdavError> {
        let deadline = Instant::now() + self.timeout;
        let max_hops = if follow_redirects { MAX_REDIRECTS } else { 0 };

        for _ in 0..=max_hops {
            if cancel.is_cancelled() {
                return Err(WebdavError::Cancelled);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(WebdavError::Timeout);
            }

            let reply = race_fetch(self.fetcher.send(request.clone()), cancel, remaining)
                .await
                .map_err(|stop| match stop {
                    RaceStop::Cancelled => WebdavError::Cancelled,
                    RaceStop::Timeout => WebdavError::Timeout,
                    RaceStop::Http(HttpError::Timeout) => WebdavError::Timeout,
                    RaceStop::Http(HttpError::Network(msg)) => {
                        WebdavError::Network(auth.sanitize(&msg))
                    }
                })?;

            if !follow_redirects {
                return Ok(reply);
            }

            let Some(location) = reply
                .header("location")
                .filter(|_| matches!(reply.status, 301 | 302 | 303 | 307 | 308))
            else {
                return Ok(reply);
            };
            // Only follow 303 on GET; preserve method/body on 301/302/307/308 for WebDAV endpoints.
            if reply.status == 303 && !request.method.eq_ignore_ascii_case("GET") {
                return Ok(reply);
            }
            if location.chars().any(char::is_control) {
                return Err(WebdavError::BadRedirect);
            }

            let current = Url::parse(&request.url).map_err(|_| WebdavError::BadRedirect)?;
            let mut next = current
                .join(location.trim())
                .map_err(|_| WebdavError::BadRedirect)?;
            if !matches!(next.scheme(), "http" | "https")
                || next.host_str().is_none()
                || !next.username().is_empty()
                || next.password().is_some()
            {
                return Err(WebdavError::BadRedirect);
            }
            next.set_fragment(None);

            // Never leak Basic credentials across origin boundaries.
            if current.origin() != next.origin() {
                request
                    .headers
                    .retain(|(name, _)| !name.eq_ignore_ascii_case("authorization"));
            }
            request.url = next.into();
        }

        Err(WebdavError::TooManyRedirects)
    }
}

/// Validates and sanitizes a single export filename, strictly preventing path traversal.
pub fn sanitize_export_filename(raw: &str) -> Result<String, BackupExportError> {
    if raw.chars().any(char::is_control) {
        return Err(BackupExportError::InvalidFilename);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_FILENAME_BYTES
        || trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.ends_with(' ')
        || trimmed.contains("..")
        || trimmed.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
    {
        return Err(BackupExportError::InvalidFilename);
    }

    // Reject Windows reserved DOS device names (case-insensitive, with or without extension).
    let stem = trimmed.split('.').next().unwrap_or(trimmed);
    if is_windows_reserved_name(stem) {
        return Err(BackupExportError::InvalidFilename);
    }

    // Defense-in-depth: confirm std::path sees strictly one normal path component.
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed.to_owned()),
        _ => Err(BackupExportError::InvalidFilename),
    }
}

/// Resolves the desktop OS `Downloads/NTV` directory (falling back to `<data_dir>/exports`).
///
/// `data_dir` must be captured on the NSH engine thread before offloading onto a worker pool.
pub fn resolve_export_dir(data_dir: Option<PathBuf>) -> Result<PathBuf, BackupExportError> {
    resolve_export_dir_with(os_downloads_dir(), data_dir)
}

fn resolve_export_dir_with(
    downloads_dir: Option<PathBuf>,
    data_dir: Option<PathBuf>,
) -> Result<PathBuf, BackupExportError> {
    if let Some(downloads) = downloads_dir.filter(|p| !p.as_os_str().is_empty()) {
        return Ok(downloads.join("NTV"));
    }
    if let Some(data_dir) = data_dir.filter(|p| !p.as_os_str().is_empty()) {
        return Ok(data_dir.join("exports"));
    }
    Err(BackupExportError::NoExportDir)
}

/// Atomically writes `content` to `<dir>/<sanitized filename>` using a same-directory temp file.
pub fn export_local_file_in_dir(
    dir: &Path,
    filename: &str,
    content: &str,
) -> Result<ExportFileResult, BackupExportError> {
    if content.len() > MAX_ENVELOPE_BYTES {
        return Err(BackupExportError::PayloadTooLarge);
    }
    let clean_name = sanitize_export_filename(filename)?;
    fs::create_dir_all(dir).map_err(|e| BackupExportError::Io(e.to_string()))?;

    let target = dir.join(&clean_name);
    if target.parent() != Some(dir) {
        return Err(BackupExportError::InvalidFilename);
    }

    let seq = EXPORT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dir.join(format!(".{clean_name}.{}.{seq}.tmp", std::process::id()));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(BackupExportError::Io(err.to_string()));
    }

    if let Err(err) = rename_atomic(&tmp_path, &target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(BackupExportError::Io(err.to_string()));
    }

    Ok(ExportFileResult {
        path: target.to_string_lossy().into_owned(),
        bytes: content.len() as u64,
    })
}

/// Atomically exports `content` into the OS `Downloads/NTV` directory on desktop hosts.
pub fn export_local_file(
    filename: &str,
    content: &str,
    data_dir: Option<PathBuf>,
) -> Result<ExportFileResult, BackupExportError> {
    let dir = resolve_export_dir(data_dir)?;
    export_local_file_in_dir(&dir, filename, content)
}

#[cfg(target_os = "windows")]
fn os_downloads_dir() -> Option<PathBuf> {
    known_folder_path(&windows_sys::Win32::UI::Shell::FOLDERID_Downloads, 0)
}

#[cfg(target_os = "windows")]
fn known_folder_path(folder_id: &windows_sys::core::GUID, flags: u32) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::{System::Com::CoTaskMemFree, UI::Shell::SHGetKnownFolderPath};

    let mut raw: *mut u16 = std::ptr::null_mut();
    // SAFETY: `folder_id` is a valid GUID reference, `raw` is a valid out-pointer, and any
    // non-null allocation returned by `SHGetKnownFolderPath` is released with `CoTaskMemFree`.
    let hr = unsafe { SHGetKnownFolderPath(folder_id, flags, std::ptr::null_mut(), &mut raw) };
    if raw.is_null() {
        return None;
    }
    let path = if hr >= 0 {
        // SAFETY: On success (`hr >= 0`), `raw` points to a NUL-terminated UTF-16 path string.
        let wide = unsafe {
            let mut len = 0usize;
            while *raw.add(len) != 0 {
                len += 1;
            }
            std::slice::from_raw_parts(raw, len)
        };
        let resolved = PathBuf::from(OsString::from_wide(wide));
        (!resolved.as_os_str().is_empty()).then_some(resolved)
    } else {
        None
    };
    // SAFETY: `raw` is non-null and was allocated by `SHGetKnownFolderPath`.
    unsafe { CoTaskMemFree(raw.cast()) };
    path
}

#[cfg(not(target_os = "windows"))]
fn os_downloads_dir() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_DOWNLOAD_DIR").filter(|v| !v.is_empty()) {
        let path = PathBuf::from(xdg);
        if path.is_absolute() {
            return Some(path);
        }
    }
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(|home| PathBuf::from(home).join("Downloads"))
}

fn check_mkcol_status(status: u16) -> Result<(), WebdavError> {
    // 200/201/204 = created; 301/405 = collection already exists on Apache/Nginx/Nextcloud/AList.
    if matches!(status, 200 | 201 | 204 | 301 | 405) {
        Ok(())
    } else {
        Err(map_http_status(status))
    }
}

fn map_http_status(status: u16) -> WebdavError {
    match status {
        401 => WebdavError::AuthFailed,
        403 => WebdavError::Forbidden,
        404 => WebdavError::NotFound,
        other => WebdavError::HttpStatus(other),
    }
}

fn extract_etag(reply: &Reply) -> Option<String> {
    reply
        .header("etag")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn normalize_if_match(raw: Option<&str>) -> Result<Option<String>, WebdavError> {
    let Some(val) = raw else {
        return Ok(None);
    };
    if val.chars().any(char::is_control) {
        return Err(WebdavError::InvalidEtag);
    }
    let trimmed = val.trim();
    Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
}

fn origin_string(url: &Url) -> String {
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

/// RFC 3986 unreserved-only path-segment encoding (`A-Za-z0-9-._~` left unescaped).
fn encode_path_segment(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        }
    }
    out
}

/// Scrubs credentials, Basic authorization tokens, and embedded URL userinfo from error strings.
pub(crate) fn sanitize_error_reason(
    raw: &str,
    auth_header: Option<&str>,
    password: Option<&str>,
) -> String {
    let mut sanitized = raw.to_owned();
    if let Some(header) = auth_header {
        sanitized = sanitized.replace(header, REDACTED);
        if let Some(token) = header.strip_prefix("Basic ")
            && !token.is_empty()
        {
            sanitized = sanitized.replace(token, REDACTED);
        }
    }
    if let Some(pass) = password
        && pass.len() >= 3
    {
        sanitized = sanitized.replace(pass, REDACTED);
    }
    scrub_url_userinfo(&sanitized)
}

fn scrub_url_userinfo(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = find_next_http_scheme(rest) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let end = after
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
            .unwrap_or(after.len());
        let candidate = &after[..end];
        if let Ok(mut parsed) = Url::parse(candidate)
            && (!parsed.username().is_empty() || parsed.password().is_some())
        {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            out.push_str(parsed.as_str());
        } else {
            out.push_str(candidate);
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn find_next_http_scheme(text: &str) -> Option<usize> {
    let lower = text.to_ascii_lowercase();
    ["https://", "http://"]
        .iter()
        .filter_map(|scheme| lower.find(scheme))
        .min()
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

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        sync::{Arc, Mutex},
    };

    use super::*;
    use crate::{
        infrastructure::script::{FetchFuture, block_on},
        test_support::ScratchDir,
    };

    /// Minimal HTTP/1.1 over loopback TCP [`Fetcher`] for testing custom WebDAV verbs
    /// (`PROPFIND`, `MKCOL`, `GET`, `PUT`) over real sockets without `ureq`'s method filter.
    struct TcpLoopbackFetcher;

    impl Fetcher for TcpLoopbackFetcher {
        fn send(&self, request: Request) -> FetchFuture {
            let (tx, rx) = futures::channel::oneshot::channel();
            std::thread::spawn(move || {
                let res = send_tcp_http1(&request);
                let _ = tx.send(res);
            });
            Box::pin(async move {
                rx.await
                    .map_err(|_| HttpError::Network("loopback fetcher dropped".to_owned()))?
            })
        }
    }

    fn send_tcp_http1(request: &Request) -> Result<Reply, HttpError> {
        let parsed = Url::parse(&request.url)
            .map_err(|e| HttpError::Network(format!("invalid url: {e}")))?;
        let host = parsed
            .host_str()
            .ok_or_else(|| HttpError::Network("missing host".to_owned()))?;
        let port = parsed.port_or_known_default().unwrap_or(80);
        let mut stream = TcpStream::connect((host, port))
            .map_err(|e| HttpError::Network(format!("connect failed: {e}")))?;
        let path = match parsed.query() {
            Some(q) => format!("{}?{q}", parsed.path()),
            None => parsed.path().to_owned(),
        };
        let body = request.body.as_deref().unwrap_or(&[]);
        let mut wire = format!(
            "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
            request.method, path, host, port
        );
        for (k, v) in &request.headers {
            wire.push_str(&format!("{k}: {v}\r\n"));
        }
        wire.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
        stream
            .write_all(wire.as_bytes())
            .and_then(|()| stream.write_all(body))
            .map_err(|e| HttpError::Network(format!("write failed: {e}")))?;

        let mut raw = Vec::new();
        stream
            .read_to_end(&mut raw)
            .map_err(|e| HttpError::Network(format!("read failed: {e}")))?;
        let header_end = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| HttpError::Network("malformed HTTP response".to_owned()))?;
        let head = String::from_utf8_lossy(&raw[..header_end]);
        let mut lines = head.lines();
        let status_line = lines.next().unwrap_or_default();
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .ok_or_else(|| HttpError::Network("missing HTTP status".to_owned()))?;
        let mut headers = Vec::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.push((k.trim().to_ascii_lowercase(), v.trim().to_owned()));
            }
        }
        Ok(Reply {
            status,
            headers,
            body: raw[header_end + 4..].to_vec(),
        })
    }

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

    struct CapturedRequest {
        method: String,
        path: String,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    fn read_http_request(stream: &mut TcpStream) -> CapturedRequest {
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break raw.len();
            }
            raw.extend_from_slice(&buf[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };

        let header_text = String::from_utf8_lossy(&raw[..header_end]);
        let mut lines = header_text.lines();
        let request_line = lines.next().unwrap_or_default();
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or_default().to_owned();
        let path = parts.next().unwrap_or("/").to_owned();

        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }

        let content_len = headers
            .get("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = raw[header_end..].to_vec();
        while body.len() < content_len {
            let n = stream.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break;
            }
            body.extend_from_slice(&buf[..n]);
        }
        body.truncate(content_len);

        CapturedRequest {
            method,
            path,
            headers,
            body,
        }
    }

    fn write_http_response(
        stream: &mut TcpStream,
        status: u16,
        reason: &str,
        headers: &[(&str, &str)],
        body: &[u8],
    ) {
        let mut head = format!("HTTP/1.1 {status} {reason}\r\n");
        for (k, v) in headers {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str(&format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        ));
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(body);
    }

    #[test]
    fn validates_webdav_urls_and_resolves_remote_paths() {
        let base = normalize_webdav_base_url("  https://dav.example.com:443/dav/NTV/  ").unwrap();
        assert_eq!(base.as_str(), "https://dav.example.com/dav/NTV/");

        // LAN/loopback URLs are permitted for self-hosted WebDAV servers.
        assert!(normalize_webdav_base_url("http://192.168.1.10:5244/dav").is_ok());
        assert!(normalize_webdav_base_url("http://127.0.0.1:8080/webdav").is_ok());

        // Reject invalid/unsafe URLs.
        assert_eq!(normalize_webdav_base_url("   "), Err(WebdavError::UrlEmpty));
        assert_eq!(
            normalize_webdav_base_url("ftp://dav.example.com/dav"),
            Err(WebdavError::UrlScheme)
        );
        assert_eq!(
            normalize_webdav_base_url("https://alice:secret@dav.example.com/dav"),
            Err(WebdavError::UrlUserinfo)
        );
        assert_eq!(
            normalize_webdav_base_url("https://dav.example.com/dav\r\nX-Injected: 1"),
            Err(WebdavError::UrlInvalid)
        );
        assert_eq!(
            normalize_webdav_base_url("https://dav.example.com/dav?token=secret"),
            Err(WebdavError::UrlInvalid)
        );

        // Default filenames for plain vs encrypted sync.
        let plain = resolve_remote_target(&base, None, false).unwrap();
        assert_eq!(
            plain.file_url,
            "https://dav.example.com/dav/NTV/ntv-sync.json"
        );
        assert!(plain.parent_collections.is_empty());
        assert_eq!(
            plain.base_collection.as_deref(),
            Some("https://dav.example.com/dav/NTV/")
        );

        let enc = resolve_remote_target(&base, Some("备份 目录/"), true).unwrap();
        assert_eq!(
            enc.parent_collections,
            vec!["https://dav.example.com/dav/NTV/%E5%A4%87%E4%BB%BD%20%E7%9B%AE%E5%BD%95/"]
        );
        assert_eq!(
            enc.file_url,
            "https://dav.example.com/dav/NTV/%E5%A4%87%E4%BB%BD%20%E7%9B%AE%E5%BD%95/ntv-sync.ntvbak"
        );

        // Reject path traversal & illegal characters.
        for bad in [
            "../escape.json",
            "a/../../b",
            "a\\b.json",
            "a?b=1",
            "a\nb.json",
        ] {
            assert_eq!(
                resolve_remote_target(&base, Some(bad), false),
                Err(WebdavError::InvalidPath),
                "{bad}"
            );
        }
    }

    #[test]
    fn sanitizes_export_filenames_strictly() {
        assert_eq!(
            sanitize_export_filename("ntv-backup-2026-12-11.ntvbak").unwrap(),
            "ntv-backup-2026-12-11.ntvbak"
        );
        assert_eq!(
            sanitize_export_filename("我的备份.json").unwrap(),
            "我的备份.json"
        );

        for bad in [
            "",
            "   ",
            ".",
            "..",
            ".hidden.json",
            "../evil.json",
            "sub/file.json",
            "sub\\file.json",
            "C:evil.json",
            "foo..bar.json",
            "trailing.",
            "bad:name.json",
            "bad*name.json",
            "bad\0name.json",
            "CON",
            "con.json",
            "NUL.ntvbak",
            "COM1.json",
            "lpt9.json",
        ] {
            assert_eq!(
                sanitize_export_filename(bad),
                Err(BackupExportError::InvalidFilename),
                "expected rejection for {bad:?}"
            );
        }
        assert_eq!(
            sanitize_export_filename(&"a".repeat(MAX_FILENAME_BYTES + 1)),
            Err(BackupExportError::InvalidFilename)
        );
    }

    #[test]
    fn network_errors_never_leak_passwords_or_basic_tokens() {
        let secret_pass = "UltraSecretPass!99";
        let expected_b64 = BASE64.encode(format!("alice:{secret_pass}").as_bytes());
        let expected_b64_clone = expected_b64.clone();
        let fetcher = MockFetcher::new(move |_| {
            let msg = format!(
                "connect failed using Basic {expected_b64_clone} pass={secret_pass} https://alice:{secret_pass}@dav.example/x"
            );
            Box::pin(async move { Err(HttpError::Network(msg)) })
        });
        let client = WebdavClient::new(fetcher);
        let cancel = CancelToken::default();

        let res = block_on(client.test_connection(
            &WebdavConfig {
                url: "https://dav.example/dav".to_owned(),
                username: Some("alice".to_owned()),
                password: Some(secret_pass.to_owned()),
            },
            &cancel,
        ))
        .unwrap();
        assert!(!res.ok);
        let err_text = res.error.unwrap();
        assert!(
            !err_text.contains(secret_pass),
            "leaked password: {err_text}"
        );
        assert!(
            !err_text.contains(&expected_b64),
            "leaked basic token: {err_text}"
        );
    }

    #[test]
    fn local_mock_webdav_server_covers_propfind_get_mkcol_put_and_if_match() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let expected_auth = format!("Basic {}", BASE64.encode(b"alice:s3cr3t"));

        #[derive(Default)]
        struct ServerState {
            collections: Vec<String>,
            file_body: Option<Vec<u8>>,
            etag: Option<String>,
            version: u32,
            methods_seen: Vec<(String, String)>,
        }
        let state = Arc::new(Mutex::new(ServerState::default()));
        let state_ref = state.clone();
        let expected_auth_srv = expected_auth.clone();

        // Expect 8 HTTP exchanges across the full test sequence below.
        let server = std::thread::spawn(move || {
            for _ in 0..8 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let req = read_http_request(&mut stream);
                let auth_ok = req
                    .headers
                    .get("authorization")
                    .is_some_and(|v| v == &expected_auth_srv);
                if !auth_ok {
                    write_http_response(
                        &mut stream,
                        401,
                        "Unauthorized",
                        &[("WWW-Authenticate", "Basic realm=\"NTV\"")],
                        b"unauthorized",
                    );
                    continue;
                }

                let mut st = state_ref.lock().unwrap();
                st.methods_seen.push((req.method.clone(), req.path.clone()));
                match req.method.as_str() {
                    "PROPFIND" => {
                        assert_eq!(req.headers.get("depth").map(String::as_str), Some("0"));
                        write_http_response(
                            &mut stream,
                            207,
                            "Multi-Status",
                            &[("Content-Type", "application/xml; charset=utf-8")],
                            b"<?xml version=\"1.0\"?><d:multistatus xmlns:d=\"DAV:\"/>",
                        );
                    }
                    "MKCOL" => {
                        if st.collections.contains(&req.path) {
                            write_http_response(&mut stream, 405, "Method Not Allowed", &[], b"");
                        } else {
                            st.collections.push(req.path);
                            write_http_response(&mut stream, 201, "Created", &[], b"");
                        }
                    }
                    "GET" => match (&st.file_body, &st.etag) {
                        (Some(body), Some(etag)) => {
                            let body = body.clone();
                            let etag = etag.clone();
                            drop(st);
                            write_http_response(
                                &mut stream,
                                200,
                                "OK",
                                &[
                                    ("Content-Type", "application/json"),
                                    ("ETag", etag.as_str()),
                                ],
                                &body,
                            );
                        }
                        _ => {
                            write_http_response(&mut stream, 404, "Not Found", &[], b"not found");
                        }
                    },
                    "PUT" => {
                        if let Some(if_match) = req.headers.get("if-match")
                            && st.etag.as_deref() != Some(if_match.as_str())
                        {
                            write_http_response(
                                &mut stream,
                                412,
                                "Precondition Failed",
                                &[],
                                b"etag mismatch",
                            );
                            continue;
                        }
                        let existed = st.file_body.is_some();
                        st.version += 1;
                        let new_etag = format!("\"v{}\"", st.version);
                        st.file_body = Some(req.body);
                        st.etag = Some(new_etag.clone());
                        drop(st);
                        if existed {
                            write_http_response(
                                &mut stream,
                                204,
                                "No Content",
                                &[("ETag", new_etag.as_str())],
                                b"",
                            );
                        } else {
                            write_http_response(
                                &mut stream,
                                201,
                                "Created",
                                &[("ETag", new_etag.as_str())],
                                b"",
                            );
                        }
                    }
                    _ => write_http_response(&mut stream, 405, "Method Not Allowed", &[], b""),
                }
            }
        });

        let fetcher = Rc::new(TcpLoopbackFetcher);
        let client = WebdavClient::new(fetcher);
        let cancel = CancelToken::default();
        let base_url = format!("http://{addr}/dav");

        // 1. PROPFIND with wrong password -> 401
        let bad_auth = block_on(client.test_connection(
            &WebdavConfig {
                url: base_url.clone(),
                username: Some("alice".to_owned()),
                password: Some("wrong".to_owned()),
            },
            &cancel,
        ))
        .unwrap();
        assert!(!bad_auth.ok, "{bad_auth:?}");
        assert_eq!(bad_auth.status, Some(401), "{bad_auth:?}");
        assert!(bad_auth.error.is_some());

        // 2. PROPFIND with valid credentials -> 207
        let ok_test = block_on(client.test_connection(
            &WebdavConfig {
                url: base_url.clone(),
                username: Some("alice".to_owned()),
                password: Some("s3cr3t".to_owned()),
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(
            ok_test,
            WebdavTestResult {
                ok: true,
                status: Some(207),
                error: None,
            }
        );

        // 3. GET before file exists -> 404 => exists: false
        let missing = block_on(client.pull(
            &WebdavFileRequest {
                url: base_url.clone(),
                username: Some("alice".to_owned()),
                password: Some("s3cr3t".to_owned()),
                path: Some("ntv/ntv-sync.json".to_owned()),
                encrypted: None,
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(
            missing,
            WebdavPullResult {
                exists: false,
                content: None,
                etag: None,
            }
        );

        // 4 + 5. MKCOL /dav/ntv/ (201) + PUT /dav/ntv/ntv-sync.json -> 201 + ETag "v1"
        let first_push = block_on(client.push(
            &WebdavPushRequest {
                url: base_url.clone(),
                username: Some("alice".to_owned()),
                password: Some("s3cr3t".to_owned()),
                path: Some("ntv/ntv-sync.json".to_owned()),
                encrypted: None,
                content: r#"{"version":1,"seq":1}"#.to_owned(),
                expected_etag: None,
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(
            first_push,
            WebdavPushResult {
                conflict: false,
                etag: Some("\"v1\"".to_owned()),
            }
        );

        // 6. GET -> 200 + content + ETag "v1"
        let pulled = block_on(client.pull(
            &WebdavFileRequest {
                url: base_url.clone(),
                username: Some("alice".to_owned()),
                password: Some("s3cr3t".to_owned()),
                path: Some("ntv/ntv-sync.json".to_owned()),
                encrypted: None,
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(
            pulled,
            WebdavPullResult {
                exists: true,
                content: Some(r#"{"version":1,"seq":1}"#.to_owned()),
                etag: Some("\"v1\"".to_owned()),
            }
        );

        // 7 + 8. MKCOL (405 ignored!) + PUT with matching If-Match "v1" -> 204 + ETag "v2"
        let second_push = block_on(client.push(
            &WebdavPushRequest {
                url: base_url.clone(),
                username: Some("alice".to_owned()),
                password: Some("s3cr3t".to_owned()),
                path: Some("ntv/ntv-sync.json".to_owned()),
                encrypted: None,
                content: r#"{"version":1,"seq":2}"#.to_owned(),
                expected_etag: Some("\"v1\"".to_owned()),
            },
            &cancel,
        ))
        .unwrap();
        assert_eq!(
            second_push,
            WebdavPushResult {
                conflict: false,
                etag: Some("\"v2\"".to_owned()),
            }
        );

        server.join().unwrap();
        let st = state.lock().unwrap();
        assert_eq!(st.etag.as_deref(), Some("\"v2\""));
        assert_eq!(
            st.methods_seen[0],
            ("PROPFIND".to_owned(), "/dav".to_owned())
        );
        assert_eq!(
            st.methods_seen[2],
            ("MKCOL".to_owned(), "/dav/ntv/".to_owned())
        );
        assert_eq!(
            st.methods_seen[3],
            ("PUT".to_owned(), "/dav/ntv/ntv-sync.json".to_owned())
        );
    }

    #[test]
    fn webdav_push_returns_conflict_on_412_and_strips_auth_on_cross_origin_redirect() {
        // Real loopback server verifying 412 Precondition Failed -> conflict: true.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let req = read_http_request(&mut stream);
            assert_eq!(req.method, "PUT");
            assert_eq!(
                req.headers.get("if-match").map(String::as_str),
                Some("\"stale-etag\"")
            );
            write_http_response(&mut stream, 412, "Precondition Failed", &[], b"");
        });

        let fetcher = Rc::new(TcpLoopbackFetcher);
        let client = WebdavClient::new(fetcher);
        let conflict = block_on(client.push(
            &WebdavPushRequest {
                url: format!("http://{addr}/dav"),
                username: None,
                password: None,
                path: None,
                encrypted: Some(true),
                content: r#"{"encrypted":true}"#.to_owned(),
                expected_etag: Some("\"stale-etag\"".to_owned()),
            },
            &CancelToken::default(),
        ))
        .unwrap();
        server.join().unwrap();
        assert_eq!(
            conflict,
            WebdavPushResult {
                conflict: true,
                etag: None,
            }
        );

        // Cross-origin redirect strips Authorization header; oversized pull body is rejected.
        let redir_fetcher = MockFetcher::new(|req| {
            if req.url.starts_with("https://a.example/") {
                Box::pin(async {
                    Ok(Reply {
                        status: 302,
                        headers: vec![(
                            "location".to_owned(),
                            "https://b.example/ntv-sync.json".to_owned(),
                        )],
                        body: Vec::new(),
                    })
                })
            } else {
                assert!(
                    !req.headers
                        .iter()
                        .any(|(k, _)| k.eq_ignore_ascii_case("authorization")),
                    "cross-origin redirect leaked Authorization header"
                );
                Box::pin(async {
                    Ok(Reply {
                        status: 200,
                        headers: vec![("etag".to_owned(), "\"e9\"".to_owned())],
                        body: b"{}".to_vec(),
                    })
                })
            }
        });
        let client_r = WebdavClient::new(redir_fetcher);
        let pulled = block_on(client_r.pull(
            &WebdavFileRequest {
                url: "https://a.example/dav".to_owned(),
                username: Some("u".to_owned()),
                password: Some("p".to_owned()),
                path: None,
                encrypted: None,
            },
            &CancelToken::default(),
        ))
        .unwrap();
        assert!(pulled.exists);
        assert_eq!(pulled.etag.as_deref(), Some("\"e9\""));

        // Oversized response rejected via Content-Length.
        let big_fetcher = MockFetcher::new(|_| {
            Box::pin(async {
                Ok(Reply {
                    status: 200,
                    headers: vec![(
                        "content-length".to_owned(),
                        (MAX_ENVELOPE_BYTES + 1).to_string(),
                    )],
                    body: Vec::new(),
                })
            })
        });
        let err = block_on(WebdavClient::new(big_fetcher).pull(
            &WebdavFileRequest {
                url: "https://dav.example/dav".to_owned(),
                username: None,
                password: None,
                path: None,
                encrypted: None,
            },
            &CancelToken::default(),
        ))
        .unwrap_err();
        assert_eq!(err, WebdavError::PayloadTooLarge);
    }

    #[test]
    fn webdav_base_collection_mkcol_fallback_and_cancellation() {
        let calls = Rc::new(std::cell::RefCell::new(Vec::<String>::new()));
        let calls_ref = calls.clone();
        let fallback_fetcher = MockFetcher::new(move |req| {
            let mut log = calls_ref.borrow_mut();
            log.push(format!("{} {}", req.method, req.url));
            let count = log.len();
            drop(log);
            let reply = match count {
                1 => Reply {
                    status: 409,
                    headers: Vec::new(),
                    body: Vec::new(),
                },
                2 => Reply {
                    status: 201,
                    headers: Vec::new(),
                    body: Vec::new(),
                },
                _ => Reply {
                    status: 201,
                    headers: vec![("etag".to_owned(), "\"created\"".to_owned())],
                    body: Vec::new(),
                },
            };
            Box::pin(async move { Ok(reply) })
        });
        let pushed = block_on(WebdavClient::new(fallback_fetcher).push(
            &WebdavPushRequest {
                url: "https://dav.example/dav/NTV".to_owned(),
                username: None,
                password: None,
                path: None,
                encrypted: None,
                content: "{}".to_owned(),
                expected_etag: None,
            },
            &CancelToken::default(),
        ))
        .unwrap();
        assert!(!pushed.conflict);
        assert_eq!(pushed.etag.as_deref(), Some("\"created\""));
        assert_eq!(
            *calls.borrow(),
            vec![
                "PUT https://dav.example/dav/NTV/ntv-sync.json",
                "MKCOL https://dav.example/dav/NTV/",
                "PUT https://dav.example/dav/NTV/ntv-sync.json",
            ]
        );

        // Cooperative cancellation aborts hanging request promptly.
        let hanging = MockFetcher::new(|_| Box::pin(std::future::pending()));
        let cancel = CancelToken::default();
        let trigger = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(25));
            trigger.cancel();
        });
        let err = block_on(
            WebdavClient::with_timeout(hanging, Duration::from_secs(5)).pull(
                &WebdavFileRequest {
                    url: "https://dav.example/dav".to_owned(),
                    username: None,
                    password: None,
                    path: None,
                    encrypted: None,
                },
                &cancel,
            ),
        )
        .unwrap_err();
        assert_eq!(err, WebdavError::Cancelled);

        // PROPFIND accepts 200 and cleanly distinguishes 403 and 404.
        for (status, expected_ok) in [(200u16, true), (403, false), (404, false)] {
            let f = MockFetcher::new(move |_| {
                Box::pin(async move {
                    Ok(Reply {
                        status,
                        headers: Vec::new(),
                        body: Vec::new(),
                    })
                })
            });
            let res = block_on(WebdavClient::new(f).test_connection(
                &WebdavConfig {
                    url: "https://dav.example/dav".to_owned(),
                    username: None,
                    password: None,
                },
                &CancelToken::default(),
            ))
            .unwrap();
            assert_eq!(res.ok, expected_ok);
            assert_eq!(res.status, Some(u32::from(status)));
            assert_eq!(res.error.is_none(), expected_ok);
        }

        // MKCOL returning 301 is treated as collection-ready and proceeds to PUT.
        let mkcol_301 = MockFetcher::new(|req| {
            let reply = if req.method == "MKCOL" {
                Reply {
                    status: 301,
                    headers: vec![(
                        "location".to_owned(),
                        "https://dav.example/dav/sub/".to_owned(),
                    )],
                    body: Vec::new(),
                }
            } else {
                Reply {
                    status: 200,
                    headers: vec![("etag".to_owned(), "\"ok301\"".to_owned())],
                    body: Vec::new(),
                }
            };
            Box::pin(async move { Ok(reply) })
        });
        let pushed = block_on(WebdavClient::new(mkcol_301).push(
            &WebdavPushRequest {
                url: "https://dav.example/dav".to_owned(),
                username: None,
                password: None,
                path: Some("sub/ntv-sync.json".to_owned()),
                encrypted: None,
                content: "{}".to_owned(),
                expected_etag: None,
            },
            &CancelToken::default(),
        ))
        .unwrap();
        assert!(!pushed.conflict);
        assert_eq!(pushed.etag.as_deref(), Some("\"ok301\""));
    }

    #[test]
    fn export_local_file_writes_atomically_and_rejects_traversal() {
        let dir = ScratchDir::empty("backup-export");
        let first =
            export_local_file_in_dir(dir.path(), "ntv-backup.ntvbak", r#"{"v":1}"#).unwrap();
        assert_eq!(first.bytes, 7);
        assert_eq!(fs::read_to_string(&first.path).unwrap(), r#"{"v":1}"#);

        // Overwrite atomically with new content and verify zero leftover .tmp files.
        let second =
            export_local_file_in_dir(dir.path(), "ntv-backup.ntvbak", r#"{"v":2,"ok":true}"#)
                .unwrap();
        assert_eq!(second.path, first.path);
        assert_eq!(second.bytes, 17);
        assert_eq!(
            fs::read_to_string(&second.path).unwrap(),
            r#"{"v":2,"ok":true}"#
        );

        let entries: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["ntv-backup.ntvbak"]);

        // Reject traversal and oversized payloads.
        assert_eq!(
            export_local_file_in_dir(dir.path(), "../escape.json", "{}"),
            Err(BackupExportError::InvalidFilename)
        );
        let oversized = "x".repeat(MAX_ENVELOPE_BYTES + 1);
        assert_eq!(
            export_local_file_in_dir(dir.path(), "big.json", &oversized),
            Err(BackupExportError::PayloadTooLarge)
        );
    }

    #[test]
    fn resolve_export_dir_falls_back_to_captured_data_dir_and_uses_known_folder_on_windows() {
        assert_eq!(
            resolve_export_dir_with(
                Some(PathBuf::from("D:/Downloads")),
                Some(PathBuf::from("C:/AppData"))
            ),
            Ok(PathBuf::from("D:/Downloads").join("NTV"))
        );
        assert_eq!(
            resolve_export_dir_with(None, Some(PathBuf::from("C:/AppData"))),
            Ok(PathBuf::from("C:/AppData").join("exports"))
        );
        assert_eq!(
            resolve_export_dir_with(None, Some(PathBuf::new())),
            Err(BackupExportError::NoExportDir)
        );
        assert_eq!(
            resolve_export_dir_with(None, None),
            Err(BackupExportError::NoExportDir)
        );

        #[cfg(target_os = "windows")]
        {
            // Exercise the Win32 SHGetKnownFolderPath + UTF-16 + CoTaskMemFree path with
            // KF_FLAG_DONT_VERIFY so hosts whose Downloads folder points to an unmounted drive
            // still verify the FFI wrapper; production os_downloads_dir() verifies reachability
            // (flags = 0) and gracefully falls back to data_dir/exports when unreachable.
            let configured = known_folder_path(
                &windows_sys::Win32::UI::Shell::FOLDERID_Downloads,
                windows_sys::Win32::UI::Shell::KF_FLAG_DONT_VERIFY as u32,
            )
            .expect("SHGetKnownFolderPath(FOLDERID_Downloads, KF_FLAG_DONT_VERIFY)");
            assert!(
                configured.is_absolute(),
                "expected absolute path: {configured:?}"
            );
            if let Some(verified) = os_downloads_dir() {
                assert_eq!(verified, configured);
            }
        }
    }
}
