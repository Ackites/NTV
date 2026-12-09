//! High-throughput positional SMB file reader (`SmbFile`).
//!
//! Two complementary layers eliminate round-trip stalls over Wi-Fi/WAN links:
//! 1. **Intra-call parallel chunk splitting**: reads larger than the server's negotiated
//!    `MaxReadSize` are fanned out concurrently over the single SMB2 session instead of issuing
//!    one sequential READ per RTT.
//! 2. **Adaptive sequential sliding-window read-ahead**: random-access probes incur zero prefetch
//!    overhead; once contiguous sequential reads are detected, a single lazy background driver
//!    pipelines upcoming chunks ahead of the caller so subsequent `read_at` calls complete from
//!    memory with zero RTT wait.

use std::{
    collections::BTreeMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Condvar, Mutex, Weak},
    task::{Poll, Waker},
    thread,
};

use futures::{executor::block_on, future::try_join_all};
use smb2::FileReader;

use crate::{Credentials, Kind, SmbAddress, SmbError, client::open_file_reader_async};

/// Default chunk unit for background sequential read-ahead (512 KiB).
const PREFETCH_CHUNK: u64 = 512 * 1024;
/// Maximum number of concurrent intra-call SMB2 READ requests per wave.
const MAX_PARALLEL_SUBREADS: usize = 16;
/// Maximum number of prefetch chunks pipelined concurrently in the background driver.
const MAX_IN_FLIGHT_PREFETCH: usize = 4;
/// Maximum sequential read-ahead window in chunks (6 × 512 KiB = 3 MiB).
const MAX_WINDOW_CHUNKS: usize = 6;
/// Upper bound on cached read-ahead chunks retained in memory (8 × 512 KiB = 4 MiB).
const MAX_CACHED_CHUNKS: usize = 8;

/// An open file: positional reads, possibly from several threads at once. Dropping it closes the
/// handle on the server through smb2.
pub struct SmbFile {
    reader: Arc<FileReader>,
    /// Negotiated wire read chunk cap (`MaxReadSize`), clamped to a safe range.
    chunk_size: u32,
    prefetch: Arc<PrefetchShared>,
}

enum ChunkState {
    InFlight(usize),
    Ready(Arc<[u8]>),
}

struct PrefetchState {
    epoch: u64,
    last_end: u64,
    seq_streak: u32,
    chunk_unit: u64,
    dispatched_up_to: u64,
    target_end: u64,
    chunks: BTreeMap<u64, ChunkState>,
    driver_started: bool,
    driver_waker: Option<Waker>,
    closed: bool,
}

struct PrefetchShared {
    state: Mutex<PrefetchState>,
    cv: Condvar,
}

impl PrefetchShared {
    fn new() -> Self {
        Self {
            state: Mutex::new(PrefetchState {
                epoch: 0,
                last_end: u64::MAX,
                seq_streak: 0,
                chunk_unit: PREFETCH_CHUNK,
                dispatched_up_to: 0,
                target_end: 0,
                chunks: BTreeMap::new(),
                driver_started: false,
                driver_waker: None,
                closed: false,
            }),
            cv: Condvar::new(),
        }
    }
}

impl Drop for SmbFile {
    fn drop(&mut self) {
        let waker = {
            let mut st = self
                .prefetch
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.closed = true;
            st.chunks.clear();
            st.driver_waker.take()
        };
        if let Some(w) = waker {
            w.wake();
        }
        self.prefetch.cv.notify_all();
    }
}

impl SmbFile {
    /// Opens the file the address points at (read only).
    pub fn open(address: &SmbAddress, credentials: &Credentials) -> Result<Self, SmbError> {
        block_on(Self::open_async(address, credentials))
    }

    /// Async version of [`Self::open`].
    pub async fn open_async(
        address: &SmbAddress,
        credentials: &Credentials,
    ) -> Result<Self, SmbError> {
        if address.path().is_empty() {
            return Err(SmbError::WrongKind(Kind::Share));
        }
        let (reader, max_read_size) = open_file_reader_async(address, credentials).await?;
        let chunk_size = max_read_size.clamp(4096, 1024 * 1024);
        Ok(Self {
            reader: Arc::new(reader),
            chunk_size,
            prefetch: Arc::new(PrefetchShared::new()),
        })
    }

