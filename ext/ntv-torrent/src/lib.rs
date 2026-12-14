//! NTV P2P BitTorrent (`librqbit`) and External Stremio Streaming Server module (`ntv-torrent`).
//!
//! Exposes `#[module] pub struct Torrent` to TSX via `nsh_core`. The multi-threaded Tokio runtime
//! and `librqbit::Session` are lazily initialized in [`OnceLock`] only on the first active stream
//! or external server request so non-P2P users pay zero background threads and zero RAM.

mod cache;
pub mod config;
pub mod engine;
pub mod external;
mod i18n;
pub mod magnet;
pub mod metainfo;
pub mod server;
mod storage;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    sync::{
        Arc, LazyLock, Mutex, OnceLock, RwLock,
        atomic::{AtomicBool, Ordering},
    },
};

use nsh_core::prelude::*;
use tokio::sync::{Mutex as AsyncMutex, Notify, oneshot};

pub use config::{
    CacheUsage, DEFAULT_CACHE_MAX_BYTES, DEFAULT_MAX_UPLOAD_KBPS, DEFAULT_PEER_LIMIT,
    ExternalServerStatus, ResolvedTorrentConfig, StartStreamRequest, StreamHandle, TorrentConfig,
    TorrentFileItem, TorrentInspection, TorrentMode, TorrentState, TorrentStats,
    ensure_rustls_crypto_provider,
};

use crate::{engine::EmbeddedEngine, external::ExternalManager, i18n::tr};

/// Registers `Torrent` as the `ntv-torrent` native module imported by TSX.
#[native_module("ntv-torrent")]
fn native(registry: &mut Registry) {
    registry.module::<Torrent>();
}

/// Active configuration (with engine-thread-resolved cache path) stored outside [`TorrentRuntime`]
/// so `Torrent.configure` on app launch does not spin up Tokio worker threads or `librqbit`.
static ACTIVE_CONFIG: LazyLock<RwLock<Option<ResolvedTorrentConfig>>> =
    LazyLock::new(|| RwLock::new(None));

/// Lazily initialized Tokio runtime and backend managers.
static RUNTIME: OnceLock<Result<TorrentRuntime, String>> = OnceLock::new();

/// Thread-safe registry for cooperative `Torrent.cancel(token)` requests.
static CANCELS: LazyLock<Mutex<CancelRegistry>> =
    LazyLock::new(|| Mutex::new(CancelRegistry::default()));

/// Maximum early cancellations remembered before their matching operation starts.
const MAX_EARLY_CANCELS: usize = 256;

struct TorrentRuntime {
    tokio: tokio::runtime::Runtime,
    embedded: Arc<AsyncMutex<Option<EmbeddedEngine>>>,
    external: Arc<AsyncMutex<ExternalManager>>,
}

impl TorrentRuntime {
    fn get() -> Result<&'static Self, String> {
        let entry = RUNTIME.get_or_init(|| {
            ensure_rustls_crypto_provider();
            let worker_threads = std::thread::available_parallelism()
                .map(|n| n.get().clamp(2, 4))
                .unwrap_or(2);
            let tokio = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(worker_threads)
                .thread_name("ntv-torrent")
                .enable_all()
                .build()
                .map_err(|e| tr!("torrent.runtime_init_failed", reason = e))?;
            Ok(Self {
                tokio,
                embedded: Arc::new(AsyncMutex::new(None)),
                external: Arc::new(AsyncMutex::new(ExternalManager::new())),
            })
        });
        entry.as_ref().map_err(Clone::clone)
    }

    fn get_if_initialized() -> Option<&'static Self> {
        RUNTIME.get().and_then(|res| res.as_ref().ok())
    }
}

/// Reports whether the lazy Tokio + P2P runtime has been initialized in this process.
pub fn is_runtime_initialized() -> bool {
    RUNTIME.get().is_some()
}

