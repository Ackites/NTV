//! Bounded per-session VOD HLS ahead-prefetcher.
//!
//! Mirrors Android `LocalMediaProxy.SegmentPrefetcher`:
//! - Prefetches at most [`PREFETCH_AHEAD`] (2) upcoming segments ahead of the active playback cursor;
//! - Enforces hard memory limits of [`MAX_PREFETCH_SEGMENT_BYTES`] (4 MiB) per segment and
//!   [`MAX_PREFETCH_SESSION_BYTES`] (8 MiB) per session (evicting the furthest entry first);
//! - Coalesces onto an in-flight prefetch when the player catches up mid-download (zero duplicate fetch);
//! - Skips live playlists, master playlists, `#EXT-X-BYTERANGE` playlists, 0-byte chunked responses,
//!   and oversized segments;
//! - Evicts immediately on consume, seek-miss, variant switch, or session close, aborting cancelled
//!   Tokio tasks promptly so zero upstream connections or memory leak.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use tokio::{
    sync::{Notify, watch},
    task::JoinHandle,
};

use super::{
    http_proto::extract_query_param,
    session::{MAX_ALLOWED, RouteKind},
    upstream::HttpUpstream,
};

/// Number of upcoming VOD HLS segments prefetched ahead of the active playback cursor.
pub(crate) const PREFETCH_AHEAD: usize = 2;
/// Hard per-segment byte cap (4 MiB) for in-memory VOD HLS prefetching.
pub(crate) const MAX_PREFETCH_SEGMENT_BYTES: usize = 4 * 1024 * 1024;
/// Hard per-session total memory cap (8 MiB) across all buffered VOD HLS segments.
pub(crate) const MAX_PREFETCH_SESSION_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone)]
struct SegmentRef {
    sequence: Arc<Vec<String>>,
    index: usize,
}

struct InFlightSlot {
    url: String,
    sequence: Arc<Vec<String>>,
    seq_index: usize,
    claimed: AtomicBool,
    cancelled: AtomicBool,
    done: AtomicBool,
    result: Mutex<Option<Arc<[u8]>>>,
    notify: Notify,
}

impl InFlightSlot {
    fn new(url: String, sequence: Arc<Vec<String>>, seq_index: usize) -> Self {
        Self {
            url,
            sequence,
            seq_index,
            claimed: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            done: AtomicBool::new(false),
            result: Mutex::new(None),
            notify: Notify::new(),
        }
    }

    fn complete(&self, data: Option<Arc<[u8]>>) {
        if self
            .done
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            *self.result.lock().unwrap_or_else(|e| e.into_inner()) = data;
            self.notify.notify_waiters();
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.complete(None);
    }

    async fn await_result(&self, cancel_rx: &mut watch::Receiver<bool>) -> Option<Arc<[u8]>> {
        loop {
            if self.done.load(Ordering::Acquire) {
                if self.cancelled.load(Ordering::Acquire) {
                    return None;
                }
                return self
                    .result
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
            }
            if *cancel_rx.borrow() {
                return None;
            }
            let notified = self.notify.notified();
            // Re-check after registering the notification to avoid missing a concurrent completion.
            if self.done.load(Ordering::Acquire) {
                continue;
            }
            tokio::select! {
                biased;
                changed = cancel_rx.changed() => {
                    if changed.is_err() || *cancel_rx.borrow() {
                        return None;
                    }
                }
                () = notified => {}
            }
        }
    }
}

enum SlotEntry {
    InFlight {
        slot: Arc<InFlightSlot>,
        handle: JoinHandle<()>,
    },
    Ready {
        sequence: Arc<Vec<String>>,
        seq_index: usize,
        data: Arc<[u8]>,
    },
}

impl SlotEntry {
    fn in_window(&self, seq: &Arc<Vec<String>>, idx: usize) -> bool {
        let (slot_seq, slot_idx) = match self {
            Self::InFlight { slot, .. } => (&slot.sequence, slot.seq_index),
            Self::Ready {
                sequence,
                seq_index,
                ..
            } => (sequence, *seq_index),
        };
        Arc::ptr_eq(slot_seq, seq) && slot_idx > idx && slot_idx <= idx + PREFETCH_AHEAD
    }
}

