//! Native 4-layer cover cache, custom cover persistence, and Android extraction bridge (`Covers`).
//!
//! Storage uses two strictly separated tiers under a sanitized single-segment key (`[a-zA-Z0-9_-]{1,128}`):
//! - **Auto cache** (`<cacheDir>/ntv-covers/<key>.jpg`): 128 MiB LRU-evicted cache for Layer 1
//!   sidecar images, Layer 2 embedded artwork, and Layer 3 video keyframe thumbnails.
//! - **Persistent custom covers** (`<filesDir>/ntv-covers/<key>.jpg`): never LRU-evicted, used for
//!   Layer 4a gallery uploads and Layer 4b in-player frame captures; always takes precedence over the
//!   auto cache until explicitly removed via [`Covers::remove_custom`].
//!
//! All disk and JNI I/O runs on a small bounded background worker pool so NSH's JS/UI thread never blocks.

use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    future::Future,
    io::{self, Write},
    panic::AssertUnwindSafe,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    task::{Context, Poll, Waker},
    thread,
    time::{Duration, SystemTime},
};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

/// Maximum byte budget for the Layer 1–3 automatic cover cache (128 MiB).
pub const MAX_CACHE_BYTES: u64 = 128 * 1024 * 1024;
/// Maximum validated custom image payload accepted on non-Android hosts (4 MiB).
pub const MAX_HOST_CUSTOM_IMAGE_BYTES: usize = 4 * 1024 * 1024;
/// Maximum raw input image payload accepted on Android before downscaling to <= 640px JPEG q82 (16 MiB).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub const MAX_ANDROID_CUSTOM_IMAGE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum allowed byte length of a sanitized cover key.
const MAX_KEY_LEN: usize = 128;
/// Subdirectory under both `cacheDir` and `filesDir` storing cover JPEGs.
#[cfg(not(target_os = "android"))]
const COVERS_SUBDIR: &str = "ntv-covers";
/// Prefix used for atomic write temporary files (ignored by cache reads and pruned when stale).
const TEMP_PREFIX: &str = ".tmp-";
/// Age after which orphaned temporary files are cleaned up during LRU eviction.
const STALE_TEMP_AGE: Duration = Duration::from_secs(60 * 60);
/// Number of background threads handling cover disk I/O and Android JNI extraction calls.
const WORKER_THREADS: usize = 4;

#[cfg(target_os = "android")]
const EXTRACTOR_CLASS: &str = "com.ntv.player.CoverExtractor";
#[cfg(not(target_os = "android"))]
const ERR_ANDROID_ONLY: &str = "ERR_COVERS_ANDROID_ONLY";

/// Monotonic suffix for atomic temp files so concurrent writes to the same key never collide.
static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);
/// Serializes auto-cache LRU eviction passes across concurrent extraction completions.
static EVICT_LOCK: Mutex<()> = Mutex::new(());

/// Existence and tier status returned by [`Covers::has`].
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverHas {
    /// Whether any cover image exists for the requested key (custom or auto-cached).
    pub exists: bool,
    /// Whether a persistent Layer 4 custom cover override exists for the requested key.
    pub custom: bool,
}

/// Result returned by [`Covers::save_custom`].
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverSaveResult {
    /// Whether the custom cover was validated and persisted.
    pub ok: bool,
    /// Byte length of the persisted image file on disk.
    pub bytes: u64,
}

/// Request payload for [`Covers::fetch_image`] (Layer 1) and [`Covers::extract_video`] (Layers 2 & 3).
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverRequest {
    /// Sanitized cover storage key (`[a-zA-Z0-9_-]{1,128}`).
    pub key: String,
    /// Remote media or sidecar image URL (`http://`, `https://`, or `smb://`).
    pub url: String,
    /// Optional request headers (`Authorization`, `Cookie`, `User-Agent`, `Referer`, etc.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
}

/// Result returned by [`Covers::fetch_image`].
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverFetchResult {
    /// Whether a sidecar cover image was fetched, downscaled, and cached.
    pub ok: bool,
    /// Cached JPEG byte length on success.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// Diagnostic failure reason when `ok` is `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Extraction layer that produced a video cover in [`Covers::extract_video`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PropEnum, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CoverLayer {
    /// Layer 2: instant embedded container artwork (`MediaMetadataRetriever.getEmbeddedPicture`).
    Embedded,
    /// Layer 3: decoded video keyframe thumbnail (`getScaledFrameAtTime`).
    Frame,
}

/// Result returned by [`Covers::extract_video`].
#[derive(Debug, Clone, Default, PartialEq, Eq, JsObject, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverExtractResult {
    /// Whether a cover image was extracted and cached.
    pub ok: bool,
    /// Which extraction layer succeeded (`"embedded"` or `"frame"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<CoverLayer>,
    /// Container duration in milliseconds when reported by `MediaMetadataRetriever`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Diagnostic failure reason when `ok` is `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Supported image binary magic formats accepted by custom cover persistence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageFormat {
    Jpeg,
    Png,
    Webp,
}

/// Native cover storage and Android 4-layer cover extractor exported to TSX as `Covers`.
#[module]
pub struct Covers;

#[module]
impl Covers {
    /// Reads the cached cover for `key` as standard base64, preferring persistent custom covers
    /// over auto-cached covers; returns `null` when absent.
    pub async fn get(key: String) -> Result<Option<String>, String> {
        sanitize_key(&key)?;
        let store = StoreHandle::capture();
        run_blocking(move || store.resolve()?.get(&key)).await
    }

    /// Reports whether `key` exists on disk and whether a persistent custom cover overrides it.
    pub async fn has(key: String) -> Result<CoverHas, String> {
        sanitize_key(&key)?;
        let store = StoreHandle::capture();
        run_blocking(move || store.resolve()?.has(&key)).await
    }