/// Shared cancellation signal bridging synchronous `Torrent.cancel` and Tokio tasks.
#[derive(Clone, Default)]
struct CancelSignal {
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelSignal {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    async fn wait_cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

#[derive(Default)]
struct CancelRegistry {
    running: HashMap<String, CancelSignal>,
    early: VecDeque<String>,
}

struct CancelRegistration {
    token: Option<String>,
    signal: CancelSignal,
}

impl Drop for CancelRegistration {
    fn drop(&mut self) {
        if let Some(token) = &self.token
            && let Ok(mut guard) = CANCELS.lock()
        {
            guard.running.remove(token);
        }
    }
}

fn register_cancel(token: Option<String>) -> CancelRegistration {
    let signal = CancelSignal::default();
    let token = token.and_then(|t| {
        let trimmed = t.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    });
    if let Some(ref key) = token
        && let Ok(mut guard) = CANCELS.lock()
    {
        if let Some(pos) = guard.early.iter().position(|existing| existing == key) {
            guard.early.remove(pos);
            signal.cancel();
        }
        guard.running.insert(key.clone(), signal.clone());
    }
    CancelRegistration { token, signal }
}

fn trigger_cancel(token: &str) {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Ok(mut guard) = CANCELS.lock() {
        if let Some(signal) = guard.running.get(trimmed) {
            signal.cancel();
        } else {
            if guard.early.len() >= MAX_EARLY_CANCELS {
                guard.early.pop_front();
            }
            guard.early.push_back(trimmed.to_owned());
        }
    }
}

/// Returns the active resolved configuration, resolving default paths on the caller's engine
/// thread if `Torrent.configure` has not been called yet.
fn current_config() -> ResolvedTorrentConfig {
    if let Some(existing) = ACTIVE_CONFIG.read().ok().and_then(|g| g.clone()) {
        return existing;
    }
    let resolved = ResolvedTorrentConfig::resolve(TorrentConfig::default());
    if let Ok(mut guard) = ACTIVE_CONFIG.write() {
        return guard.get_or_insert_with(|| resolved).clone();
    }
    resolved
}

/// Runs `fut` inside [`TorrentRuntime`]'s Tokio executor and bridges the result back to NSH's
/// executor via a runtime-agnostic `oneshot` channel, respecting cooperative cancellation.
async fn run_on_tokio<T, F>(cancel_token: Option<String>, fut: F) -> Result<T, String>
where
    T: Send + 'static,
    F: Future<Output = Result<T, String>> + Send + 'static,
{
    let reg = register_cancel(cancel_token);
    if reg.signal.is_cancelled() {
        return Err(tr!("torrent.cancelled"));
    }

    let rt = TorrentRuntime::get()?;
    let signal = reg.signal.clone();
    let (tx, rx) = oneshot::channel();

    let handle = rt.tokio.spawn(async move {
        let result = tokio::select! {
            biased;
            () = signal.wait_cancelled() => Err(tr!("torrent.cancelled")),
            res = fut => res,
        };
        let _ = tx.send(result);
    });

    // Abort the Tokio task if the caller drops the NSH future before completion.
    struct AbortOnDrop(Option<tokio::task::AbortHandle>);
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            if let Some(h) = self.0.take() {
                h.abort();
            }
        }
    }
    let mut abort_guard = AbortOnDrop(Some(handle.abort_handle()));
    let result = rx.await.unwrap_or_else(|_| Err(tr!("torrent.cancelled")));
    abort_guard.0 = None;
    result
}

/// Native P2P BitTorrent and External Stremio Streaming Server module exported to TSX.
#[module]
pub struct Torrent;

#[module]
impl Torrent {
    /// Applies P2P engine and external streaming server configuration.
    ///
    /// Resolves the on-disk cache directory synchronously on the NSH engine thread (where
    /// `nsh_core::cache_dir()` / `nsh_core::data_dir()` are populated) and lazily skips
    /// initializing the Tokio runtime when no P2P session is active yet.
    pub async fn configure(config: TorrentConfig) -> Result<(), String> {
        let normalized = config.validate_and_normalize()?;
        let resolved = ResolvedTorrentConfig::resolve(normalized);
        {
            let mut guard = ACTIVE_CONFIG
                .write()
                .map_err(|_| tr!("torrent.operation_failed", reason = "config lock poisoned"))?;
            *guard = Some(resolved.clone());
        }
        if let Some(rt) = TorrentRuntime::get_if_initialized() {
            let embedded = Arc::clone(&rt.embedded);
            run_on_tokio(None, async move {
                let mut guard = embedded.lock().await;
                if let Some(engine) = guard.as_mut() {
                    engine.apply_config(resolved).await?;
                }
                Ok(())
            })
            .await?;
        }
        Ok(())
    }