    /// The file length (bytes).
    pub fn len(&self) -> u64 {
        self.reader.size()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Reads `buf` from `position` (splitting large reads across parallel SMB2 READs and serving
    /// sequential streams from adaptive read-ahead) up to the end of the file, returning the bytes read.
    pub fn read_at(&self, buf: &mut [u8], position: u64) -> Result<usize, SmbError> {
        let file_size = self.reader.size();
        if buf.is_empty() || position >= file_size {
            return Ok(0);
        }
        let want = (buf.len() as u64).min(file_size - position) as usize;
        self.record_and_schedule(position, want, file_size);

        let mut filled = 0usize;
        while filled < want {
            let cur = position + filled as u64;
            let rem = want - filled;
            match self.take_from_cache(cur, rem) {
                CacheHit::Miss(miss_len) => {
                    let n = block_on(read_into_pipelined(
                        &self.reader,
                        self.chunk_size,
                        &mut buf[filled..filled + miss_len],
                        cur,
                    ))?;
                    filled += n;
                    if n < miss_len {
                        // Short read (EOF or server truncation): stop here.
                        break;
                    }
                }
                CacheHit::ReadySlice(slice, slice_off, copy_len) => {
                    buf[filled..filled + copy_len]
                        .copy_from_slice(&slice[slice_off..slice_off + copy_len]);
                    filled += copy_len;
                }
            }
        }
        self.finish_read(position, filled);
        Ok(filled)
    }

    /// Reads up to `len` bytes from `position`, returning an owned `Vec<u8>`.
    pub fn read_at_vec(&self, position: u64, len: u64) -> Result<Vec<u8>, SmbError> {
        let file_size = self.reader.size();
        if len == 0 || position >= file_size {
            return Ok(Vec::new());
        }
        let want = len.min(file_size - position) as usize;
        let mut buf = vec![0u8; want];
        let n = self.read_at(&mut buf, position)?;
        buf.truncate(n);
        Ok(buf)
    }

    /// Updates sequential access tracking, evicts old chunks, and advances the read-ahead horizon.
    fn record_and_schedule(&self, position: u64, want: usize, file_size: u64) {
        let mut waker = None;
        let mut spawn_driver = false;
        let mut notify_waiters = false;
        {
            let mut st = self
                .prefetch
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let contiguous = st.last_end == position;
            let in_window = has_covering_chunk(&st.chunks, position);

            if contiguous || (st.seq_streak > 0 && in_window) {
                st.seq_streak = st.seq_streak.saturating_add(1);
            } else {
                // Random seek or concurrent unrelated offset: reset sequential tracking, bump epoch
                // so stale in-flight prefetches are dropped immediately, and wake both readers and driver.
                st.seq_streak = 0;
                if !st.chunks.is_empty() || st.dispatched_up_to != 0 || st.target_end != 0 {
                    st.epoch = st.epoch.wrapping_add(1);
                    st.chunks.clear();
                    st.dispatched_up_to = 0;
                    st.target_end = 0;
                    notify_waiters = true;
                    waker = st.driver_waker.take();
                }
            }

            if st.seq_streak >= 1 {
                let unit = (want as u64).clamp(PREFETCH_CHUNK, 1024 * 1024);
                st.chunk_unit = unit;
                let window_chunks = match st.seq_streak {
                    1 => 2,
                    2 => 4,
                    _ => MAX_WINDOW_CHUNKS,
                };
                let after_current = (position + want as u64).min(file_size);
                let horizon = after_current
                    .saturating_add(unit.saturating_mul(window_chunks as u64))
                    .min(file_size);

                if st.dispatched_up_to < after_current {
                    st.dispatched_up_to = after_current;
                }
                if horizon > st.target_end {
                    st.target_end = horizon;
                }

                // Evict only Ready chunks strictly behind the cursor (never evict InFlight slots).
                let keep_from = position.saturating_sub(unit);
                let stale: Vec<u64> = st
                    .chunks
                    .iter()
                    .filter_map(|(&off, state)| match state {
                        ChunkState::Ready(b) if off + b.len() as u64 <= keep_from => Some(off),
                        _ => None,
                    })
                    .collect();
                for off in stale {
                    st.chunks.remove(&off);
                }
                if st.chunks.len() > MAX_CACHED_CHUNKS {
                    let excess = st.chunks.len() - MAX_CACHED_CHUNKS;
                    let behind: Vec<u64> = st
                        .chunks
                        .iter()
                        .filter_map(|(&off, state)| match state {
                            ChunkState::Ready(b) if off + b.len() as u64 <= position => Some(off),
                            _ => None,
                        })
                        .take(excess)
                        .collect();
                    for off in behind {
                        st.chunks.remove(&off);
                    }
                }

                if !st.driver_started && st.dispatched_up_to < st.target_end {
                    st.driver_started = true;
                    spawn_driver = true;
                } else if waker.is_none() {
                    waker = st.driver_waker.take();
                }
            }
        }
        if notify_waiters {
            self.prefetch.cv.notify_all();
        }
        if spawn_driver {
            let weak_reader = Arc::downgrade(&self.reader);
            let shared = self.prefetch.clone();
            let chunk_size = self.chunk_size;
            if thread::Builder::new()
                .name("ntv-smb-ra".into())
                .spawn(move || {
                    block_on(drive_prefetch(weak_reader, chunk_size, file_size, shared));
                })
                .is_err()
            {
                let mut st = self
                    .prefetch
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                st.driver_started = false;
            }
        } else if let Some(w) = waker {
            w.wake();
        }
    }

    fn finish_read(&self, position: u64, filled: usize) {
        let mut st = self
            .prefetch
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.last_end = position + filled as u64;
    }

    /// Looks up `pos` in the read-ahead cache, waiting on `Condvar` if a covering chunk is already
    /// in flight on the wire.
    fn take_from_cache(&self, pos: u64, rem: usize) -> CacheHit {
        let mut st = self
            .prefetch
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some((&start, state)) = st.chunks.range(..=pos).next_back() {
                match state {
                    ChunkState::Ready(data) => {
                        let end = start + data.len() as u64;
                        if pos < end {
                            let off = (pos - start) as usize;
                            let avail = (end - pos) as usize;
                            let copy_len = avail.min(rem);
                            return CacheHit::ReadySlice(data.clone(), off, copy_len);
                        }
                    }
                    ChunkState::InFlight(len) => {
                        let end = start + *len as u64;
                        if pos < end {
                            if st.closed {
                                return CacheHit::Miss(rem);
                            }
                            st = self.prefetch.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                            continue;
                        }
                    }
                }
            }
            // Clamp the uncached miss length so we stop cleanly at the next cached/in-flight chunk.
            let next_hit = st.chunks.range((pos + 1)..).next().map(|(&k, _)| k);
            let miss_len = match next_hit {
                Some(next_off) => ((next_off - pos) as usize).min(rem),
                None => rem,
            };
            return CacheHit::Miss(miss_len);
        }
    }
}

enum CacheHit {
    ReadySlice(Arc<[u8]>, usize, usize),
    Miss(usize),
}

fn has_covering_chunk(chunks: &BTreeMap<u64, ChunkState>, pos: u64) -> bool {
    chunks.range(..=pos).next_back().is_some_and(|(&s, st)| {
        let len = match st {
            ChunkState::Ready(b) => b.len() as u64,
            ChunkState::InFlight(n) => *n as u64,
        };
        pos < s + len
    })
}

/// Pipelined multi-chunk read directly into `buf`: splits reads larger than `chunk_size` into
/// concurrent SMB2 READ requests (up to `MAX_PARALLEL_SUBREADS` in flight per wave).
async fn read_into_pipelined(
    reader: &FileReader,
    chunk_size: u32,
    buf: &mut [u8],
    offset: u64,
) -> Result<usize, SmbError> {
    let chunk = chunk_size as usize;
    if buf.len() <= chunk {
        let data = reader.read_at(offset, buf.len() as u64).await?;
        let n = data.len().min(buf.len());
        buf[..n].copy_from_slice(&data[..n]);
        return Ok(n);
    }

    let mut written = 0usize;
    let total = buf.len();
    while written < total {
        let wave_end = (written + chunk * MAX_PARALLEL_SUBREADS).min(total);
        let mut futs = Vec::with_capacity((wave_end - written).div_ceil(chunk));
        let mut pos = written;
        while pos < wave_end {
            let len = (wave_end - pos).min(chunk);
            futs.push(reader.read_at(offset + pos as u64, len as u64));
            pos += len;
        }
        let parts = try_join_all(futs).await?;
        for part in parts {
            let expected = (total - written).min(chunk);
            let n = part.len().min(expected);
            buf[written..written + n].copy_from_slice(&part[..n]);
            written += n;
            if n < expected {
                return Ok(written);
            }
        }
    }
    Ok(written)
}

/// Pipelined read returning an owned `Vec<u8>` (used by background read-ahead).
async fn read_vec_pipelined(
    reader: Arc<FileReader>,
    chunk_size: u32,
    offset: u64,
    len: usize,
) -> Result<Vec<u8>, SmbError> {
    let chunk = chunk_size as usize;
    if len <= chunk {
        return reader
            .read_at(offset, len as u64)
            .await
            .map_err(SmbError::from);
    }
    let mut out = vec![0u8; len];
    let n = read_into_pipelined(&reader, chunk_size, &mut out, offset).await?;
    out.truncate(n);
    Ok(out)
}

type PrefetchFut = Pin<Box<dyn Future<Output = (u64, u64, Result<Vec<u8>, SmbError>)>>>;

/// Single-thread async driver that keeps up to `MAX_IN_FLIGHT_PREFETCH` chunks pipelined ahead of
/// sequential reads, sleeping with 0% CPU when caught up and exiting immediately on `SmbFile::drop`.
async fn drive_prefetch(
    weak_reader: Weak<FileReader>,
    chunk_size: u32,
    file_size: u64,
    shared: Arc<PrefetchShared>,
) {
    let mut in_flight: Vec<(u64, PrefetchFut)> = Vec::with_capacity(MAX_IN_FLIGHT_PREFETCH);

    futures::future::poll_fn(|cx| {
        loop {
            // 0. Drop stale-epoch in-flight reads immediately on seek, or exit cleanly on close.
            let (cur_epoch, closed_now) = {
                let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                (st.epoch, st.closed)
            };
            if closed_now {
                in_flight.clear();
                return Poll::Ready(());
            }
            in_flight.retain(|(ep, _)| *ep == cur_epoch);

            // 1. Poll all in-flight prefetch futures and commit completed chunks for the active epoch.
            let mut progressed = false;
            let mut idx = 0;
            while idx < in_flight.len() {
                match in_flight[idx].1.as_mut().poll(cx) {
                    Poll::Ready((fut_epoch, off, res)) => {
                        drop(in_flight.swap_remove(idx));
                        progressed = true;
                        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                        if !st.closed
                            && st.epoch == fut_epoch
                            && matches!(st.chunks.get(&off), Some(ChunkState::InFlight(_)))
                        {
                            match res {
                                Ok(bytes) if !bytes.is_empty() => {
                                    st.chunks.insert(off, ChunkState::Ready(Arc::from(bytes)));
                                }
                                _ => {
                                    // Drop failed/empty slot so foreground read surfaces real error.
                                    st.chunks.remove(&off);
                                }
                            }
                        }
                        drop(st);
                        shared.cv.notify_all();
                    }
                    Poll::Pending => {
                        idx += 1;
                    }
                }
            }

            // 2. Dispatch full `chunk_unit` prefetch blocks (preventing splintering on small 8-64 KiB reads).
            let mut dispatched = false;
            let closed = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.closed {
                    true
                } else {
                    let mut dropped_reader = false;
                    while in_flight.len() < MAX_IN_FLIGHT_PREFETCH
                        && st.chunks.len() < MAX_CACHED_CHUNKS
                        && st.dispatched_up_to < file_size
                        && (st.target_end.saturating_sub(st.dispatched_up_to) >= st.chunk_unit
                            || st.target_end >= file_size)
                    {
                        let Some(reader) = weak_reader.upgrade() else {
                            st.chunks.clear();
                            dropped_reader = true;
                            break;
                        };
                        let off = st.dispatched_up_to;
                        let len = st.chunk_unit.min(file_size - off) as usize;
                        if len == 0 {
                            break;
                        }
                        let epoch = st.epoch;
                        st.dispatched_up_to = off + len as u64;
                        st.chunks.insert(off, ChunkState::InFlight(len));
                        in_flight.push((
                            epoch,
                            Box::pin(async move {
                                let res = read_vec_pipelined(reader, chunk_size, off, len).await;
                                (epoch, off, res)
                            }),
                        ));
                        dispatched = true;
                    }
                    if dropped_reader {
                        drop(st);
                        shared.cv.notify_all();
                        in_flight.clear();
                        return Poll::Ready(());
                    }
                    if !dispatched && !progressed {
                        // Park until foreground advances `target_end`, bumps epoch, or drops `SmbFile`.
                        st.driver_waker = Some(cx.waker().clone());
                    }
                    false
                }
            };

            if closed {
                in_flight.clear();
                return Poll::Ready(());
            }
            if !dispatched && !progressed {
                return Poll::Pending;
            }
        }
    })
    .await;
}