    /// Validates and persists a user-supplied custom cover image (base64 JPEG/PNG/WebP) into the
    /// non-evicted custom cover directory.
    ///
    /// On Android this delegates to `CoverExtractor.saveCustom` to apply EXIF orientation and
    /// downscale to `<= 640px` JPEG q82. On desktop/host it validates magic bytes and the 4 MiB cap
    /// and writes atomically to disk.
    pub async fn save_custom(key: String, image_base64: String) -> Result<CoverSaveResult, String> {
        sanitize_key(&key)?;
        #[cfg(target_os = "android")]
        {
            run_blocking(move || {
                let raw = decode_base64(&image_base64, MAX_ANDROID_CUSTOM_IMAGE_BYTES)?;
                if detect_image_format(&raw).is_none() {
                    return Err("Unsupported image format (expected JPEG, PNG, or WebP)".to_owned());
                }
                let normalized = encode_base64(&raw);
                let json = crate::jvm::call_static(
                    EXTRACTOR_CLASS,
                    "saveCustom",
                    "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                    &[
                        crate::jvm::Arg::Str(&key),
                        crate::jvm::Arg::Str(&normalized),
                    ],
                )?
                .ok_or_else(|| "CoverExtractor.saveCustom returned null".to_owned())?;
                parse_save_custom_response(&json)
            })
            .await
        }
        #[cfg(not(target_os = "android"))]
        {
            let store = StoreHandle::capture();
            run_blocking(move || store.resolve()?.save_custom_base64(&key, &image_base64)).await
        }
    }

    /// Removes any persistent custom cover override for `key`, allowing any auto-cached cover or
    /// fallback to resume cleanly.
    pub async fn remove_custom(key: String) -> Result<(), String> {
        sanitize_key(&key)?;
        let store = StoreHandle::capture();
        run_blocking(move || store.resolve()?.remove_custom(&key)).await
    }

    /// Layer 1: fetches a remote sidecar cover image (`http(s)://` or `smb://`), downscales to
    /// `<= 640px` JPEG q82 on Android, and stores it in the 128 MiB LRU auto cache.
    pub async fn fetch_image(req: CoverRequest) -> Result<CoverFetchResult, String> {
        sanitize_key(&req.key)?;
        let clean_url = match validate_remote_url(&req.url) {
            Ok(url) => url,
            Err(error) => {
                return Ok(CoverFetchResult {
                    ok: false,
                    bytes: None,
                    error: Some(error),
                });
            }
        };
        #[cfg(target_os = "android")]
        {
            let key = req.key;
            let headers_json = serialize_headers(req.headers.as_ref());
            run_blocking(move || {
                let json = match crate::jvm::call_static(
                    EXTRACTOR_CLASS,
                    "fetchImage",
                    "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                    &[
                        crate::jvm::Arg::Str(&key),
                        crate::jvm::Arg::Str(&clean_url),
                        crate::jvm::Arg::Str(&headers_json),
                    ],
                ) {
                    Ok(Some(json)) => json,
                    Ok(None) => {
                        return Ok(CoverFetchResult {
                            ok: false,
                            bytes: None,
                            error: Some("CoverExtractor.fetchImage returned null".to_owned()),
                        });
                    }
                    Err(err) => {
                        return Ok(CoverFetchResult {
                            ok: false,
                            bytes: None,
                            error: Some(err),
                        });
                    }
                };
                let parsed = parse_fetch_result(&json);
                if parsed.ok
                    && let Ok(store) = resolve_android_store()
                    && let Err(err) = store.evict_cache_lru()
                {
                    log::warn!("ntv.covers: auto-cache LRU eviction failed: {err}");
                }
                Ok(parsed)
            })
            .await
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = (clean_url, req.headers);
            Ok(CoverFetchResult {
                ok: false,
                bytes: None,
                error: Some(ERR_ANDROID_ONLY.to_owned()),
            })
        }
    }

    /// Layers 2 & 3: probes a remote/cached video via `MediaDataSource` + `MediaMetadataRetriever`
    /// on Android, extracting embedded artwork first (`"embedded"`) or a 12%-offset keyframe
    /// thumbnail (`"frame"`), writing JPEG q82 into the 128 MiB LRU auto cache.
    pub async fn extract_video(req: CoverRequest) -> Result<CoverExtractResult, String> {
        sanitize_key(&req.key)?;
        let clean_url = match validate_remote_url(&req.url) {
            Ok(url) => url,
            Err(error) => {
                return Ok(CoverExtractResult {
                    ok: false,
                    layer: None,
                    duration_ms: None,
                    error: Some(error),
                });
            }
        };
        #[cfg(target_os = "android")]
        {
            let key = req.key;
            let headers_json = serialize_headers(req.headers.as_ref());
            run_blocking(move || {
                let json = match crate::jvm::call_static(
                    EXTRACTOR_CLASS,
                    "extractVideo",
                    "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                    &[
                        crate::jvm::Arg::Str(&key),
                        crate::jvm::Arg::Str(&clean_url),
                        crate::jvm::Arg::Str(&headers_json),
                    ],
                ) {
                    Ok(Some(json)) => json,
                    Ok(None) => {
                        return Ok(CoverExtractResult {
                            ok: false,
                            layer: None,
                            duration_ms: None,
                            error: Some("CoverExtractor.extractVideo returned null".to_owned()),
                        });
                    }
                    Err(err) => {
                        return Ok(CoverExtractResult {
                            ok: false,
                            layer: None,
                            duration_ms: None,
                            error: Some(err),
                        });
                    }
                };
                let parsed = parse_extract_result(&json);
                if parsed.ok
                    && let Ok(store) = resolve_android_store()
                    && let Err(err) = store.evict_cache_lru()
                {
                    log::warn!("ntv.covers: auto-cache LRU eviction failed: {err}");
                }
                Ok(parsed)
            })
            .await
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = (clean_url, req.headers);
            Ok(CoverExtractResult {
                ok: false,
                layer: None,
                duration_ms: None,
                error: Some(ERR_ANDROID_ONLY.to_owned()),
            })
        }
    }

    /// Clears the auto-cached covers directory only, preserving all persistent Layer 4 custom covers.
    pub async fn clear_cache() -> Result<(), String> {
        let store = StoreHandle::capture();
        run_blocking(move || store.resolve()?.clear_cache()).await
    }
}