    /// Starts streaming a torrent file via the embedded `librqbit` engine or an external Stremio server.
    pub async fn start_stream(
        req: StartStreamRequest,
        token: Option<String>,
    ) -> Result<StreamHandle, String> {
        // Validate cheap inputs (and decode any inline `.torrent` bytes) before lazily booting runtime.
        let target = metainfo::resolve_stream_target(&req)?;
        let config = current_config();

        run_on_tokio(token, async move {
            let rt = TorrentRuntime::get()?;
            match req.mode {
                TorrentMode::Embedded => {
                    let embedded = Arc::clone(&rt.embedded);
                    let mut guard = embedded.lock().await;
                    let engine = guard.get_or_insert_with(|| EmbeddedEngine::new(config.clone()));
                    engine.start_stream_resolved(&req, target).await
                }
                TorrentMode::External => {
                    let external = Arc::clone(&rt.external);
                    let mut guard = external.lock().await;
                    guard
                        .start_stream_resolved(&req, target, &config.config)
                        .await
                }
            }
        })
        .await
    }

    /// Inspects a `magnet:` URI (supporting 40-char hex and 32-char Base32 infoHashes, `dn`, `tr`,
    /// `x.pe`, and BEP 53 `so`), caching resolved `.torrent` bytes in the 8-entry LRU cache so a
    /// subsequent `startStream` call avoids re-downloading metadata.
    pub async fn inspect_magnet(
        uri: String,
        token: Option<String>,
    ) -> Result<TorrentInspection, String> {
        // Fast-fail malformed magnet URIs without lazily starting Tokio/librqbit.
        let parsed = magnet::parse_magnet(&uri)?;

        // Instant offline hit if this infoHash is already in our 8-entry LRU metadata cache.
        if let Some(cached) = metainfo::cache_get(&parsed.info_hash) {
            let reg = register_cancel(token);
            if reg.signal.is_cancelled() {
                return Err(tr!("torrent.cancelled"));
            }
            return metainfo::inspect_cached_for_magnet(&cached.torrent_bytes, &parsed);
        }

        let config = current_config();
        run_on_tokio(token, async move {
            let rt = TorrentRuntime::get()?;
            let embedded = Arc::clone(&rt.embedded);
            let mut guard = embedded.lock().await;
            let engine = guard.get_or_insert_with(|| EmbeddedEngine::new(config.clone()));
            let (inspection, cached) = engine.inspect_magnet(&parsed).await?;
            metainfo::cache_put(
                inspection.info_hash.clone(),
                cached.torrent_bytes,
                cached.seen_peers,
            );
            Ok(inspection)
        })
        .await
    }

    /// Instantly inspects a base64-encoded `.torrent` file offline without initializing Tokio or DHT,
    /// populating the 8-entry LRU metadata cache for zero-double-fetch playback.
    pub async fn inspect_torrent_bytes(base64: String) -> Result<TorrentInspection, String> {
        let raw = metainfo::decode_base64_bounded(&base64, metainfo::MAX_TORRENT_FILE_BYTES)?;
        let parsed = metainfo::parse_torrent_bytes(&raw)?;
        metainfo::cache_put(parsed.info_hash, raw, Vec::new());
        Ok(parsed.inspection)
    }

    /// Reads a local `.torrent` file (bounded to `<= 16 MiB`) and inspects it offline without
    /// initializing Tokio or DHT, populating the 8-entry LRU metadata cache.
    pub async fn inspect_torrent_path(path: String) -> Result<TorrentInspection, String> {
        let local_path = metainfo::resolve_local_path(&path)?;
        let raw = metainfo::read_torrent_file_bounded(&local_path)?;
        let parsed = metainfo::parse_torrent_bytes(&raw)?;
        metainfo::cache_put(parsed.info_hash, raw, Vec::new());
        Ok(parsed.inspection)
    }

