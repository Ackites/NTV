//! Domain configuration, API DTOs, validation, and TLS crypto provider guard.

use std::{num::NonZeroU32, path::PathBuf};

use librqbit::limits::LimitsConfig;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::i18n::tr;

/// Default disk cache budget: 2 GiB.
pub const DEFAULT_CACHE_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Default upload rate cap in KiB/s (512 KiB/s).
pub const DEFAULT_MAX_UPLOAD_KBPS: u32 = 512;
/// Default maximum concurrent peers per torrent.
pub const DEFAULT_PEER_LIMIT: u32 = 48;
/// Minimum positive upload rate cap in bytes/sec (16 KiB/s = one BitTorrent chunk) so
/// `librqbit`'s `governor` token bucket always has enough burst capacity for a chunk.
pub(crate) const MIN_UPLOAD_BPS: u32 = 16 * 1024;

/// Installs `rustls`'s `ring` default [`rustls::crypto::CryptoProvider`] idempotently.
///
/// `librqbit` enables `aws-lc-rs` alongside NSH's `ring`, causing `rustls 0.23` to panic
/// unless a process-wide default provider is explicitly installed before creating any
/// `librqbit::Session` or `reqwest::Client`.
pub fn ensure_rustls_crypto_provider() {
    // NSH's host stack uses `rustls` with `ring`; pinning `ring` as the process-wide default
    // avoids panics when `librqbit` also links `aws-lc-rs`.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Streaming backend mode for torrent playback.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TorrentMode {
    /// Embedded `librqbit` P2P engine + local loopback HTTP Range server.
    #[default]
    Embedded,
    /// External Stremio Streaming Server over HTTP(S).
    External,
}

/// Live lifecycle state of a torrent stream handle.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TorrentState {
    /// Resolving magnet metadata or connecting to initial peers.
    #[default]
    Resolving,
    /// Metadata resolved; buffering initial pieces before steady playback.
    Buffering,
    /// Actively streaming pieces (or completely cached on disk).
    Streaming,
    /// Torrent transfer is paused.
    Paused,
    /// Unrecoverable error on this torrent handle.
    Error,
}

/// Runtime configuration for the P2P engine and external streaming server.
#[derive(Debug, Clone, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TorrentConfig {
    /// Directory where embedded torrent pieces are cached. Empty uses the app cache directory
    /// (`nsh_core::cache_dir()`, falling back to `nsh_core::data_dir()`).
    #[prop(default)]
    pub cache_dir: String,
    /// Maximum on-disk cache size in bytes before LRU eviction removes inactive torrents (default 2 GiB).
    #[prop(default = DEFAULT_CACHE_MAX_BYTES)]
    pub cache_max_bytes: u64,
    /// Maximum upload speed in KiB/s (default 512; 0 disables upload throttling).
    #[prop(default = DEFAULT_MAX_UPLOAD_KBPS)]
    pub max_upload_kbps: u32,
    /// Enables BitTorrent DHT peer discovery (default true).
    #[prop(default = true)]
    pub dht_enabled: bool,
    /// Enables uTP transport alongside TCP (default false).
    #[prop(default = false)]
    pub utp_enabled: bool,
    /// Maximum concurrent peers per torrent (default 48).
    #[prop(default = DEFAULT_PEER_LIMIT)]
    pub peer_limit: u32,
    /// Optional default external Stremio Streaming Server base URL (e.g. `http://127.0.0.1:11470`).
    pub external_server_url: Option<String>,
}

impl Default for TorrentConfig {
    fn default() -> Self {
        Self {
            cache_dir: String::new(),
            cache_max_bytes: DEFAULT_CACHE_MAX_BYTES,
            max_upload_kbps: DEFAULT_MAX_UPLOAD_KBPS,
            dht_enabled: true,
            utp_enabled: false,
            peer_limit: DEFAULT_PEER_LIMIT,
            external_server_url: None,
        }
    }
}

