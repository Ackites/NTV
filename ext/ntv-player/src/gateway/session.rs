//! Per-playback gateway session state, allowlists, cancellation, and lazy SMB file handle.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
    },
};

use ntv_smb::{Credentials, SmbAddress};
use tokio::sync::{Mutex as AsyncMutex, watch};

use crate::PlayMedia;

use super::{
    error::UpstreamError,
    prefetch::SegmentPrefetcher,
    upstream::{PositionalFile, SmbOpener},
};

/// Upper bound on allowlisted HLS targets / DASH hosts / manifest URLs per session.
pub(crate) const MAX_ALLOWED: usize = 50_000;
/// Maximum number of rewritten VOD HLS playlists cached per session (matches `LocalMediaProxy`).
pub(crate) const MAX_CACHED_PLAYLISTS: usize = 16;

/// Canonical HLS route kind stored in a session's allowlist.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum RouteKind {
    /// Playlist (`m` / `m.m3u8`).
    List,
    /// Relayed media resource (`s` / `s.<ext>`).
    Relay,
}

/// Transport mode of an active gateway session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    /// HLS (`.m3u8`) manifest rewriting, ad stripping, segment proxying, and VOD prefetch.
    Hls,
    /// DASH (`.mpd`) manifest `<BaseURL>` rewriting, redirect propagation, and segment proxying.
    Dash,
    /// SMB2/3 file served over loopback HTTP with RFC 9110 Range support.
    Smb,
    /// Progressive HTTP(S) file relayed with episode headers and optional response header overrides.
    Http,
}

/// Optional SMB target parsed and validated offline when opening an SMB session.
pub(crate) struct SmbTarget {
    pub(crate) address: SmbAddress,
    pub(crate) credentials: Credentials,
    pub(crate) fallback_mime: &'static str,
    file: AsyncMutex<Option<Arc<dyn PositionalFile>>>,
}

impl SmbTarget {
    pub(crate) fn new(
        address: SmbAddress,
        credentials: Credentials,
        fallback_mime: &'static str,
    ) -> Self {
        Self {
            address,
            credentials,
            fallback_mime,
            file: AsyncMutex::new(None),
        }
    }

    /// Returns the lazily opened [`PositionalFile`], opening it single-flight via `spawn_blocking`.
    pub(crate) async fn get_or_open(
        &self,
        opener: &Arc<dyn SmbOpener>,
    ) -> Result<Arc<dyn PositionalFile>, UpstreamError> {
        let mut guard = self.file.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(Arc::clone(existing));
        }
        let opener = Arc::clone(opener);
        let address = self.address.clone();
        let credentials = self.credentials.clone();
        let opened = tokio::task::spawn_blocking(move || opener.open(&address, &credentials))
            .await
            .map_err(|e| UpstreamError::Network(format!("SMB open task failed: {e}")))?
            .map_err(UpstreamError::Smb)?;
        *guard = Some(Arc::clone(&opened));
        Ok(opened)
    }

    /// Drops any cached handle (e.g. before a retryable reconnect or on session close).
    pub(crate) async fn clear(&self) {
        let mut guard = self.file.lock().await;
        *guard = None;
    }

    /// Best-effort synchronous drop of a cached handle on session teardown.
    pub(crate) fn clear_now(&self) {
        if let Ok(mut guard) = self.file.try_lock() {
            *guard = None;
        }
    }
}

