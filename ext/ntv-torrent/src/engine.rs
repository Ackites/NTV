//! Embedded BitTorrent streaming engine backed by `librqbit` 9.1 and [`LoopbackServer`].
//!
//! Enforces the single active streaming torrent policy, selects the main video file when
//! `fileIdx` is omitted, serves sequential pieces via the loopback HTTP Range server, and
//! maintains the configured disk cache budget with LRU eviction protecting the active handle.

use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use librqbit::dht::Id20;
use librqbit::storage::StorageFactoryExt;
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, DhtSessionConfig, ListenerMode,
    ListenerOptions, ManagedTorrent, Session, SessionOptions, TorrentStats as RqbitStats,
    TorrentStatsState as RqbitState, api::TorrentIdOrHash,
};
use tokio::time::timeout;

use crate::{
    cache,
    config::{
        CacheUsage, ResolvedTorrentConfig, StartStreamRequest, StreamHandle, TorrentConfig,
        TorrentInspection, TorrentMode, TorrentState, TorrentStats, ensure_rustls_crypto_provider,
    },
    i18n::tr,
    magnet::{self, ParsedMagnet, TorrentFileEntry},
    metainfo::{self, CachedTorrent, ResolvedStreamTarget},
    server::{LoopbackServer, OpenedStream, StreamOpenError, StreamOpenFuture, StreamSource},
    storage::SanitizingStorageFactory,
};

/// Maximum time spent waiting for magnet metadata before surfacing a timeout error.
const METADATA_TIMEOUT: Duration = Duration::from_secs(60);
/// Minimum downloaded bytes before transitioning from `Buffering` to `Streaming` on large files.
const STREAMING_READY_BYTES: u64 = 2 * 1024 * 1024;

static NEXT_HANDLE_ID: AtomicU64 = AtomicU64::new(1);

struct EmbeddedHandle {
    handle_id: String,
    torrent_id: usize,
    info_hash: String,
    torrent: Arc<ManagedTorrent>,
    file_idx: usize,
    file_name: String,
    file_size: u64,
    url_token: String,
}

/// Adapts a `librqbit` [`ManagedTorrent`] into [`StreamSource`] for [`LoopbackServer`].
struct TorrentStreamSource {
    torrent: Arc<ManagedTorrent>,
}

impl StreamSource for TorrentStreamSource {
    fn open(&self, file_idx: usize) -> StreamOpenFuture {
        let torrent = Arc::clone(&self.torrent);
        Box::pin(async move {
            let file_meta = torrent
                .with_metadata(|m| {
                    m.file_infos.get(file_idx).map(|fi| {
                        let name = fi
                            .relative_filename
                            .file_name()
                            .and_then(|n| n.to_str())
                            .filter(|n| !n.is_empty())
                            .map(str::to_owned)
                            .unwrap_or_else(|| fi.relative_filename.to_string_lossy().into_owned());
                        (fi.len, name)
                    })
                })
                .map_err(|e| StreamOpenError::Unavailable(e.to_string()))?;

            let Some((size, name)) = file_meta else {
                return Err(StreamOpenError::NotFound);
            };

            let stream = torrent
                .stream(file_idx)
                .await
                .map_err(|e| StreamOpenError::Unavailable(e.to_string()))?;

            Ok(OpenedStream {
                stream: Box::new(stream),
                size,
                name,
            })
        })
    }
}

/// Stateful embedded P2P engine holding a lazy `librqbit::Session` and loopback Range server.
pub struct EmbeddedEngine {
    config: ResolvedTorrentConfig,
    session: Option<Arc<Session>>,
    server: Option<LoopbackServer>,
    handles: HashMap<String, EmbeddedHandle>,
    active_handle_id: Option<String>,
}

impl EmbeddedEngine {
    pub fn new(config: ResolvedTorrentConfig) -> Self {
        Self {
            config,
            session: None,
            server: None,
            handles: HashMap::new(),
            active_handle_id: None,
        }
    }

    /// Applies updated configuration dynamically (rate limit & cache budget immediately;
    /// tears down the `Session` only when `cache_dir`, `dht_enabled`, or `utp_enabled` change).
    pub async fn apply_config(&mut self, next: ResolvedTorrentConfig) -> Result<(), String> {
        let needs_restart = self.config.session_needs_restart(&next);
        self.config = next;

        if needs_restart {
            self.shutdown_session().await;
        } else if let Some(session) = &self.session {
            session
                .ratelimits
                .set_upload_bps(self.config.config.upload_limit_bps());
        }

        self.evict_cache(None).await;
        Ok(())
    }

    /// Resolves metadata for a parsed `magnet:` URI via `librqbit` `list_only: true` and returns
    /// both the public [`TorrentInspection`] and raw `.torrent` bytes + seen peers for LRU caching.
    pub async fn inspect_magnet(
        &mut self,
        parsed: &ParsedMagnet,
    ) -> Result<(TorrentInspection, CachedTorrent), String> {
        ensure_rustls_crypto_provider();
        let built = magnet::build_magnet(
            &parsed.info_hash,
            &parsed.sources,
            parsed.display_name.as_deref(),
        )?;
        let id20 = parse_id20(&built.info_hash)?;
        let session = self.ensure_session().await?;

        if let Some(existing) = session.get(TorrentIdOrHash::Hash(id20)) {
            return inspection_from_managed(&existing, &built.info_hash, parsed);
        }

        let list_opts = AddTorrentOptions {
            list_only: true,
            initial_peers: (!built.initial_peers.is_empty()).then(|| built.initial_peers.clone()),
            ..Default::default()
        };
        let resp = timeout(
            METADATA_TIMEOUT,
            session.add_torrent(AddTorrent::from_url(&built.uri), Some(list_opts)),
        )
        .await
        .map_err(|_| tr!("torrent.metadata_timeout"))?
        .map_err(|e| tr!("torrent.add_failed", reason = e))?;

        match resp {
            AddTorrentResponse::ListOnly(list) => {
                let (inspection, _) = metainfo::build_inspection_from_validated_info(
                    built.info_hash,
                    &list.info,
                    parsed.display_name.as_deref(),
                    parsed.sources.clone(),
                    parsed.select_only.as_deref(),
                )?;
                let cached = CachedTorrent {
                    torrent_bytes: list.torrent_bytes.to_vec(),
                    seen_peers: list.seen_peers,
                };
                Ok((inspection, cached))
            }
            AddTorrentResponse::AlreadyManaged(_, existing)
            | AddTorrentResponse::Added(_, existing) => {
                inspection_from_managed(&existing, &built.info_hash, parsed)
            }
        }
    }