impl TorrentConfig {
    /// Validates and normalizes configuration fields before persisting in memory.
    pub fn validate_and_normalize(mut self) -> Result<Self, String> {
        self.cache_dir = self.cache_dir.trim().to_owned();
        if self.peer_limit == 0 {
            self.peer_limit = DEFAULT_PEER_LIMIT;
        }
        self.external_server_url = match self.external_server_url {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    let normalized = normalize_http_base_url(trimmed)?;
                    Some(normalized.as_str().trim_end_matches('/').to_owned())
                }
            }
            None => None,
        };
        Ok(self)
    }

    /// Converts `max_upload_kbps` to `librqbit`'s per-second byte limit.
    ///
    /// `0` maps to `None` (no upload rate limit). Positive values are clamped to at least
    /// [`MIN_UPLOAD_BPS`] (16 KiB/s) to satisfy `librqbit`'s chunk-sized token bucket.
    pub fn upload_limit_bps(&self) -> Option<NonZeroU32> {
        if self.max_upload_kbps == 0 {
            return None;
        }
        let bps = self
            .max_upload_kbps
            .saturating_mul(1024)
            .max(MIN_UPLOAD_BPS);
        NonZeroU32::new(bps)
    }

    /// Builds `librqbit`'s [`LimitsConfig`] from this configuration.
    pub fn limits_config(&self) -> LimitsConfig {
        LimitsConfig {
            upload_bps: self.upload_limit_bps(),
            download_bps: None,
        }
    }
}

/// Resolves the on-disk torrent cache root from explicit settings and engine-supplied app dirs.
///
/// Priority:
/// 1. Non-empty explicit `configured` path.
/// 2. `<cache_dir>/torrent-cache` (`%LOCALAPPDATA%` on Windows, `cacheDir` on Android).
/// 3. `<data_dir>/torrent-cache` fallback when no cache directory is configured.
/// 4. `<temp_dir>/ntv-torrent-cache` fallback for headless tests without NSH app dirs.
pub fn resolve_cache_dir_with(
    configured: &str,
    cache_dir: Option<PathBuf>,
    data_dir: Option<PathBuf>,
) -> PathBuf {
    let trimmed = configured.trim();
    if !trimmed.is_empty() {
        return PathBuf::from(trimmed);
    }
    if let Some(dir) = cache_dir.filter(|d| !d.as_os_str().is_empty()) {
        return dir.join("torrent-cache");
    }
    if let Some(dir) = data_dir.filter(|d| !d.as_os_str().is_empty()) {
        return dir.join("torrent-cache");
    }
    std::env::temp_dir().join("ntv-torrent-cache")
}

/// Validated [`TorrentConfig`] paired with its engine-thread-resolved on-disk cache root.
///
/// `nsh_core::cache_dir()` and `nsh_core::data_dir()` are thread-local to the NSH engine thread
/// and return `None` on Tokio worker threads. Resolving the path once into this type guarantees
/// every Tokio task and cache query uses the exact same directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTorrentConfig {
    pub config: TorrentConfig,
    pub cache_dir: PathBuf,
}

impl ResolvedTorrentConfig {
    /// Resolves `config`'s cache directory on the current (NSH engine) thread.
    pub fn resolve(config: TorrentConfig) -> Self {
        Self::with_dirs(config, nsh_core::cache_dir(), nsh_core::data_dir())
    }

    /// Resolves `config`'s cache directory from explicit host directories.
    pub fn with_dirs(
        config: TorrentConfig,
        cache_dir: Option<PathBuf>,
        data_dir: Option<PathBuf>,
    ) -> Self {
        let resolved = resolve_cache_dir_with(&config.cache_dir, cache_dir, data_dir);
        Self {
            config,
            cache_dir: resolved,
        }
    }

    /// Returns true if switching from `self` to `next` requires rebuilding the `librqbit::Session`.
    pub fn session_needs_restart(&self, next: &Self) -> bool {
        self.cache_dir != next.cache_dir
            || self.config.dht_enabled != next.config.dht_enabled
            || self.config.utp_enabled != next.config.utp_enabled
    }
}