struct PrefetchState {
    index: HashMap<String, SegmentRef>,
    slots: HashMap<String, SlotEntry>,
    claimed_tasks: Vec<(Arc<InFlightSlot>, JoinHandle<()>)>,
    active_sequence: Option<Arc<Vec<String>>>,
    last_requested_index: Option<usize>,
    cached_bytes: usize,
    closed: bool,
}

/// Per-session bounded VOD HLS ahead-prefetch buffer.
pub(crate) struct SegmentPrefetcher {
    state: Mutex<PrefetchState>,
}

impl SegmentPrefetcher {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(PrefetchState {
                index: HashMap::new(),
                slots: HashMap::new(),
                claimed_tasks: Vec::new(),
                active_sequence: None,
                last_requested_index: None,
                cached_bytes: 0,
                closed: false,
            }),
        })
    }

    /// Registers ordered segment URLs from a rewritten VOD media playlist.
    ///
    /// Ignores master playlists (`#EXT-X-STREAM-INF`), live playlists (missing `#EXT-X-ENDLIST`),
    /// and `#EXT-X-BYTERANGE` playlists.
    pub(crate) fn register_playlist(
        &self,
        rewritten_playlist: &str,
        allowed: &HashSet<(RouteKind, String)>,
    ) {
        if !rewritten_playlist.contains("#EXT-X-ENDLIST")
            || rewritten_playlist.contains("#EXT-X-STREAM-INF")
            || rewritten_playlist.contains("#EXT-X-BYTERANGE")
        {
            return;
        }

        let mut urls = Vec::new();
        for raw_line in rewritten_playlist.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some(target) = extract_segment_target(line)
                && allowed.contains(&(RouteKind::Relay, target.clone()))
            {
                urls.push(target);
                if urls.len() >= MAX_ALLOWED {
                    break;
                }
            }
        }
        if urls.len() < 2 {
            return;
        }

        let seq = Arc::new(urls);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed {
            return;
        }
        for (i, seg_url) in seq.iter().enumerate() {
            if st.index.contains_key(seg_url) || st.index.len() < MAX_ALLOWED {
                st.index.insert(
                    seg_url.clone(),
                    SegmentRef {
                        sequence: Arc::clone(&seq),
                        index: i,
                    },
                );
            }
        }
    }

    /// Claims and evicts a prefetched segment for `url` (coalescing onto an in-flight download when
    /// active) while evicting out-of-window entries and scheduling up to [`PREFETCH_AHEAD`] next segments.
    pub(crate) async fn take_and_schedule(
        self: &Arc<Self>,
        url: &str,
        is_head: bool,
        headers: &Arc<BTreeMap<String, String>>,
        upstream: &Arc<dyn HttpUpstream>,
        cancel_rx: &mut watch::Receiver<bool>,
    ) -> Option<Arc<[u8]>> {
        let mut ready_data: Option<Arc<[u8]>> = None;
        let mut wait_slot: Option<Arc<InFlightSlot>> = None;
        let mut to_cancel: Vec<(Arc<InFlightSlot>, JoinHandle<()>)> = Vec::new();

        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed {
                return None;
            }

            // Reap finished claimed handles opportunistically.
            st.claimed_tasks.retain(|(_, handle)| !handle.is_finished());

            let (seq, idx) = match (&st.active_sequence, st.last_requested_index) {
                (Some(active), Some(last))
                    if last + 1 < active.len() && active[last + 1] == url =>
                {
                    (Arc::clone(active), last + 1)
                }
                _ => {
                    let r = st.index.get(url)?;
                    (Arc::clone(&r.sequence), r.index)
                }
            };

            // HEAD probes reuse buffered length without consuming or mutating the prefetch window.
            if is_head {
                return match st.slots.get(url) {
                    Some(SlotEntry::Ready { data, .. }) => Some(Arc::clone(data)),
                    _ => None,
                };
            }

            st.active_sequence = Some(Arc::clone(&seq));
            st.last_requested_index = Some(idx);

            // Evict entries outside `(idx, idx + PREFETCH_AHEAD]` (seek-miss or variant switch).
            let evict_keys: Vec<String> = st
                .slots
                .iter()
                .filter(|(k, entry)| k.as_str() != url && !entry.in_window(&seq, idx))
                .map(|(k, _)| k.clone())
                .collect();
            for key in evict_keys {
                if let Some(entry) = st.slots.remove(&key) {
                    match entry {
                        SlotEntry::Ready { data, .. } => {
                            st.cached_bytes = st.cached_bytes.saturating_sub(data.len());
                        }
                        SlotEntry::InFlight { slot, handle } => {
                            to_cancel.push((slot, handle));
                        }
                    }
                }
            }

            // Consume hit or coalesce onto an in-flight download for `url`.
            if let Some(hit) = st.slots.remove(url) {
                match hit {
                    SlotEntry::Ready { data, .. } => {
                        st.cached_bytes = st.cached_bytes.saturating_sub(data.len());
                        ready_data = Some(data);
                    }
                    SlotEntry::InFlight { slot, handle } => {
                        slot.claimed.store(true, Ordering::Release);
                        wait_slot = Some(Arc::clone(&slot));
                        st.claimed_tasks.push((slot, handle));
                    }
                }
            }

            // Schedule up to PREFETCH_AHEAD upcoming segments.
            let end_idx = (idx + PREFETCH_AHEAD).min(seq.len().saturating_sub(1));
            for next in (idx + 1)..=end_idx {
                let next_url = &seq[next];
                if next_url == url || st.slots.contains_key(next_url) {
                    continue;
                }
                let slot = Arc::new(InFlightSlot::new(next_url.clone(), Arc::clone(&seq), next));
                let prefetcher = Arc::clone(self);
                let slot_task = Arc::clone(&slot);
                let headers_task = Arc::clone(headers);
                let upstream_task = Arc::clone(upstream);
                let mut task_cancel = cancel_rx.clone();
                let handle = tokio::spawn(async move {
                    run_prefetch(
                        prefetcher,
                        slot_task,
                        headers_task,
                        upstream_task,
                        &mut task_cancel,
                    )
                    .await;
                });
                st.slots
                    .insert(next_url.clone(), SlotEntry::InFlight { slot, handle });
            }
        }

        for (slot, handle) in to_cancel {
            slot.cancel();
            handle.abort();
        }

        if let Some(data) = ready_data {
            return Some(data);
        }
        if let Some(slot) = wait_slot {
            return slot.await_result(cancel_rx).await;
        }
        None
    }

    /// Cancels all in-flight prefetch tasks and drops every cached segment immediately.
    pub(crate) fn close(&self) {
        let mut to_cancel: Vec<(Arc<InFlightSlot>, JoinHandle<()>)> = Vec::new();
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.closed {
                return;
            }
            st.closed = true;
            for (_, entry) in st.slots.drain() {
                if let SlotEntry::InFlight { slot, handle } = entry {
                    to_cancel.push((slot, handle));
                }
            }
            to_cancel.append(&mut st.claimed_tasks);
            st.index.clear();
            st.active_sequence = None;
            st.last_requested_index = None;
            st.cached_bytes = 0;
        }
        for (slot, handle) in to_cancel {
            slot.cancel();
            handle.abort();
        }
    }

    #[cfg(test)]
    pub(crate) fn cached_bytes(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cached_bytes
    }

    #[cfg(test)]
    pub(crate) fn slot_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .slots
            .len()
    }

    fn finish_slot(&self, slot: &Arc<InFlightSlot>, data: Option<Arc<[u8]>>) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let valid = data.filter(|b| !b.is_empty() && b.len() <= MAX_PREFETCH_SEGMENT_BYTES);
        if st.closed || slot.cancelled.load(Ordering::Acquire) || valid.is_none() {
            if matches!(
                st.slots.get(&slot.url),
                Some(SlotEntry::InFlight { slot: cur, .. }) if Arc::ptr_eq(cur, slot)
            ) {
                st.slots.remove(&slot.url);
            }
            slot.complete(None);
            return;
        }
        let bytes = valid.unwrap();
        if slot.claimed.load(Ordering::Acquire) {
            // An active request already claimed this slot; hand bytes directly without caching.
            slot.complete(Some(bytes));
            return;
        }
        let is_same = matches!(
            st.slots.get(&slot.url),
            Some(SlotEntry::InFlight { slot: cur, .. }) if Arc::ptr_eq(cur, slot)
        );
        if !is_same {
            slot.complete(None);
            return;
        }

        // Enforce strict 8 MiB per-session memory cap by evicting the furthest cached entry first.
        while st.cached_bytes.saturating_add(bytes.len()) > MAX_PREFETCH_SESSION_BYTES {
            let Some(victim_key) = pick_eviction_victim(&st, &slot.url) else {
                st.slots.remove(&slot.url);
                slot.complete(None);
                return;
            };
            if let Some(SlotEntry::Ready { data: old, .. }) = st.slots.remove(&victim_key) {
                st.cached_bytes = st.cached_bytes.saturating_sub(old.len());
            }
        }

        st.cached_bytes = st.cached_bytes.saturating_add(bytes.len());
        st.slots.insert(
            slot.url.clone(),
            SlotEntry::Ready {
                sequence: Arc::clone(&slot.sequence),
                seq_index: slot.seq_index,
                data: Arc::clone(&bytes),
            },
        );
        slot.complete(Some(bytes));
    }
}