    /// Starts (or reuses) sequential streaming for `req` and returns a loopback HTTP Range handle.
    pub async fn start_stream(&mut self, req: &StartStreamRequest) -> Result<StreamHandle, String> {
        let target = metainfo::resolve_stream_target(req)?;
        self.start_stream_resolved(req, target).await
    }

    /// Starts (or reuses) sequential streaming using a pre-validated [`ResolvedStreamTarget`],
    /// immediately loading from `AddTorrent::from_bytes` whenever inline or LRU-cached `.torrent`
    /// bytes are available.
    pub(crate) async fn start_stream_resolved(
        &mut self,
        req: &StartStreamRequest,
        target: ResolvedStreamTarget,
    ) -> Result<StreamHandle, String> {
        ensure_rustls_crypto_provider();
        let built =
            magnet::build_magnet(&target.info_hash, &target.sources, req.filename.as_deref())?;
        let id20 = parse_id20(&built.info_hash)?;

        let session = self.ensure_session().await?;

        // Single active streaming torrent policy: pause the previously active torrent if switching.
        if let Some(prev_id) = self.active_handle_id.as_deref()
            && let Some(prev) = self.handles.get(prev_id)
            && prev.info_hash != built.info_hash
            && let Err(err) = session.pause(&prev.torrent).await
        {
            log::warn!("ntv-torrent: pausing previous torrent failed: {err:#}");
        }

        // Evict oldest inactive cache entries before adding new data, deleting them from the
        // session first so open file handles close before removing directories on Windows.
        self.evict_cache(Some(&built.info_hash)).await;

        let peer_limit =
            (self.config.config.peer_limit > 0).then_some(self.config.config.peer_limit as usize);
        let initial_peers = (!built.initial_peers.is_empty()).then(|| built.initial_peers.clone());

        let (torrent, file_idx) = if let Some(existing) = session.get(TorrentIdOrHash::Hash(id20)) {
            if matches!(existing.stats().state, RqbitState::Initializing { .. }) {
                timeout(METADATA_TIMEOUT, existing.wait_until_initialized())
                    .await
                    .map_err(|_| tr!("torrent.metadata_timeout"))?
                    .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
            }
            let idx = select_file_from_managed(
                &existing,
                req.file_idx,
                req.filename.as_deref(),
                target.select_only.as_deref(),
            )?;
            let only_set = HashSet::from([idx]);
            session
                .update_only_files(&existing, &only_set)
                .await
                .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
            if matches!(
                existing.stats().state,
                RqbitState::Paused | RqbitState::Initializing { paused: true }
            ) {
                session
                    .unpause(&existing)
                    .await
                    .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
            }
            (existing, idx)
        } else if let (Some(cached), Some(parsed)) = (target.cached, target.parsed_torrent) {
            // Zero-double-fetch path: use inline or LRU-cached `.torrent` bytes immediately.
            let selected_idx = select_file_from_entries(
                &parsed.file_entries,
                req.file_idx,
                req.filename.as_deref(),
                target.select_only.as_deref(),
            )?;

            let mut merged_peers: Vec<SocketAddr> = built.initial_peers.clone();
            for addr in cached.seen_peers {
                if !merged_peers.contains(&addr) {
                    merged_peers.push(addr);
                }
            }

            // Respect BEP 27 private torrents: never append fallback public trackers.
            let extra_trackers = (!parsed.inspection.is_private).then(|| built.trackers.clone());

            let add_opts = AddTorrentOptions {
                paused: false,
                overwrite: true,
                only_files: Some(vec![selected_idx]),
                sub_folder: Some(built.info_hash.clone()),
                initial_peers: (!merged_peers.is_empty()).then_some(merged_peers),
                peer_limit,
                trackers: extra_trackers,
                ..Default::default()
            };
            let added = session
                .add_torrent(AddTorrent::from_bytes(cached.torrent_bytes), Some(add_opts))
                .await
                .map_err(|e| tr!("torrent.add_failed", reason = e))?;
            let handle = added
                .into_handle()
                .ok_or_else(|| tr!("torrent.add_failed", reason = "missing torrent handle"))?;
            (handle, selected_idx)
        } else if let Some(explicit_idx) = req.file_idx {
            let idx = explicit_idx as usize;
            let opts = AddTorrentOptions {
                paused: false,
                overwrite: true,
                only_files: Some(vec![idx]),
                sub_folder: Some(built.info_hash.clone()),
                initial_peers,
                peer_limit,
                ..Default::default()
            };
            let resp = timeout(
                METADATA_TIMEOUT,
                session.add_torrent(AddTorrent::from_url(&built.uri), Some(opts)),
            )
            .await
            .map_err(|_| tr!("torrent.metadata_timeout"))?
            .map_err(|e| tr!("torrent.add_failed", reason = e))?;
            let handle = resp
                .into_handle()
                .ok_or_else(|| tr!("torrent.add_failed", reason = "missing torrent handle"))?;
            if let Ok(bytes) = handle.with_metadata(|m| m.torrent_bytes.to_vec()) {
                metainfo::cache_put(built.info_hash.clone(), bytes, Vec::new());
            }
            (handle, idx)
        } else {
            // Resolve magnet metadata first so we can auto-select the main video file before
            // downloading any unrelated files from a multi-file pack.
            let list_opts = AddTorrentOptions {
                list_only: true,
                initial_peers: initial_peers.clone(),
                ..Default::default()
            };
            let list_resp = timeout(
                METADATA_TIMEOUT,
                session.add_torrent(AddTorrent::from_url(&built.uri), Some(list_opts)),
            )
            .await
            .map_err(|_| tr!("torrent.metadata_timeout"))?
            .map_err(|e| tr!("torrent.add_failed", reason = e))?;

            let list = match list_resp {
                AddTorrentResponse::ListOnly(list) => list,
                AddTorrentResponse::AlreadyManaged(_, existing)
                | AddTorrentResponse::Added(_, existing) => {
                    if matches!(existing.stats().state, RqbitState::Initializing { .. }) {
                        timeout(METADATA_TIMEOUT, existing.wait_until_initialized())
                            .await
                            .map_err(|_| tr!("torrent.metadata_timeout"))?
                            .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
                    }
                    let idx = select_file_from_managed(
                        &existing,
                        None,
                        req.filename.as_deref(),
                        target.select_only.as_deref(),
                    )?;
                    let only_set = HashSet::from([idx]);
                    session
                        .update_only_files(&existing, &only_set)
                        .await
                        .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
                    let (file_name, file_size) = file_details(&existing, idx)?;
                    return self
                        .register_handle(existing, built.info_hash, idx, file_name, file_size)
                        .await;
                }
            };

            metainfo::cache_put(
                built.info_hash.clone(),
                list.torrent_bytes.to_vec(),
                list.seen_peers.clone(),
            );

            let entries = entries_from_info(&list.info);
            let selected_idx = select_file_from_entries(
                &entries,
                None,
                req.filename.as_deref(),
                target.select_only.as_deref(),
            )?;

            let mut merged_peers: Vec<SocketAddr> = built.initial_peers.clone();
            for addr in list.seen_peers {
                if !merged_peers.contains(&addr) {
                    merged_peers.push(addr);
                }
            }

            let is_private = list.info.info().private;
            let extra_trackers = (!is_private).then(|| built.trackers.clone());

            let add_opts = AddTorrentOptions {
                paused: false,
                overwrite: true,
                only_files: Some(vec![selected_idx]),
                sub_folder: Some(built.info_hash.clone()),
                initial_peers: (!merged_peers.is_empty()).then_some(merged_peers),
                peer_limit,
                trackers: extra_trackers,
                ..Default::default()
            };
            let added = session
                .add_torrent(AddTorrent::from_bytes(list.torrent_bytes), Some(add_opts))
                .await
                .map_err(|e| tr!("torrent.add_failed", reason = e))?;
            let handle = added
                .into_handle()
                .ok_or_else(|| tr!("torrent.add_failed", reason = "missing torrent handle"))?;
            (handle, selected_idx)
        };

        let (file_name, file_size) = file_details(&torrent, file_idx)?;
        self.register_handle(torrent, built.info_hash, file_idx, file_name, file_size)
            .await
    }