/// Validates a cover key strictly against `[a-zA-Z0-9_-]{1,128}` (excluding Windows device names).
pub(crate) fn sanitize_key(raw: &str) -> Result<&str, String> {
    if raw.is_empty() || raw.len() > MAX_KEY_LEN {
        return Err("Invalid cover key".to_owned());
    }
    if !raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Invalid cover key".to_owned());
    }
    if is_windows_reserved(raw) {
        return Err("Invalid cover key".to_owned());
    }
    Ok(raw)
}

/// Validates that a remote cover/media URL uses `http://`, `https://`, or `smb://` with a non-empty host.
pub(crate) fn validate_remote_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("Invalid cover URL".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Invalid cover URL".to_owned())?;
    let scheme = parsed.scheme();
    if !matches!(scheme, "http" | "https" | "smb") {
        return Err(format!("Unsupported cover URL scheme: {scheme}"));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("Cover URL missing host".to_owned());
    }
    Ok(trimmed.to_owned())
}

/// Detects supported image binary magic headers (JPEG, PNG, or WebP).
pub(crate) fn detect_image_format(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(ImageFormat::Jpeg);
    }
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some(ImageFormat::Png);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }
    None
}

/// Two-tier disk store shared by both Android and Desktop/Host backends.
#[derive(Debug, Clone)]
pub(crate) struct CoverStore {
    cache_dir: PathBuf,
    custom_dir: PathBuf,
    max_cache_bytes: u64,
}

impl CoverStore {
    pub(crate) fn new(cache_dir: PathBuf, custom_dir: PathBuf, max_cache_bytes: u64) -> Self {
        Self {
            cache_dir,
            custom_dir,
            max_cache_bytes,
        }
    }

    fn custom_path(&self, clean_key: &str) -> PathBuf {
        self.custom_dir.join(format!("{clean_key}.jpg"))
    }

    fn cache_path(&self, clean_key: &str) -> PathBuf {
        self.cache_dir.join(format!("{clean_key}.jpg"))
    }

    /// Reads the cover for `key` as base64, preferring persistent custom covers over the auto cache.
    pub(crate) fn get(&self, key: &str) -> Result<Option<String>, String> {
        let clean = sanitize_key(key)?;
        let custom_path = self.custom_path(clean);
        match fs::read(&custom_path) {
            Ok(bytes) if !bytes.is_empty() => return Ok(Some(encode_base64(&bytes))),
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("Failed to read custom cover: {err}")),
        }

        let cache_path = self.cache_path(clean);
        match fs::read(&cache_path) {
            Ok(bytes) if !bytes.is_empty() => {
                touch_mtime_best_effort(&cache_path);
                Ok(Some(encode_base64(&bytes)))
            }
            Ok(_) => Ok(None),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(format!("Failed to read cached cover: {err}")),
        }
    }

    /// Checks whether a cover exists for `key` and whether it comes from the persistent custom tier.
    pub(crate) fn has(&self, key: &str) -> Result<CoverHas, String> {
        let clean = sanitize_key(key)?;
        if is_non_empty_file(&self.custom_path(clean)) {
            return Ok(CoverHas {
                exists: true,
                custom: true,
            });
        }
        if is_non_empty_file(&self.cache_path(clean)) {
            return Ok(CoverHas {
                exists: true,
                custom: false,
            });
        }
        Ok(CoverHas {
            exists: false,
            custom: false,
        })
    }

    /// Validates base64 + magic bytes + size cap and writes atomically into the persistent custom tier.
    #[cfg_attr(target_os = "android", allow(dead_code))]
    pub(crate) fn save_custom_base64(
        &self,
        key: &str,
        image_base64: &str,
    ) -> Result<CoverSaveResult, String> {
        let clean = sanitize_key(key)?;
        let bytes = decode_base64(image_base64, MAX_HOST_CUSTOM_IMAGE_BYTES)?;
        self.save_custom_bytes(clean, &bytes, MAX_HOST_CUSTOM_IMAGE_BYTES)
    }

    /// Validates magic bytes + size cap and writes atomically into the persistent custom tier.
    #[cfg_attr(target_os = "android", allow(dead_code))]
    pub(crate) fn save_custom_bytes(
        &self,
        key: &str,
        bytes: &[u8],
        max_bytes: usize,
    ) -> Result<CoverSaveResult, String> {
        let clean = sanitize_key(key)?;
        if bytes.is_empty() {
            return Err("Cover image is empty".to_owned());
        }
        if bytes.len() > max_bytes {
            return Err(format!("Cover image exceeds {max_bytes} byte limit"));
        }
        if detect_image_format(bytes).is_none() {
            return Err("Unsupported image format (expected JPEG, PNG, or WebP)".to_owned());
        }
        let target = self.custom_path(clean);
        write_atomically(&self.custom_dir, &target, bytes)?;
        Ok(CoverSaveResult {
            ok: true,
            bytes: bytes.len() as u64,
        })
    }

    /// Writes validated bytes atomically into the auto-cache tier and enforces the LRU byte limit.
    #[cfg(test)]
    pub(crate) fn save_cache_bytes(&self, key: &str, bytes: &[u8]) -> Result<u64, String> {
        let clean = sanitize_key(key)?;
        if bytes.is_empty() || detect_image_format(bytes).is_none() {
            return Err("Invalid cached image bytes".to_owned());
        }
        let target = self.cache_path(clean);
        write_atomically(&self.cache_dir, &target, bytes)?;
        self.evict_cache_lru()?;
        Ok(bytes.len() as u64)
    }

    /// Deletes the persistent custom cover override for `key`, leaving any auto-cached entry intact.
    pub(crate) fn remove_custom(&self, key: &str) -> Result<(), String> {
        let clean = sanitize_key(key)?;
        match fs::remove_file(self.custom_path(clean)) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("Failed to remove custom cover: {err}")),
        }
    }

    /// Removes all files in the auto-cache tier without touching persistent custom covers.
    pub(crate) fn clear_cache(&self) -> Result<(), String> {
        let _guard = EVICT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let entries = match fs::read_dir(&self.cache_dir) {
            Ok(iter) => iter,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(format!("Failed to read cover cache dir: {err}")),
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let _ = fs::remove_file(path);
            }
        }
        Ok(())
    }

    /// Enforces `max_cache_bytes` across `.jpg` files in `cache_dir` by evicting the oldest
    /// modified entries first. Never inspects or modifies `custom_dir`.
    #[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
    pub(crate) fn evict_cache_lru(&self) -> Result<u64, String> {
        let _guard = EVICT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let entries = match fs::read_dir(&self.cache_dir) {
            Ok(iter) => iter,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(err) => return Err(format!("Failed to read cover cache dir: {err}")),
        };

        let now = SystemTime::now();
        let mut items: Vec<(PathBuf, u64, SystemTime, String)> = Vec::new();
        let mut total_bytes: u64 = 0;

        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            if name.starts_with(TEMP_PREFIX) {
                if now
                    .duration_since(modified)
                    .is_ok_and(|age| age > STALE_TEMP_AGE)
                {
                    let _ = fs::remove_file(&path);
                }
                continue;
            }
            if !name.ends_with(".jpg") {
                continue;
            }
            let len = meta.len();
            total_bytes = total_bytes.saturating_add(len);
            items.push((path, len, modified, name));
        }

        if total_bytes <= self.max_cache_bytes {
            return Ok(0);
        }

        // Oldest mtime first; tie-break deterministically by filename.
        items.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.3.cmp(&b.3)));

        let mut evicted: u64 = 0;
        for (path, len, _, _) in items {
            if total_bytes <= self.max_cache_bytes {
                break;
            }
            if fs::remove_file(&path).is_ok() {
                total_bytes = total_bytes.saturating_sub(len);
                evicted = evicted.saturating_add(len);
            }
        }
        Ok(evicted)
    }
}