fn pick_eviction_victim(st: &PrefetchState, incoming_url: &str) -> Option<String> {
    let mut best_key: Option<String> = None;
    let mut best_dist: usize = 0;

    for (key, entry) in &st.slots {
        if key == incoming_url {
            continue;
        }
        let SlotEntry::Ready {
            sequence,
            seq_index,
            ..
        } = entry
        else {
            continue;
        };
        let dist = match (&st.active_sequence, st.last_requested_index) {
            (Some(active), Some(last)) if Arc::ptr_eq(sequence, active) => seq_index.abs_diff(last),
            _ => usize::MAX,
        };
        if best_key.is_none() || dist > best_dist {
            best_key = Some(key.clone());
            best_dist = dist;
        }
    }
    best_key
}

async fn run_prefetch(
    prefetcher: Arc<SegmentPrefetcher>,
    slot: Arc<InFlightSlot>,
    headers: Arc<BTreeMap<String, String>>,
    upstream: Arc<dyn HttpUpstream>,
    cancel_rx: &mut watch::Receiver<bool>,
) {
    let fetched = fetch_segment_for_prefetch(&slot, &headers, &upstream, cancel_rx).await;
    prefetcher.finish_slot(&slot, fetched);
}

async fn fetch_segment_for_prefetch(
    slot: &InFlightSlot,
    headers: &BTreeMap<String, String>,
    upstream: &Arc<dyn HttpUpstream>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> Option<Arc<[u8]>> {
    if slot.cancelled.load(Ordering::Acquire) || *cancel_rx.borrow() {
        return None;
    }

    let mut resp = tokio::select! {
        biased;
        changed = cancel_rx.changed() => {
            if changed.is_err() || *cancel_rx.borrow() {
                return None;
            }
            return None;
        }
        res = upstream.get(&slot.url, headers, None) => res.ok()?,
    };

    if resp.status != 200 {
        return None;
    }
    if let Some(len) = resp.content_length
        && (len == 0 || len > MAX_PREFETCH_SEGMENT_BYTES as u64)
    {
        return None;
    }

    let init_cap = resp
        .content_length
        .and_then(|l| usize::try_from(l).ok())
        .map_or(64 * 1024, |l| l.min(MAX_PREFETCH_SEGMENT_BYTES));
    let mut buf = Vec::with_capacity(init_cap);

    loop {
        if slot.cancelled.load(Ordering::Acquire) || *cancel_rx.borrow() {
            return None;
        }
        let step = tokio::select! {
            biased;
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    return None;
                }
                return None;
            }
            res = resp.body.next_chunk_with(|slice| {
                let exceeds = buf.len().saturating_add(slice.len()) > MAX_PREFETCH_SEGMENT_BYTES;
                if !exceeds {
                    buf.extend_from_slice(slice);
                }
                async move { Ok(!exceeds) }
            }) => res.ok()?,
        };
        match step {
            Some(true) => {}
            Some(false) => return None,
            None => break,
        }
    }

    if buf.is_empty() {
        return None;
    }
    if let Some(expected) = resp.content_length
        && buf.len() as u64 != expected
    {
        return None;
    }
    Some(Arc::from(buf))
}

fn extract_segment_target(line: &str) -> Option<String> {
    let target = if line.starts_with('/') {
        line
    } else {
        let after_scheme = line.split_once("://")?.1;
        let slash = after_scheme.find('/')?;
        &after_scheme[slash..]
    };
    let path_only = target.split_once('?').map_or(target, |(p, _)| p);
    let mut segs = path_only.trim_start_matches('/').split('/');
    let _sid = segs.next()?;
    let route = segs.next()?;
    if route != "s" && !route.starts_with("s.") {
        return None;
    }
    extract_query_param(target, "u").filter(|u| !u.is_empty())
}