    async fn register_handle(
        &mut self,
        torrent: Arc<ManagedTorrent>,
        info_hash: String,
        file_idx: usize,
        file_name: String,
        file_size: u64,
    ) -> Result<StreamHandle, String> {
        let server = self.ensure_server().await?;
        let source: Arc<dyn StreamSource> = Arc::new(TorrentStreamSource {
            torrent: Arc::clone(&torrent),
        });
        let url_token = server.register(source)?;
        let url = server.url_for(&url_token, file_idx, &file_name);

        let seq = NEXT_HANDLE_ID.fetch_add(1, Ordering::Relaxed);
        let short_hash = &info_hash[..8];
        let handle_id = format!("emb-{seq}-{short_hash}");

        let _ = cache::touch_entry(&self.config.cache_dir, &info_hash, cache::now_unix_ms());

        let entry = EmbeddedHandle {
            handle_id: handle_id.clone(),
            torrent_id: torrent.id(),
            info_hash,
            torrent,
            file_idx,
            file_name: file_name.clone(),
            file_size,
            url_token,
        };
        self.handles.insert(handle_id.clone(), entry);
        self.active_handle_id = Some(handle_id.clone());

        Ok(StreamHandle {
            handle_id,
            url,
            file_idx: u32::try_from(file_idx).unwrap_or(0),
            file_name,
            file_size,
            mode: TorrentMode::Embedded,
        })
    }

    /// Returns a live stats snapshot for `handle_id`, or `None` if unknown.
    pub fn stats(&self, handle_id: &str) -> Option<TorrentStats> {
        let handle = self.handles.get(handle_id)?;
        let raw = handle.torrent.stats();
        Some(map_librqbit_stats(
            &raw,
            handle.file_idx,
            &handle.file_name,
            handle.file_size,
        ))
    }

    /// Pauses the embedded torrent handle.
    pub async fn pause(&mut self, handle_id: &str) -> Result<(), String> {
        let handle = self
            .handles
            .get(handle_id)
            .ok_or_else(|| tr!("torrent.handle_not_found"))?;
        if let Some(session) = &self.session {
            session
                .pause(&handle.torrent)
                .await
                .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
        }
        Ok(())
    }