fn is_non_empty_file(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

fn touch_mtime_best_effort(path: &Path) {
    if let Ok(file) = OpenOptions::new().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

#[cfg_attr(target_os = "android", allow(dead_code))]
fn write_atomically(dir: &Path, target: &Path, bytes: &[u8]) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create cover directory: {e}"))?;
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "Invalid cover target filename".to_owned())?;
    let temp = dir.join(format!("{TEMP_PREFIX}{pid}-{seq}-{name}"));

    let write_res = (|| -> io::Result<()> {
        let mut file = File::create(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, target)
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp);
        return Err(format!("Failed to persist cover file: {err}"));
    }
    Ok(())
}

/// Captures engine-thread directory context before dispatching work to [`WorkerPool`].
///
/// On Android, directories are fetched once via JNI (`CoverExtractor.dirs()`) on the worker pool.
/// On desktop/host, `nsh_core::cache_dir()` and `nsh_core::data_dir()` are thread-local to the
/// engine thread and return `None` on worker threads, so they must be captured synchronously here.
enum StoreHandle {
    #[cfg(target_os = "android")]
    Android,
    #[cfg(not(target_os = "android"))]
    Host(CoverStore),
}

impl StoreHandle {
    fn capture() -> Self {
        #[cfg(target_os = "android")]
        {
            Self::Android
        }
        #[cfg(not(target_os = "android"))]
        {
            Self::Host(host_store_from_dirs(
                nsh_core::cache_dir(),
                nsh_core::data_dir(),
            ))
        }
    }

    fn resolve(self) -> Result<CoverStore, String> {
        match self {
            #[cfg(target_os = "android")]
            Self::Android => resolve_android_store(),
            #[cfg(not(target_os = "android"))]
            Self::Host(store) => Ok(store),
        }
    }
}

#[cfg(target_os = "android")]
fn resolve_android_store() -> Result<CoverStore, String> {
    static DIRS: OnceLock<Result<(PathBuf, PathBuf), String>> = OnceLock::new();
    let dirs = DIRS.get_or_init(|| {
        let json = crate::jvm::call_static(EXTRACTOR_CLASS, "dirs", "()Ljava/lang/String;", &[])?
            .ok_or_else(|| "CoverExtractor.dirs returned null".to_owned())?;
        parse_dirs_json(&json)
    });
    let (cache_dir, custom_dir) = dirs.as_ref().map_err(Clone::clone)?;
    Ok(CoverStore::new(
        cache_dir.clone(),
        custom_dir.clone(),
        MAX_CACHE_BYTES,
    ))
}

#[cfg(not(target_os = "android"))]
fn host_store_from_dirs(cache_dir: Option<PathBuf>, data_dir: Option<PathBuf>) -> CoverStore {
    let fallback = || {
        static FALLBACK: OnceLock<PathBuf> = OnceLock::new();
        FALLBACK
            .get_or_init(|| {
                std::env::temp_dir().join(format!("ntv-covers-host-{}", std::process::id()))
            })
            .clone()
    };
    let data_root = data_dir
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(fallback);
    let cache_path = cache_dir
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.join(COVERS_SUBDIR))
        .unwrap_or_else(|| data_root.join("cache").join(COVERS_SUBDIR));
    let custom_path = data_root.join("files").join(COVERS_SUBDIR);
    CoverStore::new(cache_path, custom_path, MAX_CACHE_BYTES)
}

#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
fn serialize_headers(headers: Option<&BTreeMap<String, String>>) -> String {
    match headers {
        Some(map) if !map.is_empty() => serde_json::to_string(map).unwrap_or_default(),
        _ => String::new(),
    }
}

#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
fn parse_dirs_json(json: &str) -> Result<(PathBuf, PathBuf), String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Dirs {
        cache_dir: String,
        custom_dir: String,
    }
    let dirs: Dirs = serde_json::from_str(json)
        .map_err(|e| format!("Invalid CoverExtractor.dirs response: {e}"))?;
    if dirs.cache_dir.is_empty() || dirs.custom_dir.is_empty() {
        return Err("CoverExtractor.dirs returned empty paths".to_owned());
    }
    Ok((
        PathBuf::from(dirs.cache_dir),
        PathBuf::from(dirs.custom_dir),
    ))
}