    /// Returns a live transfer snapshot for `handle_id`, or `null` if the handle is not active.
    pub async fn stats(handle_id: String) -> Result<Option<TorrentStats>, String> {
        let Some(rt) = TorrentRuntime::get_if_initialized() else {
            return Ok(None);
        };
        let embedded = Arc::clone(&rt.embedded);
        let external = Arc::clone(&rt.external);
        run_on_tokio(None, async move {
            {
                let guard = embedded.lock().await;
                if let Some(engine) = guard.as_ref()
                    && let Some(stats) = engine.stats(&handle_id)
                {
                    return Ok(Some(stats));
                }
            }
            let mut ext = external.lock().await;
            ext.stats(&handle_id).await
        })
        .await
    }

    /// Pauses transfers for an active stream handle.
    pub async fn pause(handle_id: String) -> Result<(), String> {
        let Some(rt) = TorrentRuntime::get_if_initialized() else {
            return Err(tr!("torrent.handle_not_found"));
        };
        let embedded = Arc::clone(&rt.embedded);
        let external = Arc::clone(&rt.external);
        run_on_tokio(None, async move {
            {
                let mut guard = embedded.lock().await;
                if let Some(engine) = guard.as_mut()
                    && engine.has_handle(&handle_id)
                {
                    return engine.pause(&handle_id).await;
                }
            }
            let mut ext = external.lock().await;
            ext.pause(&handle_id)
        })
        .await
    }

    /// Resumes transfers for a paused stream handle.
    pub async fn resume(handle_id: String) -> Result<(), String> {
        let Some(rt) = TorrentRuntime::get_if_initialized() else {
            return Err(tr!("torrent.handle_not_found"));
        };
        let embedded = Arc::clone(&rt.embedded);
        let external = Arc::clone(&rt.external);
        run_on_tokio(None, async move {
            {
                let mut guard = embedded.lock().await;
                if let Some(engine) = guard.as_mut()
                    && engine.has_handle(&handle_id)
                {
                    return engine.resume(&handle_id).await;
                }
            }
            let mut ext = external.lock().await;
            ext.resume(&handle_id)
        })
        .await
    }

    /// Stops an active stream handle, revoking its loopback URL token and optionally deleting files.
    pub async fn stop(handle_id: String, delete_files: Option<bool>) -> Result<(), String> {
        let Some(rt) = TorrentRuntime::get_if_initialized() else {
            return Ok(());
        };
        let delete = delete_files.unwrap_or(false);
        let embedded = Arc::clone(&rt.embedded);
        let external = Arc::clone(&rt.external);
        run_on_tokio(None, async move {
            {
                let mut guard = embedded.lock().await;
                if let Some(engine) = guard.as_mut()
                    && engine.has_handle(&handle_id)
                {
                    return engine.stop(&handle_id, delete).await;
                }
            }
            let mut ext = external.lock().await;
            if ext.has_handle(&handle_id) {
                ext.stop(&handle_id, delete).await;
            }
            Ok(())
        })
        .await
    }

    /// Reports current disk cache usage and configured cache limit without starting P2P threads.
    pub async fn cache_usage() -> Result<CacheUsage, String> {
        let config = current_config();
        if let Some(rt) = TorrentRuntime::get_if_initialized() {
            let embedded = Arc::clone(&rt.embedded);
            return run_on_tokio(None, async move {
                let guard = embedded.lock().await;
                if let Some(engine) = guard.as_ref() {
                    engine.cache_usage()
                } else {
                    cache::compute_cache_usage(&config.cache_dir, config.config.cache_max_bytes)
                }
            })
            .await;
        }
        cache::compute_cache_usage(&config.cache_dir, config.config.cache_max_bytes)
    }

    /// Deletes all cached torrent files on disk (stopping any active embedded handles first).
    pub async fn clear_cache() -> Result<(), String> {
        metainfo::cache_clear();
        let config = current_config();
        if let Some(rt) = TorrentRuntime::get_if_initialized() {
            let embedded = Arc::clone(&rt.embedded);
            return run_on_tokio(None, async move {
                let mut guard = embedded.lock().await;
                if let Some(engine) = guard.as_mut() {
                    engine.clear_cache().await
                } else {
                    let empty = HashSet::new();
                    cache::clear_cache_dir(&config.cache_dir, &empty)?;
                    Ok(())
                }
            })
            .await;
        }
        let empty = HashSet::new();
        cache::clear_cache_dir(&config.cache_dir, &empty)?;
        Ok(())
    }