    /// Resumes the embedded torrent handle, pausing any other active torrent first.
    pub async fn resume(&mut self, handle_id: &str) -> Result<(), String> {
        let Some(target) = self.handles.get(handle_id) else {
            return Err(tr!("torrent.handle_not_found"));
        };
        let target_torrent = Arc::clone(&target.torrent);
        let target_hash = target.info_hash.clone();

        let Some(session) = self.session.as_ref().cloned() else {
            return Err(tr!("torrent.handle_not_found"));
        };

        // Single active torrent policy on resume as well.
        if let Some(prev_id) = self.active_handle_id.as_deref()
            && prev_id != handle_id
            && let Some(prev) = self.handles.get(prev_id)
            && prev.info_hash != target_hash
        {
            let _ = session.pause(&prev.torrent).await;
        }

        session
            .unpause(&target_torrent)
            .await
            .map_err(|e| tr!("torrent.operation_failed", reason = e))?;
        self.active_handle_id = Some(handle_id.to_owned());
        let _ = cache::touch_entry(&self.config.cache_dir, &target_hash, cache::now_unix_ms());
        Ok(())
    }

    /// Stops `handle_id`, revoking its loopback URL token and optionally deleting cached files.
    pub async fn stop(&mut self, handle_id: &str, delete_files: bool) -> Result<(), String> {
        let Some(handle) = self.handles.remove(handle_id) else {
            return Ok(());
        };
        if let Some(server) = &self.server {
            server.revoke(&handle.url_token);
        }
        if self.active_handle_id.as_deref() == Some(handle_id) {
            self.active_handle_id = None;
        }

        let still_referenced = self
            .handles
            .values()
            .any(|other| other.torrent_id == handle.torrent_id);

        if let Some(session) = self.session.as_ref().cloned() {
            if delete_files && !still_referenced {
                if let Err(err) = session
                    .delete(TorrentIdOrHash::Id(handle.torrent_id), true)
                    .await
                {
                    log::warn!("ntv-torrent: session delete failed: {err:#}");
                }
                let _ = cache::remove_entry(&self.config.cache_dir, &handle.info_hash);
            } else if !still_referenced {
                let _ = session.pause(&handle.torrent).await;
            }
        } else if delete_files {
            let _ = cache::remove_entry(&self.config.cache_dir, &handle.info_hash);
        }

        self.evict_cache(None).await;

        Ok(())
    }

    /// Returns whether `handle_id` belongs to the embedded engine.
    pub fn has_handle(&self, handle_id: &str) -> bool {
        self.handles.contains_key(handle_id)
    }

    /// Reports current disk cache usage and limit.
    pub fn cache_usage(&self) -> Result<CacheUsage, String> {
        cache::compute_cache_usage(&self.config.cache_dir, self.config.config.cache_max_bytes)
    }

    /// Stops all managed torrents and removes all cached torrent files on disk.
    pub async fn clear_cache(&mut self) -> Result<(), String> {
        let handle_ids: Vec<String> = self.handles.keys().cloned().collect();
        for id in handle_ids {
            let _ = self.stop(&id, true).await;
        }
        if let Some(session) = self.session.as_ref().cloned() {
            let all_ids: Vec<usize> =
                session.with_torrents(|iter| iter.map(|(id, _)| id).collect());
            for tid in all_ids {
                let _ = session.delete(TorrentIdOrHash::Id(tid), true).await;
            }
        }
        let empty = HashSet::new();
        cache::clear_cache_dir(&self.config.cache_dir, &empty)?;
        Ok(())
    }

    async fn ensure_session(&mut self) -> Result<Arc<Session>, String> {
        if let Some(existing) = &self.session {
            return Ok(Arc::clone(existing));
        }

        ensure_rustls_crypto_provider();
        let cache_dir = self.config.cache_dir.clone();
        tokio::fs::create_dir_all(&cache_dir)
            .await
            .map_err(|e| tr!("torrent.cache_io_failed", reason = e))?;

        let session = create_session_with_fallback(cache_dir, &self.config.config).await?;
        self.session = Some(Arc::clone(&session));
        Ok(session)
    }

    async fn ensure_server(&mut self) -> Result<&LoopbackServer, String> {
        if self.server.is_none() {
            let srv = LoopbackServer::start().await?;
            self.server = Some(srv);
        }
        self.server
            .as_ref()
            .ok_or_else(|| tr!("torrent.server_bind_failed", reason = "missing server"))
    }

    async fn shutdown_session(&mut self) {
        if let Some(server) = &self.server {
            for handle in self.handles.values() {
                server.revoke(&handle.url_token);
            }
        }
        self.handles.clear();
        self.active_handle_id = None;
        if let Some(session) = self.session.take() {
            session.cancellation_token().cancel();
        }
    }

    fn protected_info_hashes(&self, incoming: Option<&str>) -> HashSet<String> {
        let mut protected = HashSet::new();
        if let Some(active_id) = self.active_handle_id.as_deref()
            && let Some(active) = self.handles.get(active_id)
        {
            protected.insert(active.info_hash.clone());
        }
        if let Some(hash) = incoming {
            protected.insert(hash.to_owned());
        }
        protected
    }

    /// Evicts oldest inactive cache entries by detaching them from the active `librqbit::Session`
    /// first (closing open file handles) and then deleting their directories on disk.
    async fn evict_cache(&mut self, incoming: Option<&str>) {
        let protected = self.protected_info_hashes(incoming);
        let Ok(candidates) = cache::plan_lru_eviction(
            &self.config.cache_dir,
            self.config.config.cache_max_bytes,
            &protected,
        ) else {
            return;
        };
        if candidates.is_empty() {
            return;
        }
        if let Some(session) = self.session.as_ref().cloned() {
            self.forget_evicted(&session, &candidates).await;
        }
        let _ = cache::remove_entries(&self.config.cache_dir, &candidates);
    }