#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
fn parse_save_custom_response(json: &str) -> Result<CoverSaveResult, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Raw {
        ok: bool,
        #[serde(default)]
        bytes: u64,
        #[serde(default)]
        error: Option<String>,
    }
    let raw: Raw = serde_json::from_str(json)
        .map_err(|e| format!("Invalid CoverExtractor.saveCustom response: {e}"))?;
    if !raw.ok {
        return Err(raw
            .error
            .unwrap_or_else(|| "Failed to save custom cover".to_owned()));
    }
    Ok(CoverSaveResult {
        ok: true,
        bytes: raw.bytes,
    })
}

#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
fn parse_fetch_result(json: &str) -> CoverFetchResult {
    serde_json::from_str(json).unwrap_or_else(|e| CoverFetchResult {
        ok: false,
        bytes: None,
        error: Some(format!("Invalid CoverExtractor.fetchImage response: {e}")),
    })
}

#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
fn parse_extract_result(json: &str) -> CoverExtractResult {
    serde_json::from_str(json).unwrap_or_else(|e| CoverExtractResult {
        ok: false,
        layer: None,
        duration_ms: None,
        error: Some(format!("Invalid CoverExtractor.extractVideo response: {e}")),
    })
}

fn is_windows_reserved(stem: &str) -> bool {
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

// ---------------------------------------------------------------- Zero-Dep RFC 4648 Base64

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encodes `input` as standard RFC 4648 base64 with `=` padding.
pub(crate) fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map_or(0, u32::from);
        let b2 = chunk.get(2).copied().map_or(0, u32::from);
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(B64_TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Decodes standard base64 (stripping an optional `data:image/...;base64,` prefix and ASCII
/// whitespace) while enforcing `max_decoded_bytes` before allocating output memory.
pub(crate) fn decode_base64(input: &str, max_decoded_bytes: usize) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    let body = strip_image_data_uri_prefix(trimmed);

    // Count non-whitespace symbols first so oversized inputs fail before allocation.
    let mut non_ws = 0usize;
    let mut padding = 0usize;
    let mut saw_pad = false;
    for b in body.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            saw_pad = true;
            padding += 1;
            if padding > 2 {
                return Err("Invalid base64 padding".to_owned());
            }
        } else {
            if saw_pad {
                return Err("Invalid base64 padding".to_owned());
            }
            if decode_b64_digit(b).is_none() {
                return Err("Invalid base64 character".to_owned());
            }
        }
        non_ws += 1;
    }

    if non_ws == 0 || non_ws % 4 == 1 {
        return Err("Invalid base64 payload".to_owned());
    }
    if padding > 0 && !non_ws.is_multiple_of(4) {
        return Err("Invalid base64 padding".to_owned());
    }

    let data_chars = non_ws - padding;
    let estimated_bytes = (data_chars / 4) * 3
        + match data_chars % 4 {
            0 => 0,
            2 => 1,
            3 => 2,
            _ => return Err("Invalid base64 payload".to_owned()),
        };
    if estimated_bytes == 0 {
        return Err("Cover image is empty".to_owned());
    }
    if estimated_bytes > max_decoded_bytes {
        return Err(format!(
            "Cover image exceeds {max_decoded_bytes} byte limit"
        ));
    }

    let mut out = Vec::with_capacity(estimated_bytes);
    let mut buf = [0u8; 4];
    let mut count = 0usize;
    for b in body.bytes() {
        if b.is_ascii_whitespace() || b == b'=' {
            continue;
        }
        buf[count] = decode_b64_digit(b).ok_or_else(|| "Invalid base64 character".to_owned())?;
        count += 1;
        if count == 4 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            out.push((buf[1] << 4) | (buf[2] >> 2));
            out.push((buf[2] << 6) | buf[3]);
            count = 0;
        }
    }
    match count {
        0 => {}
        2 => {
            out.push((buf[0] << 2) | (buf[1] >> 4));
        }
        3 => {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            out.push((buf[1] << 4) | (buf[2] >> 2));
        }
        _ => return Err("Invalid base64 payload".to_owned()),
    }
    Ok(out)
}

fn strip_image_data_uri_prefix(s: &str) -> &str {
    if s.len() >= 11
        && s[..11].eq_ignore_ascii_case("data:image/")
        && let Some(comma) = s.find(',')
    {
        let meta = &s[..comma];
        if meta.len() >= 7 && meta[meta.len() - 7..].eq_ignore_ascii_case(";base64") {
            return &s[comma + 1..];
        }
    }
    s
}

fn decode_b64_digit(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

// ---------------------------------------------------------------- Zero-Dep Background Worker Pool

type Job = Box<dyn FnOnce() + Send + 'static>;

struct WorkerPool {
    sender: mpsc::Sender<Job>,
}

impl WorkerPool {
    fn global() -> &'static Self {
        static POOL: OnceLock<WorkerPool> = OnceLock::new();
        POOL.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<Job>();
            let rx = Arc::new(Mutex::new(rx));
            for idx in 0..WORKER_THREADS {
                let worker_rx = Arc::clone(&rx);
                let _ = thread::Builder::new()
                    .name(format!("ntv-covers-{idx}"))
                    .spawn(move || {
                        loop {
                            let job = {
                                let guard = worker_rx.lock().unwrap_or_else(|e| e.into_inner());
                                guard.recv()
                            };
                            match job {
                                Ok(f) => f(),
                                Err(_) => break,
                            }
                        }
                    });
            }
            Self { sender: tx }
        })
    }

    fn execute(&self, job: Job) -> Result<(), String> {
        self.sender
            .send(job)
            .map_err(|_| "Cover worker pool unavailable".to_owned())
    }
}

struct TaskSlot<T> {
    result: Option<Result<T, String>>,
    waker: Option<Waker>,
}

struct BlockingFuture<T> {
    slot: Arc<Mutex<TaskSlot<T>>>,
}

