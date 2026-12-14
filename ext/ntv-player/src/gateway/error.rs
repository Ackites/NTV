//! Gateway errors and structured playback error classification.
//!
//! Error JSON emitted by [`UpstreamError::to_error_json`] matches the exact schema consumed by
//! [`crate::mpv::errors::build_error_payload`] and `lib/playback-error.ts` (`code`, `message`,
//! plus optional HTTP `status` or localized `reason` for SMB errors).

use std::fmt;

use ntv_smb::SmbError;

/// Errors returned synchronously when opening a gateway session or starting the loopback server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GatewayError {
    /// The episode URL, stream kind, or SMB credentials are invalid.
    InvalidMedia(String),
    /// Binding the `127.0.0.1:0` loopback listener failed.
    BindFailed(String),
    /// Initializing the background Tokio runtime or HTTP client failed.
    RuntimeInit(String),
    /// Generating a cryptographically secure session token failed.
    TokenGeneration(String),
}

impl fmt::Display for GatewayError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidMedia(msg) => write!(f, "invalid gateway media: {msg}"),
            Self::BindFailed(msg) => write!(f, "failed to bind loopback gateway: {msg}"),
            Self::RuntimeInit(msg) => write!(f, "failed to initialize gateway runtime: {msg}"),
            Self::TokenGeneration(msg) => write!(f, "failed to generate gateway token: {msg}"),
        }
    }
}

impl std::error::Error for GatewayError {}

/// Errors produced while fetching upstream HTTP(S) manifests/segments or reading SMB files.
#[derive(Debug)]
pub(crate) enum UpstreamError {
    /// Upstream returned a non-2xx HTTP status (excluding `416`, which maps to [`Self::RangeNotSatisfiable`]).
    HttpStatus(u16),
    /// Upstream returned `416 Range Not Satisfiable` with an optional total entity length.
    RangeNotSatisfiable { total: Option<u64> },
    /// Connect or read timed out.
    Timeout(String),
    /// DNS resolution, TCP connect, TLS handshake, connection reset, or premature I/O failure.
    Network(String),
    /// Playlist or manifest exceeded the memory safety limit.
    ManifestTooLarge(usize),
    /// Opening or reading an SMB2/3 file failed.
    Smb(SmbError),
    /// The request was aborted because the session closed or the client disconnected.
    Cancelled,
}

impl UpstreamError {
    /// Returns whether this error is safe to retry before response headers are sent.
    ///
    /// Matches Android `LocalMediaProxy.isTransientUpstreamError`: 5xx HTTP responses, timeouts,
    /// connection resets/network errors, and retryable SMB disconnects retry; 4xx (including 404
    /// and 416), oversized manifests, non-retryable SMB errors, and cancellations fail fast.
    pub(crate) fn is_transient(&self) -> bool {
        match self {
            Self::HttpStatus(code) => (500..=599).contains(code),
            Self::Timeout(_) | Self::Network(_) => true,
            Self::Smb(err) => err.retryable(),
            Self::RangeNotSatisfiable { .. } | Self::ManifestTooLarge(_) | Self::Cancelled => false,
        }
    }

    /// HTTP status line returned to the loopback client when this error occurs before headers are sent.
    pub(crate) fn loopback_http_status(&self) -> (u16, &'static str) {
        match self {
            Self::Smb(SmbError::NotFound) => (404, "Not Found"),
            Self::Smb(SmbError::Login | SmbError::Denied) => (403, "Forbidden"),
            Self::Smb(SmbError::Address(_) | SmbError::WrongKind(_)) => (400, "Bad Request"),
            _ => (502, "Bad Gateway"),
        }
    }

    /// Formats this error as the JSON payload expected by `mpv/errors.rs` / `lib/playback-error.ts`.
    ///
    /// Returns `None` for [`Self::Cancelled`], which is a normal seek/stop teardown rather than a failure.
    pub(crate) fn to_error_json(&self) -> Option<String> {
        let value = match self {
            Self::Cancelled => return None,
            Self::HttpStatus(status) => serde_json::json!({
                "code": "ERROR_CODE_IO_BAD_HTTP_STATUS",
                "status": status,
                "message": format!("HTTP {status}"),
            }),
            Self::RangeNotSatisfiable { .. } => serde_json::json!({
                "code": "ERROR_CODE_IO_BAD_HTTP_STATUS",
                "status": 416,
                "message": "HTTP 416",
            }),
            Self::Timeout(msg) => serde_json::json!({
                "code": "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT",
                "message": msg,
            }),
            Self::Network(msg) => serde_json::json!({
                "code": "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
                "message": msg,
            }),
            Self::ManifestTooLarge(limit) => serde_json::json!({
                "code": "ERROR_CODE_PARSING_MANIFEST_MALFORMED",
                "message": format!("manifest exceeded {limit} bytes"),
            }),
            Self::Smb(err) => {
                let reason = err.to_string();
                serde_json::json!({
                    "code": "ERROR_CODE_IO_UNSPECIFIED",
                    "reason": reason,
                    "message": reason,
                })
            }
        };
        Some(value.to_string())
    }
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::HttpStatus(code) => write!(f, "upstream HTTP {code}"),
            Self::RangeNotSatisfiable { total: Some(t) } => {
                write!(f, "range not satisfiable (total {t})")
            }
            Self::RangeNotSatisfiable { total: None } => write!(f, "range not satisfiable"),
            Self::Timeout(msg) => write!(f, "upstream timeout: {msg}"),
            Self::Network(msg) => write!(f, "upstream network error: {msg}"),
            Self::ManifestTooLarge(limit) => write!(f, "manifest exceeded {limit} bytes"),
            Self::Smb(err) => write!(f, "SMB error: {err}"),
            Self::Cancelled => write!(f, "cancelled"),
        }
    }
}

impl std::error::Error for UpstreamError {}