    async fn forget_evicted(&mut self, session: &Arc<Session>, evicted: &[String]) {
        if evicted.is_empty() {
            return;
        }
        let evicted_set: HashSet<&str> = evicted.iter().map(String::as_str).collect();
        let evicted_ids: Vec<String> = self
            .handles
            .values()
            .filter(|h| evicted_set.contains(h.info_hash.as_str()))
            .map(|h| h.handle_id.clone())
            .collect();
        let mut deleted_hashes = HashSet::new();
        for id in evicted_ids {
            if let Some(h) = self.handles.remove(&id) {
                if let Some(server) = &self.server {
                    server.revoke(&h.url_token);
                }
                let EmbeddedHandle {
                    torrent_id,
                    info_hash,
                    torrent,
                    ..
                } = h;
                drop(torrent);
                if deleted_hashes.insert(info_hash) {
                    let _ = session.delete(TorrentIdOrHash::Id(torrent_id), false).await;
                }
            }
        }
        for hash in evicted {
            if !deleted_hashes.contains(hash)
                && let Ok(id20) = parse_id20(hash)
            {
                let _ = session.delete(TorrentIdOrHash::Hash(id20), false).await;
            }
        }
    }
}

async fn create_session_with_fallback(
    cache_dir: PathBuf,
    config: &TorrentConfig,
) -> Result<Arc<Session>, String> {
    let mode = if config.utp_enabled {
        ListenerMode::TcpAndUtp
    } else {
        ListenerMode::TcpOnly
    };

    let build_opts = |listen: Option<ListenerOptions>, ipv4_only: bool| SessionOptions {
        dht: config.dht_enabled.then_some(DhtSessionConfig {
            bootstrap_addrs: None,
            port: None,
            // Never touch OS-level config directories (non-writable in Android sandboxes).
            persistence: None,
        }),
        fastresume: false,
        persistence: None,
        default_storage_factory: Some(SanitizingStorageFactory::default().boxed()),
        listen,
        ratelimits: config.limits_config(),
        peer_limit: (config.peer_limit > 0).then_some(config.peer_limit as usize),
        disable_local_service_discovery: true,
        ipv4_only,
        client_name_and_version: Some("NTV/1.1".to_owned()),
        ..Default::default()
    };

    let primary = build_opts(
        Some(ListenerOptions {
            mode,
            enable_upnp_port_forwarding: false,
            ..Default::default()
        }),
        false,
    );
    match Session::new_with_opts(cache_dir.clone(), primary).await {
        Ok(s) => Ok(s),
        Err(first_err) => {
            log::warn!(
                "ntv-torrent: dual-stack session init failed ({first_err:#}); retrying IPv4-only"
            );
            let ipv4 = build_opts(
                Some(ListenerOptions {
                    mode,
                    enable_upnp_port_forwarding: false,
                    ipv4_only: true,
                    ..Default::default()
                }),
                true,
            );
            match Session::new_with_opts(cache_dir.clone(), ipv4).await {
                Ok(s) => Ok(s),
                Err(_) => {
                    let outbound_only = build_opts(None, true);
                    Session::new_with_opts(cache_dir, outbound_only)
                        .await
                        .map_err(|e| tr!("torrent.session_init_failed", reason = e))
                }
            }
        }
    }
}

fn parse_id20(hex_hash: &str) -> Result<Id20, String> {
    hex_hash
        .parse::<Id20>()
        .map_err(|_| tr!("torrent.invalid_info_hash"))
}

fn entries_from_info(
    info: &librqbit::ValidatedTorrentMetaV1Info<librqbit::ByteBufOwned>,
) -> Vec<TorrentFileEntry> {
    info.iter_file_details()
        .enumerate()
        .map(|(index, fd)| TorrentFileEntry {
            index,
            path: fd.filename.to_pathbuf(),
            size: fd.len,
            is_padding: fd.attrs().padding,
        })
        .collect()
}

fn inspection_from_managed(
    torrent: &ManagedTorrent,
    info_hash: &str,
    parsed: &ParsedMagnet,
) -> Result<(TorrentInspection, CachedTorrent), String> {
    torrent
        .with_metadata(|m| {
            let (inspection, _) = metainfo::build_inspection_from_validated_info(
                info_hash.to_owned(),
                &m.info,
                parsed.display_name.as_deref(),
                parsed.sources.clone(),
                parsed.select_only.as_deref(),
            )?;
            Ok((
                inspection,
                CachedTorrent {
                    torrent_bytes: m.torrent_bytes.to_vec(),
                    seen_peers: Vec::new(),
                },
            ))
        })
        .map_err(|e| tr!("torrent.operation_failed", reason = e))?
}

fn select_file_from_entries(
    entries: &[TorrentFileEntry],
    explicit_idx: Option<u32>,
    filename_hint: Option<&str>,
    select_only: Option<&[usize]>,
) -> Result<usize, String> {
    if let Some(idx) = explicit_idx {
        let idx_usize = idx as usize;
        if idx_usize >= entries.len() {
            return Err(tr!("torrent.file_index_out_of_range", index = idx));
        }
        return Ok(idx_usize);
    }

    if filename_hint.is_some_and(|h| !h.trim().is_empty()) {
        return magnet::select_video_file(entries, filename_hint)
            .ok_or_else(|| tr!("torrent.no_playable_files"));
    }

    if let Some(so) = select_only
        && let Some(idx) = magnet::pick_default_video_file(entries, Some(so))
    {
        return Ok(idx);
    }

    magnet::select_video_file(entries, None).ok_or_else(|| tr!("torrent.no_playable_files"))
}

fn select_file_from_managed(
    torrent: &ManagedTorrent,
    explicit_idx: Option<u32>,
    filename_hint: Option<&str>,
    select_only: Option<&[usize]>,
) -> Result<usize, String> {
    let entries = torrent
        .with_metadata(|m| {
            m.file_infos
                .iter()
                .enumerate()
                .map(|(index, fi)| TorrentFileEntry {
                    index,
                    path: fi.relative_filename.clone(),
                    size: fi.len,
                    is_padding: fi.attrs.padding,
                })
                .collect::<Vec<_>>()
        })
        .map_err(|e| tr!("torrent.operation_failed", reason = e))?;

    select_file_from_entries(&entries, explicit_idx, filename_hint, select_only)
}