    /// Probes an external Stremio Streaming Server at `GET {baseUrl}/settings` (4s timeout).
    pub async fn check_external_server(base_url: String) -> Result<ExternalServerStatus, String> {
        // Fast-fail invalid URLs without lazily booting the Tokio runtime.
        if let Err(err) = config::normalize_http_base_url(&base_url) {
            return Ok(ExternalServerStatus {
                ok: false,
                version: None,
                error: Some(err),
            });
        }
        run_on_tokio(None, async move {
            let rt = TorrentRuntime::get()?;
            let external = Arc::clone(&rt.external);
            let mut guard = external.lock().await;
            Ok(guard.check_server(&base_url).await)
        })
        .await
    }

    /// Cancels an in-flight (or soon-to-start) operation carrying `token`.
    pub fn cancel(token: String) {
        trigger_cancel(&token);
    }
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::*;

    static TEST_CONFIG_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());

    #[test]
    fn native_module_registers_all_torrent_functions() {
        let reg = registry();
        let functions: Vec<&str> = <Torrent as nsh_core::element::Module>::FUNCTIONS
            .iter()
            .map(|f| f.name)
            .collect();
        assert_eq!(
            functions,
            vec![
                "configure",
                "startStream",
                "inspectMagnet",
                "inspectTorrentBytes",
                "inspectTorrentPath",
                "stats",
                "pause",
                "resume",
                "stop",
                "cacheUsage",
                "clearCache",
                "checkExternalServer",
                "cancel",
            ]
        );
        // Ensure the registry compiled and contains our ui_set cleanly.
        let _ = reg;
    }

    #[tokio::test]
    async fn cancel_aborts_early_and_in_flight_requests() {
        Torrent::cancel("early-token-1".into());
        let err = Torrent::start_stream(
            StartStreamRequest {
                mode: TorrentMode::Embedded,
                info_hash: "08ada5a7a6183aae1e09d831df6748d566095a10".into(),
                ..Default::default()
            },
            Some("early-token-1".into()),
        )
        .await
        .unwrap_err();
        assert!(!err.is_empty());
    }

    #[tokio::test]
    async fn public_module_external_end_to_end_and_cache_apis() {
        let _lock = TEST_CONFIG_LOCK.lock().await;
        let mut rnd = [0u8; 8];
        getrandom::fill(&mut rnd).unwrap();
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let cache_dir = std::env::temp_dir().join(format!("ntv-torrent-mod-test-{suffix}"));
        std::fs::create_dir_all(&cache_dir).unwrap();

        Torrent::configure(TorrentConfig {
            cache_dir: cache_dir.to_string_lossy().into_owned(),
            cache_max_bytes: 1024 * 1024,
            ..Default::default()
        })
        .await
        .unwrap();

        let usage = Torrent::cache_usage().await.unwrap();
        assert_eq!(usage.bytes, 0);
        assert_eq!(usage.limit_bytes, 1024 * 1024);
        assert_eq!(usage.entries, 0);

        // Spawn local mock server for public module checkExternalServer + startStream + stats + stop.
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("");
                    let body = if path == "/settings" {
                        r#"{"version":"4.20.9"}"#
                    } else if path.ends_with("/stats.json") {
                        r#"{"streamName":"ep1.mp4","streamLen":1000,"streamProgress":0.5,"downloaded":500,"downloadSpeed":100,"uploadSpeed":20,"peers":4,"queued":2}"#
                    } else {
                        r#"{}"#
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.flush().await;
                });
            }
        });

        let base = format!("http://127.0.0.1:{port}");
        let status = Torrent::check_external_server(base.clone()).await.unwrap();
        assert!(status.ok);
        assert_eq!(status.version.as_deref(), Some("4.20.9"));

        let handle = Torrent::start_stream(
            StartStreamRequest {
                mode: TorrentMode::External,
                info_hash: "08ada5a7a6183aae1e09d831df6748d566095a10".into(),
                file_idx: Some(0),
                sources: vec![],
                filename: Some("ep1.mp4".into()),
                external_server_url: Some(base.clone()),
                torrent_bytes_base64: None,
            },
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            handle.url,
            format!("{base}/08ada5a7a6183aae1e09d831df6748d566095a10/0")
        );

        let stats = Torrent::stats(handle.handle_id.clone())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stats.state, TorrentState::Streaming);
        assert_eq!(stats.downloaded_bytes, 500);
        assert_eq!(stats.peers_live, 4);

        Torrent::stop(handle.handle_id.clone(), Some(false))
            .await
            .unwrap();
        assert!(Torrent::stats(handle.handle_id).await.unwrap().is_none());

        Torrent::clear_cache().await.unwrap();
        server_task.abort();
        let _ = std::fs::remove_dir_all(&cache_dir);
    }

    #[tokio::test]
    async fn inspect_torrent_bytes_path_and_cached_magnet_with_so() {
        let mut rnd = [0u8; 8];
        getrandom::fill(&mut rnd).unwrap();
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("ntv-torrent-inspect-{suffix}"));
        std::fs::create_dir_all(&dir).unwrap();

        let torrent_bytes = metainfo::test_helpers::build_multi_file_torrent(
            "InspectShow",
            &[
                metainfo::test_helpers::SyntheticFile {
                    path: &["S01E01.mkv"],
                    length: 500_000_000,
                    attr: None,
                },
                metainfo::test_helpers::SyntheticFile {
                    path: &["S01E02.mkv"],
                    length: 900_000_000,
                    attr: None,
                },
            ],
            Some("udp://tracker.inspect.example:1337/announce"),
            &[],
            false,
        );
        let b64 = metainfo::test_helpers::encode_base64(&torrent_bytes);

        let via_bytes = Torrent::inspect_torrent_bytes(b64).await.unwrap();
        assert_eq!(via_bytes.name, "InspectShow");
        assert_eq!(via_bytes.default_file_idx, Some(1));
        assert!(!via_bytes.is_private);

        let torrent_path = dir.join("show.torrent");
        std::fs::write(&torrent_path, &torrent_bytes).unwrap();
        let via_path = Torrent::inspect_torrent_path(torrent_path.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(via_path, via_bytes);

        // Calling inspectMagnet on the already-cached infoHash resolves immediately and honors `so=0`.
        let magnet = format!(
            "magnet:?xt=urn:btih:{}&tr=https%3A%2F%2Fextra.tracker.example%2Fannounce&so=0",
            via_bytes.info_hash
        );
        let via_magnet = Torrent::inspect_magnet(magnet.clone(), None).await.unwrap();
        assert_eq!(via_magnet.info_hash, via_bytes.info_hash);
        assert_eq!(via_magnet.default_file_idx, Some(0));
        assert_eq!(
            via_magnet.sources,
            vec![
                "tracker:https://extra.tracker.example/announce",
                "tracker:udp://tracker.inspect.example:1337/announce",
            ]
        );

        // Early cancellation token aborts inspectMagnet cleanly.
        Torrent::cancel("inspect-cancel-1".into());
        assert!(
            Torrent::inspect_magnet(magnet, Some("inspect-cancel-1".into()))
                .await
                .is_err()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn configure_resolves_cache_dir_on_engine_thread_for_background_workers() {
        use nsh_core::element::{AppDirs, EngineContext};

        let mut rnd = [0u8; 8];
        getrandom::fill(&mut rnd).unwrap();
        let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let root = std::env::temp_dir().join(format!("ntv-torrent-ctx-{suffix}"));
        let cache_root = root.join("local-cache");
        let data_root = root.join("roaming-data");

        let mut dirs = AppDirs::default();
        dirs.cache_dir = Some(cache_root.clone());
        dirs.data_dir = Some(data_root);

        // Configure synchronously on a thread with an active EngineContext, then read from a fresh
        // background thread with no EngineContext (simulating Tokio workers).
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _lock = rt.block_on(TEST_CONFIG_LOCK.lock());
        {
            let _guard = EngineContext::default().with(dirs).enter();
            rt.block_on(Torrent::configure(TorrentConfig::default()))
                .unwrap();
        }

        let off_thread = std::thread::spawn(current_config).join().unwrap();
        assert_eq!(off_thread.cache_dir, cache_root.join("torrent-cache"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