/// Request payload for `Torrent.startStream`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StartStreamRequest {
    /// Streaming backend (`"embedded"` or `"external"`).
    pub mode: TorrentMode,
    /// 40-character hexadecimal BTv1 infoHash (or `magnet:` URI; optional when `torrent_bytes_base64` is provided).
    pub info_hash: String,
    /// Optional 0-based file index inside the torrent; omitted auto-selects the main video file.
    pub file_idx: Option<u32>,
    /// Optional Stremio stream sources (`tracker:...`, `dht:...`).
    #[prop(default)]
    pub sources: Vec<String>,
    /// Optional filename hint (from `behaviorHints.filename`) used when `file_idx` is omitted.
    pub filename: Option<String>,
    /// Optional override for the external Stremio Streaming Server base URL.
    pub external_server_url: Option<String>,
    /// Optional base64-encoded `.torrent` file bytes for instant offline metadata loading.
    pub torrent_bytes_base64: Option<String>,
}

/// File entry inside an inspected torrent or magnet link.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TorrentFileItem {
    /// 0-based file index inside the torrent (matches `StartStreamRequest.file_idx`).
    pub idx: u32,
    /// Relative path inside the torrent using `/` separators.
    pub path: String,
    /// File basename.
    pub name: String,
    /// File size in bytes.
    pub size: u64,
    /// Whether the file has a recognized playable video or disc extension.
    pub is_video: bool,
}

/// Metadata snapshot returned by `Torrent.inspectMagnet`, `Torrent.inspectTorrentBytes`,
/// and `Torrent.inspectTorrentPath`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TorrentInspection {
    /// Normalized 40-character lowercase hexadecimal BTv1 infoHash.
    pub info_hash: String,
    /// Torrent display name.
    pub name: String,
    /// Extracted Stremio-style sources (`tracker:...`, `dht:...`).
    pub sources: Vec<String>,
    /// Non-padding files inside the torrent with their real 0-based indices.
    pub files: Vec<TorrentFileItem>,
    /// Recommended default 0-based file index (respecting BEP 53 `so`, else largest video file).
    pub default_file_idx: Option<u32>,
    /// Whether BEP 27 `private = 1` is set on the torrent.
    pub is_private: bool,
}

/// Active stream handle returned by `Torrent.startStream`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHandle {
    /// Opaque handle identifier passed to `stats`, `pause`, `resume`, and `stop`.
    pub handle_id: String,
    /// HTTP(S) playback URL (loopback Range server or external Stremio server).
    pub url: String,
    /// Selected 0-based file index inside the torrent.
    pub file_idx: u32,
    /// Selected file basename.
    pub file_name: String,
    /// Selected file size in bytes (0 when unknown on an external server).
    pub file_size: u64,
    /// Backend mode serving this handle.
    pub mode: TorrentMode,
}

/// Live transfer telemetry snapshot returned by `Torrent.stats`.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TorrentStats {
    /// Current stream lifecycle state.
    pub state: TorrentState,
    /// Completion fraction of the selected file in `0.0..=1.0`.
    pub progress: f64,
    /// Current download throughput in bytes/sec.
    pub download_bytes_per_sec: u64,
    /// Current upload throughput in bytes/sec.
    pub upload_bytes_per_sec: u64,
    /// Connected live peers.
    pub peers_live: u32,
    /// Total discovered peers in swarm.
    pub peers_total: u32,
    /// Total byte size of the selected file.
    pub total_bytes: u64,
    /// Downloaded bytes of the selected file.
    pub downloaded_bytes: u64,
    /// Selected 0-based file index.
    pub file_idx: u32,
    /// Selected file name.
    pub file_name: String,
    /// Error reason when `state == TorrentState::Error`, or null.
    pub error: Option<String>,
}

/// Disk cache usage summary returned by `Torrent.cacheUsage`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheUsage {
    /// Total cached bytes on disk.
    pub bytes: u64,
    /// Configured cache budget in bytes.
    pub limit_bytes: u64,
    /// Number of cached torrent entries.
    pub entries: u32,
}

/// Health check result returned by `Torrent.checkExternalServer`.
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalServerStatus {
    /// Whether the server responded successfully to `/settings`.
    pub ok: bool,
    /// Reported streaming server version, when present.
    pub version: Option<String>,
    /// Failure reason when `ok` is false.
    pub error: Option<String>,
}