fn file_details(torrent: &ManagedTorrent, file_idx: usize) -> Result<(String, u64), String> {
    let found = torrent
        .with_metadata(|m| {
            m.file_infos.get(file_idx).map(|fi| {
                let name = fi
                    .relative_filename
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|n| !n.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| fi.relative_filename.to_string_lossy().into_owned());
                (name, fi.len)
            })
        })
        .map_err(|e| tr!("torrent.operation_failed", reason = e))?;

    found.ok_or_else(|| tr!("torrent.file_index_out_of_range", index = file_idx))
}

/// Maps `librqbit`'s [`RqbitStats`] snapshot into our exported [`TorrentStats`] contract.
pub(crate) fn map_librqbit_stats(
    raw: &RqbitStats,
    file_idx: usize,
    file_name: &str,
    file_size: u64,
) -> TorrentStats {
    let total_bytes = if file_size > 0 {
        file_size
    } else {
        raw.total_bytes
    };
    let downloaded_bytes = raw
        .file_progress
        .get(file_idx)
        .copied()
        .unwrap_or(raw.progress_bytes)
        .min(total_bytes);

    let progress = if total_bytes > 0 {
        (downloaded_bytes as f64 / total_bytes as f64).clamp(0.0, 1.0)
    } else if raw.finished {
        1.0
    } else {
        0.0
    };

    let (download_bps, upload_bps, peers_live, peers_total) = match &raw.live {
        Some(live) => {
            let peer_stats = &live.snapshot.peer_stats;
            (
                live.download_speed.as_bytes(),
                live.upload_speed.as_bytes(),
                peer_stats.live,
                peer_stats.seen.max(peer_stats.live),
            )
        }
        None => (0, 0, 0, 0),
    };

    let state = match raw.state {
        RqbitState::Initializing { paused: true } | RqbitState::Paused => TorrentState::Paused,
        RqbitState::Initializing { paused: false } => TorrentState::Resolving,
        RqbitState::Error => TorrentState::Error,
        RqbitState::Live => {
            if raw.finished
                || (total_bytes > 0 && downloaded_bytes >= total_bytes)
                || downloaded_bytes >= STREAMING_READY_BYTES
                || progress >= 0.01
            {
                TorrentState::Streaming
            } else {
                TorrentState::Buffering
            }
        }
    };

    TorrentStats {
        state,
        progress,
        download_bytes_per_sec: download_bps,
        upload_bytes_per_sec: upload_bps,
        peers_live,
        peers_total,
        total_bytes,
        downloaded_bytes,
        file_idx: u32::try_from(file_idx).unwrap_or(0),
        file_name: file_name.to_owned(),
        error: raw.error.clone(),
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path};

    use librqbit::{CreateTorrentOptions, create_torrent};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
    };

    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(tag: &str) -> Self {
            let mut rnd = [0u8; 8];
            getrandom::fill(&mut rnd).unwrap();
            let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
            let dir = std::env::temp_dir().join(format!("ntv-torrent-eng-{tag}-{suffix}"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    async fn add_local_seed_torrent(
        engine: &mut EmbeddedEngine,
        source_file: &Path,
    ) -> StreamHandle {
        let session = engine.ensure_session().await.unwrap();
        let (created, torrent) = session
            .create_and_serve_torrent(source_file, CreateTorrentOptions::default())
            .await
            .unwrap();
        torrent.wait_until_initialized().await.unwrap();
        let info_hash = created.info_hash().as_string();
        // Single active policy: pause previous active torrent just like `start_stream`.
        if let Some(prev_id) = engine.active_handle_id.as_deref()
            && let Some(prev) = engine.handles.get(prev_id)
            && prev.info_hash != info_hash
        {
            let _ = session.pause(&prev.torrent).await;
        }
        let (file_name, file_size) = file_details(&torrent, 0).unwrap();
        engine
            .register_handle(torrent, info_hash, 0, file_name, file_size)
            .await
            .unwrap()
    }

    async fn http_get_body(url: &str, range: Option<&str>) -> (u16, Vec<u8>) {
        let parsed = url::Url::parse(url).unwrap();
        let host = parsed.host_str().unwrap();
        let port = parsed.port().unwrap();
        let mut sock = TcpStream::connect((host, port)).await.unwrap();
        let mut req = format!("GET {} HTTP/1.1\r\nHost: {host}\r\n", parsed.path());
        if let Some(r) = range {
            req.push_str(&format!("Range: {r}\r\n"));
        }
        req.push_str("\r\n");
        sock.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        sock.read_to_end(&mut raw).await.unwrap();
        let sep = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = std::str::from_utf8(&raw[..sep]).unwrap();
        let status: u16 = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, raw[sep + 4..].to_vec())
    }

    #[test]
    fn maps_librqbit_stats_states_and_file_progress() {
        let base = RqbitStats {
            state: RqbitState::Live,
            file_progress: vec![500, 10_000_000],
            error: None,
            progress_bytes: 10_000_500,
            uploaded_bytes: 0,
            total_bytes: 100_000_000,
            finished: false,
            live: None,
        };
        let streaming = map_librqbit_stats(&base, 1, "episode.mkv", 50_000_000);
        assert_eq!(streaming.state, TorrentState::Streaming);
        assert_eq!(streaming.downloaded_bytes, 10_000_000);
        assert_eq!(streaming.total_bytes, 50_000_000);
        assert!((streaming.progress - 0.2).abs() < 1e-9);
        assert_eq!(streaming.file_idx, 1);
        assert_eq!(streaming.file_name, "episode.mkv");

        let buffering = map_librqbit_stats(&base, 0, "small.mkv", 50_000_000);
        assert_eq!(buffering.state, TorrentState::Buffering);

        let paused = RqbitStats {
            state: RqbitState::Paused,
            ..base
        };
        assert_eq!(
            map_librqbit_stats(&paused, 1, "episode.mkv", 50_000_000).state,
            TorrentState::Paused
        );
    }

    #[tokio::test]
    async fn embedded_session_streams_real_file_over_loopback_and_enforces_single_active() {
        let scratch = Scratch::new("stream");
        let cache_dir = scratch.0.join("cache");
        let seed_dir = scratch.0.join("seed");
        fs::create_dir_all(&seed_dir).unwrap();

        let payload_a: Vec<u8> = (0u32..140_000)
            .map(|i| ((i * 17 + 3) & 0xFF) as u8)
            .collect();
        let file_a = seed_dir.join("alpha.mkv");
        fs::write(&file_a, &payload_a).unwrap();

        let payload_b: Vec<u8> = (0u32..80_000)
            .map(|i| ((i * 29 + 7) & 0xFF) as u8)
            .collect();
        let file_b = seed_dir.join("beta.mp4");
        fs::write(&file_b, &payload_b).unwrap();

        // Keep create_torrent import verified while creating offline seeds.
        let _check_fn = create_torrent;

        let mut engine = EmbeddedEngine::new(ResolvedTorrentConfig::with_dirs(
            TorrentConfig {
                cache_dir: cache_dir.to_string_lossy().into_owned(),
                cache_max_bytes: 16 * 1024 * 1024,
                max_upload_kbps: 256,
                dht_enabled: false,
                utp_enabled: false,
                peer_limit: 16,
                external_server_url: None,
            },
            None,
            None,
        ));

        let handle_a = add_local_seed_torrent(&mut engine, &file_a).await;
        assert_eq!(handle_a.mode, TorrentMode::Embedded);
        assert_eq!(handle_a.file_name, "alpha.mkv");
        assert_eq!(handle_a.file_size, payload_a.len() as u64);

        // Stream full file and tail range directly through `librqbit::FileStream` + `LoopbackServer`.
        let (status, full) = http_get_body(&handle_a.url, None).await;
        assert_eq!(status, 200);
        assert_eq!(full, payload_a);

        let (status, tail) = http_get_body(&handle_a.url, Some("bytes=-65536")).await;
        assert_eq!(status, 206);
        assert_eq!(tail, payload_a[payload_a.len() - 65_536..]);

        // Dynamic upload limit update does not restart session.
        engine
            .apply_config(ResolvedTorrentConfig::with_dirs(
                TorrentConfig {
                    cache_dir: cache_dir.to_string_lossy().into_owned(),
                    cache_max_bytes: 16 * 1024 * 1024,
                    max_upload_kbps: 1024,
                    dht_enabled: false,
                    utp_enabled: false,
                    peer_limit: 16,
                    external_server_url: None,
                },
                None,
                None,
            ))
            .await
            .unwrap();
        assert_eq!(
            engine
                .session
                .as_ref()
                .unwrap()
                .ratelimits
                .get_upload_bps()
                .map(|v| v.get()),
            Some(1024 * 1024)
        );

        // Starting stream B pauses stream A (single active streaming torrent policy).
        let handle_b = add_local_seed_torrent(&mut engine, &file_b).await;
        assert_eq!(
            engine.stats(&handle_a.handle_id).unwrap().state,
            TorrentState::Paused
        );
        assert_eq!(
            engine.stats(&handle_b.handle_id).unwrap().state,
            TorrentState::Streaming
        );

        // Resuming A pauses B.
        engine.resume(&handle_a.handle_id).await.unwrap();
        assert_eq!(
            engine.stats(&handle_b.handle_id).unwrap().state,
            TorrentState::Paused
        );

        // Stopping revokes the loopback token immediately (403 Forbidden).
        engine.stop(&handle_a.handle_id, false).await.unwrap();
        let (status, _) = http_get_body(&handle_a.url, None).await;
        assert_eq!(status, 403);
        engine.stop(&handle_b.handle_id, false).await.unwrap();
    }

    #[tokio::test]
    async fn zero_double_fetch_starts_from_lru_cache_and_inline_bytes_without_network() {
        let scratch = Scratch::new("zero-double-fetch");
        let cache_dir = scratch.0.join("cache");

        // Synthetic multi-file season pack with no live peers/trackers and DHT disabled.
        let bytes_a = crate::metainfo::test_helpers::build_multi_file_torrent(
            "SeasonOne",
            &[
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["readme.nfo"],
                    length: 1024,
                    attr: None,
                },
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["S01E01.mkv"],
                    length: 40_000,
                    attr: None,
                },
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["S01E02.mp4"],
                    length: 80_000,
                    attr: None,
                },
            ],
            None,
            &[],
            false,
        );
        let b64_a = crate::metainfo::test_helpers::encode_base64(&bytes_a);

        // 1. Inspect offline -> populates the 8-entry LRU cache.
        let inspection = crate::Torrent::inspect_torrent_bytes(b64_a).await.unwrap();
        assert_eq!(inspection.files.len(), 3);
        assert_eq!(inspection.default_file_idx, Some(2));

        let mut engine = EmbeddedEngine::new(ResolvedTorrentConfig::with_dirs(
            TorrentConfig {
                cache_dir: cache_dir.to_string_lossy().into_owned(),
                cache_max_bytes: 16 * 1024 * 1024,
                max_upload_kbps: 256,
                dht_enabled: false,
                utp_enabled: false,
                peer_limit: 8,
                external_server_url: None,
            },
            None,
            None,
        ));

        // 2. Start stream with ONLY info_hash (no torrent_bytes_base64, DHT disabled):
        //    succeeds immediately via AddTorrent::from_bytes from the LRU cache!
        let handle = engine
            .start_stream(&StartStreamRequest {
                mode: TorrentMode::Embedded,
                info_hash: inspection.info_hash.clone(),
                file_idx: None,
                sources: vec![],
                filename: None,
                external_server_url: None,
                torrent_bytes_base64: None,
            })
            .await
            .unwrap();
        assert_eq!(handle.file_idx, 2);
        assert_eq!(handle.file_name, "S01E02.mp4");
        assert_eq!(handle.file_size, 80_000);

        // 3. Switching to episode 1 reuses the managed torrent without metadata refetch.
        let ep1 = engine
            .start_stream(&StartStreamRequest {
                mode: TorrentMode::Embedded,
                info_hash: inspection.info_hash.clone(),
                file_idx: Some(1),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(ep1.file_idx, 1);
        assert_eq!(ep1.file_name, "S01E01.mkv");

        // 4. Inline `torrent_bytes_base64` with empty info_hash works directly for private torrent.
        let bytes_b = crate::metainfo::test_helpers::build_single_file_torrent(
            "PrivateMovie.mkv",
            64_000,
            Some("https://private.tracker.example/announce"),
            &[],
            true,
        );
        let b64_b = crate::metainfo::test_helpers::encode_base64(&bytes_b);
        let priv_handle = engine
            .start_stream(&StartStreamRequest {
                mode: TorrentMode::Embedded,
                info_hash: String::new(),
                torrent_bytes_base64: Some(b64_b.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(priv_handle.file_idx, 0);
        assert_eq!(priv_handle.file_name, "PrivateMovie.mkv");

        // 5. Mismatched info_hash vs torrent_bytes_base64 is rejected.
        let mismatch = engine
            .start_stream(&StartStreamRequest {
                mode: TorrentMode::Embedded,
                info_hash: "0000000000000000000000000000000000000000".into(),
                torrent_bytes_base64: Some(b64_b),
                ..Default::default()
            })
            .await;
        assert!(mismatch.is_err());

        engine.stop(&handle.handle_id, true).await.unwrap();
        engine.stop(&ep1.handle_id, true).await.unwrap();
        engine.stop(&priv_handle.handle_id, true).await.unwrap();
    }

    #[tokio::test]
    async fn sanitizing_storage_handles_windows_invalid_torrent_filenames_and_evicts_session_first()
    {
        let scratch = Scratch::new("win-names");
        let cache_dir = scratch.0.join("cache");

        // Multi-file torrent with Windows-forbidden characters, reserved DOS names, trailing dots,
        // and sanitization collisions.
        let bytes = crate::metainfo::test_helpers::build_multi_file_torrent(
            "Show: Special?",
            &[
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["Season: 1...", "CON.mkv"],
                    length: 32_768,
                    attr: None,
                },
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["Season? 1   ", "ep:1.mkv"],
                    length: 65_536,
                    attr: None,
                },
                crate::metainfo::test_helpers::SyntheticFile {
                    path: &["Season_ 1", "ep?1.mkv"],
                    length: 49_152,
                    attr: None,
                },
            ],
            None,
            &[],
            false,
        );
        let b64 = crate::metainfo::test_helpers::encode_base64(&bytes);
        let parsed = metainfo::parse_torrent_bytes(&bytes).unwrap();

        let mut engine = EmbeddedEngine::new(ResolvedTorrentConfig::with_dirs(
            TorrentConfig {
                cache_dir: cache_dir.to_string_lossy().into_owned(),
                cache_max_bytes: 16 * 1024 * 1024,
                max_upload_kbps: 256,
                dht_enabled: false,
                utp_enabled: false,
                peer_limit: 8,
                external_server_url: None,
            },
            None,
            None,
        ));

        let handle = engine
            .start_stream(&StartStreamRequest {
                mode: TorrentMode::Embedded,
                info_hash: String::new(),
                file_idx: Some(0),
                torrent_bytes_base64: Some(b64),
                ..Default::default()
            })
            .await
            .unwrap();
        // Original display filename is preserved for UI while on-disk file is sanitized.
        assert_eq!(handle.file_name, "CON.mkv");
        let torrent_dir = cache_dir.join(&parsed.info_hash);
        assert!(torrent_dir.join("Season_ 1").join("_CON.mkv").exists());
        assert!(torrent_dir.join("Season_ 1").join("ep_1.mkv").exists());
        assert!(torrent_dir.join("Season_ 1").join("ep_1_2.mkv").exists());

        // Write dummy bytes into the cached directory, stop without deleting, then shrink budget
        // to trigger eviction via apply_config: session must forget the torrent before dir removal.
        engine.stop(&handle.handle_id, false).await.unwrap();
        fs::write(torrent_dir.join("payload.bin"), vec![0xAA; 4096]).unwrap();

        let id20 = parse_id20(&parsed.info_hash).unwrap();
        assert!(
            engine
                .session
                .as_ref()
                .unwrap()
                .get(TorrentIdOrHash::Hash(id20))
                .is_some()
        );

        engine
            .apply_config(ResolvedTorrentConfig::with_dirs(
                TorrentConfig {
                    cache_dir: cache_dir.to_string_lossy().into_owned(),
                    cache_max_bytes: 1,
                    max_upload_kbps: 256,
                    dht_enabled: false,
                    utp_enabled: false,
                    peer_limit: 8,
                    external_server_url: None,
                },
                None,
                None,
            ))
            .await
            .unwrap();

        assert!(
            engine
                .session
                .as_ref()
                .unwrap()
                .get(TorrentIdOrHash::Hash(id20))
                .is_none(),
            "evicted torrent must be removed from the active librqbit session"
        );
        assert!(!torrent_dir.exists(), "evicted directory must be removed");
    }
}