impl<T> Future for BlockingFuture<T> {
    type Output = Result<T, String>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(res) = guard.result.take() {
            return Poll::Ready(res);
        }
        guard.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

/// Runs a blocking disk or JNI task on the bounded cover worker pool without stalling NSH's JS thread.
fn run_blocking<T, F>(job: F) -> BlockingFuture<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let slot = Arc::new(Mutex::new(TaskSlot {
        result: None,
        waker: None,
    }));
    let worker_slot = Arc::clone(&slot);
    let enqueue = WorkerPool::global().execute(Box::new(move || {
        let outcome = match std::panic::catch_unwind(AssertUnwindSafe(job)) {
            Ok(res) => res,
            Err(_) => Err("Cover worker panicked".to_owned()),
        };
        let waker = {
            let mut guard = worker_slot.lock().unwrap_or_else(|e| e.into_inner());
            guard.result = Some(outcome);
            guard.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }));
    if let Err(err) = enqueue {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        guard.result = Some(Err(err));
    }
    BlockingFuture { slot }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::{RawWaker, RawWakerVTable};

    const TINY_JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
    const TINY_PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01];
    const TINY_WEBP: &[u8] = b"RIFF\x12\x00\x00\x00WEBPVP8 ";

    struct ScratchStore {
        root: PathBuf,
        store: CoverStore,
    }