/// Strictly validates an HTTP or HTTPS base URL (rejects non-HTTP schemes and missing hosts).
pub(crate) fn normalize_http_base_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(tr!("torrent.invalid_server_url"));
    }
    let mut parsed = Url::parse(trimmed).map_err(|_| tr!("torrent.invalid_server_url"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err(tr!("torrent.invalid_server_url")),
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(tr!("torrent.invalid_server_url"));
    }
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rustls_default_provider_install_is_idempotent() {
        ensure_rustls_crypto_provider();
        ensure_rustls_crypto_provider();
        let handles: Vec<_> = (0..4)
            .map(|_| std::thread::spawn(ensure_rustls_crypto_provider))
            .collect();
        for h in handles {
            h.join().expect("thread should not panic");
        }
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }

    #[test]
    fn upload_limit_clamps_minimum_and_treats_zero_as_unlimited() {
        let mut cfg = TorrentConfig::default();
        assert_eq!(cfg.upload_limit_bps(), NonZeroU32::new(512 * 1024));

        cfg.max_upload_kbps = 0;
        assert_eq!(cfg.upload_limit_bps(), None);

        cfg.max_upload_kbps = 1;
        assert_eq!(cfg.upload_limit_bps(), NonZeroU32::new(MIN_UPLOAD_BPS));

        cfg.max_upload_kbps = u32::MAX;
        assert_eq!(cfg.upload_limit_bps(), NonZeroU32::new(u32::MAX));
    }

    #[test]
    fn config_validation_rejects_non_http_external_server_url() {
        let valid = TorrentConfig {
            external_server_url: Some("  http://127.0.0.1:11470/  ".into()),
            peer_limit: 0,
            ..Default::default()
        }
        .validate_and_normalize()
        .unwrap();
        assert_eq!(
            valid.external_server_url.as_deref(),
            Some("http://127.0.0.1:11470")
        );
        assert_eq!(valid.peer_limit, DEFAULT_PEER_LIMIT);

        for bad in ["ftp://127.0.0.1:11470", "file:///etc/passwd", "not-a-url"] {
            let err = TorrentConfig {
                external_server_url: Some(bad.into()),
                ..Default::default()
            }
            .validate_and_normalize();
            assert!(err.is_err(), "expected error for {bad}");
        }
    }

    #[test]
    fn resolves_cache_dir_preferring_explicit_then_cache_dir_then_data_dir_then_temp() {
        let cache = PathBuf::from("/local/cache");
        let data = PathBuf::from("/roaming/data");

        // 1. Explicit cache_dir wins over both app dirs.
        assert_eq!(
            resolve_cache_dir_with(" /custom/dir ", Some(cache.clone()), Some(data.clone())),
            PathBuf::from("/custom/dir")
        );

        // 2. nsh_core::cache_dir() wins over nsh_core::data_dir() when unconfigured.
        assert_eq!(
            resolve_cache_dir_with("", Some(cache.clone()), Some(data.clone())),
            cache.join("torrent-cache")
        );

        // 3. Falls back to data_dir when cache_dir is absent or empty.
        assert_eq!(
            resolve_cache_dir_with("", None, Some(data.clone())),
            data.join("torrent-cache")
        );
        assert_eq!(
            resolve_cache_dir_with("", Some(PathBuf::new()), Some(data.clone())),
            data.join("torrent-cache")
        );

        // 4. Falls back to temp_dir when both are absent.
        assert_eq!(
            resolve_cache_dir_with("", None, None),
            std::env::temp_dir().join("ntv-torrent-cache")
        );
    }

    #[test]
    fn resolved_config_reads_engine_context_cache_dir_over_data_dir() {
        use nsh_core::element::{AppDirs, EngineContext};

        let mut dirs = AppDirs::default();
        dirs.cache_dir = Some(PathBuf::from("local-cache-root"));
        dirs.data_dir = Some(PathBuf::from("roaming-data-root"));

        let _guard = EngineContext::default().with(dirs).enter();
        let resolved = ResolvedTorrentConfig::resolve(TorrentConfig::default());
        assert_eq!(
            resolved.cache_dir,
            PathBuf::from("local-cache-root").join("torrent-cache")
        );
    }
}