/// Shared runtime state of one active loopback gateway session.
pub(crate) struct SessionState {
    pub(crate) id: String,
    pub(crate) kind: SessionKind,
    pub(crate) media: PlayMedia,
    pub(crate) headers: Arc<BTreeMap<String, String>>,
    /// Allowlisted HLS `(route, target_url)` entries.
    pub(crate) allowed_hls: RwLock<HashSet<(RouteKind, String)>>,
    /// Allowlisted lowercased DASH `host[:port]` authorities.
    pub(crate) allowed_dash_hosts: RwLock<HashSet<String>>,
    /// Known DASH manifest URLs (handles extensionless manifests before and after redirects).
    pub(crate) dash_manifest_urls: RwLock<HashSet<String>>,
    /// Cached rewritten VOD HLS playlists keyed by upstream URL.
    pub(crate) cached_playlists: RwLock<HashMap<String, Vec<u8>>>,
    /// Optional VOD HLS segment prefetcher (present for non-live HLS sessions only).
    pub(crate) prefetcher: Option<Arc<SegmentPrefetcher>>,
    /// Validated SMB target and lazily opened handle (present for [`SessionKind::Smb`] only).
    pub(crate) smb: Option<SmbTarget>,
    /// Cancellation broadcast (`false` -> `true` on close).
    cancel_tx: watch::Sender<bool>,
    closed: AtomicBool,
    /// Last classified upstream error JSON (consumed atomically by `take_last_error`).
    last_error: Mutex<Option<String>>,
}

impl SessionState {
    pub(crate) fn new(
        id: String,
        kind: SessionKind,
        media: PlayMedia,
        smb: Option<SmbTarget>,
    ) -> Arc<Self> {
        let headers = Arc::new(media.headers.clone());
        let prefetcher = if kind == SessionKind::Hls && !media.is_live() {
            Some(SegmentPrefetcher::new())
        } else {
            None
        };
        let (cancel_tx, _) = watch::channel(false);
        Arc::new(Self {
            id,
            kind,
            media,
            headers,
            allowed_hls: RwLock::new(HashSet::new()),
            allowed_dash_hosts: RwLock::new(HashSet::new()),
            dash_manifest_urls: RwLock::new(HashSet::new()),
            cached_playlists: RwLock::new(HashMap::new()),
            prefetcher,
            smb,
            cancel_tx,
            closed: AtomicBool::new(false),
            last_error: Mutex::new(None),
        })
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub(crate) fn subscribe_cancel(&self) -> watch::Receiver<bool> {
        self.cancel_tx.subscribe()
    }

    pub(crate) fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.cancel_tx.send(true);
        if let Some(prefetcher) = &self.prefetcher {
            prefetcher.close();
        }
        if let Ok(mut playlists) = self.cached_playlists.write() {
            playlists.clear();
        }
        if let Some(smb) = &self.smb {
            smb.clear_now();
        }
    }

    pub(crate) fn record_error(&self, err: &UpstreamError) {
        if let Some(json) = err.to_error_json() {
            *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(json);
        }
    }

    pub(crate) fn take_last_error(&self) -> Option<String> {
        self.last_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    pub(crate) fn allow_hls(&self, route: RouteKind, url: String) {
        if let Ok(mut set) = self.allowed_hls.write()
            && set.len() < MAX_ALLOWED
        {
            set.insert((route, url));
        }
    }

    pub(crate) fn is_hls_allowed(&self, route: RouteKind, url: &str) -> bool {
        self.allowed_hls
            .read()
            .map(|set| set.contains(&(route, url.to_owned())))
            .unwrap_or(false)
    }

    pub(crate) fn allow_dash_host(&self, host: String) {
        if let Ok(mut set) = self.allowed_dash_hosts.write()
            && set.len() < MAX_ALLOWED
        {
            set.insert(host);
        }
    }

    pub(crate) fn is_dash_host_allowed(&self, host: &str) -> bool {
        self.allowed_dash_hosts
            .read()
            .map(|set| set.contains(host))
            .unwrap_or(false)
    }

    pub(crate) fn register_dash_manifest(&self, url: String) {
        if let Ok(mut set) = self.dash_manifest_urls.write()
            && set.len() < MAX_ALLOWED
        {
            set.insert(url);
        }
    }

    pub(crate) fn is_dash_manifest(&self, url: &str, canonical: &str) -> bool {
        self.dash_manifest_urls
            .read()
            .map(|set| set.contains(url) || set.contains(canonical))
            .unwrap_or(false)
    }
}