    impl ScratchStore {
        fn new(label: &str, max_cache_bytes: u64) -> Self {
            let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "ntv-covers-test-{label}-{}-{seq}",
                std::process::id()
            ));
            let cache_dir = root.join("cache").join(COVERS_SUBDIR);
            let custom_dir = root.join("files").join(COVERS_SUBDIR);
            let store = CoverStore::new(cache_dir, custom_dir, max_cache_bytes);
            Self { root, store }
        }
    }

    impl Drop for ScratchStore {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn sized_jpeg(total_bytes: usize, tag: u8) -> Vec<u8> {
        let mut buf = vec![tag; total_bytes.max(TINY_JPEG.len())];
        buf[..TINY_JPEG.len()].copy_from_slice(TINY_JPEG);
        buf
    }

    fn set_file_mtime(path: &Path, secs_since_epoch: u64) {
        let file = OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(secs_since_epoch))
            .unwrap();
    }

    #[test]
    fn sanitize_key_accepts_safe_and_sha256_keys() {
        assert_eq!(sanitize_key("abc123").unwrap(), "abc123");
        assert_eq!(sanitize_key("Entry_01-cover").unwrap(), "Entry_01-cover");
        let sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(sanitize_key(sha256).unwrap(), sha256);
        let max_len = "a".repeat(MAX_KEY_LEN);
        assert_eq!(sanitize_key(&max_len).unwrap(), max_len);
    }

    #[test]
    fn sanitize_key_rejects_traversal_and_invalid_inputs() {
        let too_long = "a".repeat(MAX_KEY_LEN + 1);
        for bad in [
            "",
            " ",
            "../evil",
            "..\\evil",
            "a/b",
            "a\\b",
            "a..b",
            ".hidden",
            "key.jpg",
            "key:1",
            "key%2f1",
            "key\0null",
            "key\nline",
            "CON",
            "nul",
            "LPT1",
            too_long.as_str(),
        ] {
            assert!(sanitize_key(bad).is_err(), "expected rejection for {bad:?}");
        }
    }

    #[test]
    fn validate_remote_url_allows_http_https_smb_and_blocks_local_schemes() {
        assert_eq!(
            validate_remote_url(" https://cdn.example/poster.jpg ").unwrap(),
            "https://cdn.example/poster.jpg"
        );
        assert_eq!(
            validate_remote_url("http://192.168.1.5:8080/a.mkv").unwrap(),
            "http://192.168.1.5:8080/a.mkv"
        );
        assert_eq!(
            validate_remote_url("smb://nas/movies/cover.jpg").unwrap(),
            "smb://nas/movies/cover.jpg"
        );
        for bad in [
            "",
            "   ",
            "file:///etc/passwd",
            "content://com.example/1",
            "javascript:alert(1)",
            "data:image/jpeg;base64,AA==",
            "http://",
            "https://example.com/\nfoo",
        ] {
            assert!(
                validate_remote_url(bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn custom_cover_overrides_auto_cache_and_remove_custom_resumes_auto_cache() {
        let scratch = ScratchStore::new("precedence", MAX_CACHE_BYTES);
        let key = "movie_42";

        assert_eq!(
            scratch.store.has(key).unwrap(),
            CoverHas {
                exists: false,
                custom: false,
            }
        );
        assert_eq!(scratch.store.get(key).unwrap(), None);

        // Layer 1–3 auto cover lands in cache dir.
        let auto_bytes = sized_jpeg(64, 0x11);
        scratch.store.save_cache_bytes(key, &auto_bytes).unwrap();
        assert_eq!(
            scratch.store.has(key).unwrap(),
            CoverHas {
                exists: true,
                custom: false,
            }
        );
        assert_eq!(
            scratch.store.get(key).unwrap().as_deref(),
            Some(encode_base64(&auto_bytes).as_str())
        );

        // Layer 4 custom cover overrides auto cache without deleting auto cache.
        let custom_bytes = sized_jpeg(96, 0x22);
        let saved = scratch
            .store
            .save_custom_base64(key, &encode_base64(&custom_bytes))
            .unwrap();
        assert_eq!(
            saved,
            CoverSaveResult {
                ok: true,
                bytes: 96,
            }
        );
        assert_eq!(
            scratch.store.has(key).unwrap(),
            CoverHas {
                exists: true,
                custom: true,
            }
        );
        assert_eq!(
            scratch.store.get(key).unwrap().as_deref(),
            Some(encode_base64(&custom_bytes).as_str())
        );

        // Removing custom cover cleanly restores the underlying auto-cached cover.
        scratch.store.remove_custom(key).unwrap();
        assert_eq!(
            scratch.store.has(key).unwrap(),
            CoverHas {
                exists: true,
                custom: false,
            }
        );
        assert_eq!(
            scratch.store.get(key).unwrap().as_deref(),
            Some(encode_base64(&auto_bytes).as_str())
        );

        // Removing an absent custom cover is idempotent.
        scratch.store.remove_custom(key).unwrap();
    }

    #[test]
    fn clear_cache_removes_auto_entries_only_and_preserves_custom_covers() {
        let scratch = ScratchStore::new("clear", MAX_CACHE_BYTES);
        scratch
            .store
            .save_cache_bytes("auto_only", TINY_JPEG)
            .unwrap();
        scratch
            .store
            .save_cache_bytes("both_tiers", TINY_JPEG)
            .unwrap();
        scratch
            .store
            .save_custom_base64("both_tiers", &encode_base64(TINY_PNG))
            .unwrap();
        scratch
            .store
            .save_custom_base64("custom_only", &encode_base64(TINY_WEBP))
            .unwrap();

        scratch.store.clear_cache().unwrap();

        assert_eq!(
            scratch.store.has("auto_only").unwrap(),
            CoverHas {
                exists: false,
                custom: false,
            }
        );
        assert_eq!(
            scratch.store.has("both_tiers").unwrap(),
            CoverHas {
                exists: true,
                custom: true,
            }
        );
        assert_eq!(
            scratch.store.has("custom_only").unwrap(),
            CoverHas {
                exists: true,
                custom: true,
            }
        );
    }

    #[test]
    fn lru_eviction_protects_newest_entries_and_never_touches_custom_covers() {
        // Budget = 250 bytes: two 100-byte entries fit, a third triggers eviction of the oldest.
        let scratch = ScratchStore::new("lru", 250);
        let custom_data = sized_jpeg(500, 0x99);
        scratch
            .store
            .save_custom_base64("pinned_custom", &encode_base64(&custom_data))
            .unwrap();

        scratch
            .store
            .save_cache_bytes("oldest", &sized_jpeg(100, 0x01))
            .unwrap();
        scratch
            .store
            .save_cache_bytes("middle", &sized_jpeg(100, 0x02))
            .unwrap();
        set_file_mtime(&scratch.store.cache_path("oldest"), 1_000);
        set_file_mtime(&scratch.store.cache_path("middle"), 2_000);

        // Third 100-byte entry pushes total to 300 > 250 -> evicts "oldest" (100B), leaving 200B.
        scratch
            .store
            .save_cache_bytes("newest", &sized_jpeg(100, 0x03))
            .unwrap();

        assert!(!scratch.store.has("oldest").unwrap().exists);
        assert!(scratch.store.has("middle").unwrap().exists);
        assert!(scratch.store.has("newest").unwrap().exists);
        // Custom cover exceeding cache budget is completely untouched.
        assert_eq!(
            scratch.store.has("pinned_custom").unwrap(),
            CoverHas {
                exists: true,
                custom: true,
            }
        );
        assert_eq!(
            scratch.store.get("pinned_custom").unwrap().as_deref(),
            Some(encode_base64(&custom_data).as_str())
        );

        // Reading "middle" updates its mtime so adding another 100-byte entry evicts "newest"
        // (after manually ageing "newest" below "middle").
        set_file_mtime(&scratch.store.cache_path("newest"), 1_500);
        assert!(scratch.store.get("middle").unwrap().is_some());
        scratch
            .store
            .save_cache_bytes("fourth", &sized_jpeg(100, 0x04))
            .unwrap();
        assert!(!scratch.store.has("newest").unwrap().exists);
        assert!(scratch.store.has("middle").unwrap().exists);
        assert!(scratch.store.has("fourth").unwrap().exists);
    }

    #[test]
    fn save_custom_validates_magic_bytes_and_size_cap() {
        let scratch = ScratchStore::new("validate", MAX_CACHE_BYTES);

        // JPEG, PNG, WebP (including optional data URI prefix) all succeed.
        assert!(
            scratch
                .store
                .save_custom_base64("k_jpg", &encode_base64(TINY_JPEG))
                .is_ok()
        );
        assert!(
            scratch
                .store
                .save_custom_base64(
                    "k_png",
                    &format!("data:image/png;base64,{}", encode_base64(TINY_PNG))
                )
                .is_ok()
        );
        assert!(
            scratch
                .store
                .save_custom_base64("k_webp", &encode_base64(TINY_WEBP))
                .is_ok()
        );

        // Unsupported formats (HTML, GIF, SVG, random bytes, truncated headers) are rejected.
        for bad in [
            b"<html>not an image</html>".as_slice(),
            b"GIF89a\x01\x00\x01\x00".as_slice(),
            b"<svg xmlns='http://www.w3.org/2000/svg'/>".as_slice(),
            &[0xFF, 0xD8],
            b"RIFF\x04\x00\x00\x00WAVE".as_slice(),
        ] {
            assert!(
                scratch
                    .store
                    .save_custom_base64("bad_fmt", &encode_base64(bad))
                    .is_err()
            );
        }

        // Invalid base64 or empty payload is rejected.
        assert!(scratch.store.save_custom_base64("bad_b64", "").is_err());
        assert!(
            scratch
                .store
                .save_custom_base64("bad_b64", "!!!not-base64!!!")
                .is_err()
        );

        // Payloads exceeding MAX_HOST_CUSTOM_IMAGE_BYTES (4 MiB) are rejected.
        let oversized = sized_jpeg(MAX_HOST_CUSTOM_IMAGE_BYTES + 1, 0x55);
        assert!(
            scratch
                .store
                .save_custom_base64("too_big", &encode_base64(&oversized))
                .is_err()
        );
        assert!(!scratch.store.has("too_big").unwrap().exists);

        // Exact 4 MiB boundary is accepted.
        let exact = sized_jpeg(MAX_HOST_CUSTOM_IMAGE_BYTES, 0x44);
        let res = scratch
            .store
            .save_custom_base64("exact_cap", &encode_base64(&exact))
            .unwrap();
        assert_eq!(res.bytes, MAX_HOST_CUSTOM_IMAGE_BYTES as u64);
    }

    #[test]
    fn base64_round_trips_all_padding_lengths() {
        for len in 0..=16 {
            let data: Vec<u8> = (0..len).map(|i| (i * 37 + 13) as u8).collect();
            let encoded = encode_base64(&data);
            if len == 0 {
                assert!(encoded.is_empty());
            } else {
                assert_eq!(decode_base64(&encoded, 64).unwrap(), data);
            }
        }
    }

    #[test]
    fn parses_java_json_responses() {
        assert_eq!(
            parse_fetch_result(r#"{"ok":true,"bytes":12345}"#),
            CoverFetchResult {
                ok: true,
                bytes: Some(12345),
                error: None,
            }
        );
        assert_eq!(
            parse_extract_result(r#"{"ok":true,"layer":"embedded","durationMs":90000}"#),
            CoverExtractResult {
                ok: true,
                layer: Some(CoverLayer::Embedded),
                duration_ms: Some(90_000),
                error: None,
            }
        );
        assert_eq!(
            parse_extract_result(r#"{"ok":true,"layer":"frame","durationMs":120000}"#),
            CoverExtractResult {
                ok: true,
                layer: Some(CoverLayer::Frame),
                duration_ms: Some(120_000),
                error: None,
            }
        );
        assert_eq!(
            parse_save_custom_response(r#"{"ok":true,"bytes":4096}"#).unwrap(),
            CoverSaveResult {
                ok: true,
                bytes: 4096,
            }
        );
        assert!(parse_save_custom_response(r#"{"ok":false,"error":"bad image"}"#).is_err());
        let (c, f) = parse_dirs_json(r#"{"cacheDir":"/a/cache","customDir":"/a/files"}"#).unwrap();
        assert_eq!(c, PathBuf::from("/a/cache"));
        assert_eq!(f, PathBuf::from("/a/files"));
        assert_eq!(serialize_headers(None), "");
        assert_eq!(serialize_headers(Some(&BTreeMap::new())), "");
        let mut hdrs = BTreeMap::new();
        hdrs.insert("Cookie".to_owned(), "sid=1".to_owned());
        assert_eq!(serialize_headers(Some(&hdrs)), r#"{"Cookie":"sid=1"}"#);
    }

    #[test]
    fn run_blocking_completes_on_worker_pool_and_wakes_future() {
        fn noop_clone(p: *const ()) -> RawWaker {
            RawWaker::new(p, &VTABLE)
        }
        fn noop(_: *const ()) {}
        static VTABLE: RawWakerVTable = RawWakerVTable::new(noop_clone, noop, noop, noop);

        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut cx = Context::from_waker(&waker);
        let mut fut = Box::pin(run_blocking(|| Ok::<_, String>(42u32)));
        loop {
            match fut.as_mut().poll(&mut cx) {
                Poll::Ready(val) => {
                    assert_eq!(val.unwrap(), 42);
                    break;
                }
                Poll::Pending => thread::yield_now(),
            }
        }
    }

    #[cfg(not(target_os = "android"))]
    fn block_on_fut<F: Future>(fut: F) -> F::Output {
        fn noop_clone(p: *const ()) -> RawWaker {
            RawWaker::new(p, &VTABLE)
        }
        fn noop(_: *const ()) {}
        static VTABLE: RawWakerVTable = RawWakerVTable::new(noop_clone, noop, noop, noop);

        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut cx = Context::from_waker(&waker);
        let mut fut = Box::pin(fut);
        loop {
            match fut.as_mut().poll(&mut cx) {
                Poll::Ready(val) => return val,
                Poll::Pending => thread::yield_now(),
            }
        }
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn host_store_resolves_engine_thread_dirs_before_dispatching_to_worker_pool() {
        use nsh_core::element::{AppDirs, EngineContext};

        // Pure precedence check: cache_dir separates auto cache from roaming data_dir.
        let split = host_store_from_dirs(
            Some(PathBuf::from("local-cache")),
            Some(PathBuf::from("roaming-data")),
        );
        assert_eq!(
            split.cache_dir,
            PathBuf::from("local-cache").join(COVERS_SUBDIR)
        );
        assert_eq!(
            split.custom_dir,
            PathBuf::from("roaming-data")
                .join("files")
                .join(COVERS_SUBDIR)
        );

        let data_only = host_store_from_dirs(None, Some(PathBuf::from("roaming-data")));
        assert_eq!(
            data_only.cache_dir,
            PathBuf::from("roaming-data")
                .join("cache")
                .join(COVERS_SUBDIR)
        );

        // End-to-end async check: Covers::* captures EngineContext dirs on the calling thread so
        // WorkerPool threads persist into the configured data_dir rather than %TEMP%.
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("ntv-covers-ctx-{}-{seq}", std::process::id()));
        let cache_root = root.join("local-cache");
        let data_root = root.join("roaming-data");

        let mut dirs = AppDirs::default();
        dirs.cache_dir = Some(cache_root.clone());
        dirs.data_dir = Some(data_root.clone());
        let _guard = EngineContext::default().with(dirs).enter();

        let saved = block_on_fut(Covers::save_custom(
            "ctx_key".to_owned(),
            encode_base64(TINY_JPEG),
        ))
        .unwrap();
        assert!(saved.ok);
        assert!(
            data_root
                .join("files")
                .join(COVERS_SUBDIR)
                .join("ctx_key.jpg")
                .exists(),
            "custom cover must persist under engine data_dir, not %TEMP%"
        );

        let has = block_on_fut(Covers::has("ctx_key".to_owned())).unwrap();
        assert_eq!(
            has,
            CoverHas {
                exists: true,
                custom: true
            }
        );
        assert_eq!(
            block_on_fut(Covers::get("ctx_key".to_owned()))
                .unwrap()
                .as_deref(),
            Some(encode_base64(TINY_JPEG).as_str())
        );

        // Auto cache lives under cache_dir and clear_cache preserves custom covers.
        let auto_file = cache_root.join(COVERS_SUBDIR).join("auto_key.jpg");
        fs::create_dir_all(auto_file.parent().unwrap()).unwrap();
        fs::write(&auto_file, TINY_JPEG).unwrap();
        block_on_fut(Covers::clear_cache()).unwrap();
        assert!(!auto_file.exists());
        assert!(
            block_on_fut(Covers::has("ctx_key".to_owned()))
                .unwrap()
                .custom
        );

        block_on_fut(Covers::remove_custom("ctx_key".to_owned())).unwrap();
        assert!(
            !block_on_fut(Covers::has("ctx_key".to_owned()))
                .unwrap()
                .exists
        );

        let _ = fs::remove_dir_all(&root);
    }
}
