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
    pin::Pin,
    sync::{Arc, Condvar, Mutex, MutexGuard, Weak},
    task::{Poll, Waker},
    thread,
};

use futures::{Stream, executor::block_on, future::try_join_all, stream::FuturesUnordered};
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

    fn lock(&self) -> MutexGuard<'_, PrefetchState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Drop for SmbFile {
    fn drop(&mut self) {
        let waker = {
            let mut st = self.prefetch.lock();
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
        Ok(Self {
            reader: Arc::new(reader),
            chunk_size: max_read_size.clamp(4096, 1024 * 1024),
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
        self.prefetch.lock().last_end = position + filled as u64;
        Ok(filled)
    }

    /// Reads up to `len` bytes from `position`, returning an owned `Vec<u8>`.
    pub fn read_at_vec(&self, position: u64, len: u64) -> Result<Vec<u8>, SmbError> {
        let file_size = self.reader.size();
        if len == 0 || position >= file_size {
            return Ok(Vec::new());
        }
        let mut buf = vec![0u8; len.min(file_size - position) as usize];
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
            let mut st = self.prefetch.lock();
            if st.last_end == position
                || (st.seq_streak > 0 && has_covering_chunk(&st.chunks, position))
            {
                st.seq_streak = st.seq_streak.saturating_add(1);
            } else {
                // Random seek or concurrent unrelated offset: reset sequential tracking and bump
                // epoch so stale in-flight prefetches are dropped immediately.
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

                st.dispatched_up_to = st.dispatched_up_to.max(after_current);
                st.target_end = st.target_end.max(horizon);

                // Evict Ready chunks strictly behind the cursor (never evict InFlight slots).
                let keep_from = position.saturating_sub(unit);
                st.chunks.retain(|&off, state| {
                    !matches!(state, ChunkState::Ready(b) if off + b.len() as u64 <= keep_from)
                });
                let mut excess = st.chunks.len().saturating_sub(MAX_CACHED_CHUNKS);
                if excess > 0 {
                    st.chunks.retain(|&off, state| {
                        if excess > 0
                            && matches!(state, ChunkState::Ready(b) if off + b.len() as u64 <= position)
                        {
                            excess -= 1;
                            return false;
                        }
                        true
                    });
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
                self.prefetch.lock().driver_started = false;
            }
        } else if let Some(w) = waker {
            w.wake();
        }
    }

    /// Looks up `pos` in the read-ahead cache, waiting on `Condvar` if a covering chunk is already
    /// in flight on the wire.
    fn take_from_cache(&self, pos: u64, rem: usize) -> CacheHit {
        let mut st = self.prefetch.lock();
        loop {
            if let Some((&start, state)) = st.chunks.range(..=pos).next_back() {
                match state {
                    ChunkState::Ready(data) => {
                        let end = start + data.len() as u64;
                        if pos < end {
                            let copy_len = ((end - pos) as usize).min(rem);
                            return CacheHit::ReadySlice(
                                data.clone(),
                                (pos - start) as usize,
                                copy_len,
                            );
                        }
                    }
                    ChunkState::InFlight(len) if pos < start + *len as u64 => {
                        if st.closed {
                            return CacheHit::Miss(rem);
                        }
                        st = self.prefetch.cv.wait(st).unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                    ChunkState::InFlight(_) => {}
                }
            }
            // Clamp the uncached miss length so we stop cleanly at the next cached/in-flight chunk.
            let miss_len = st
                .chunks
                .range((pos + 1)..)
                .next()
                .map_or(rem, |(&next_off, _)| ((next_off - pos) as usize).min(rem));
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
        for part in try_join_all(futs).await? {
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

async fn prefetch_chunk(
    reader: Arc<FileReader>,
    chunk_size: u32,
    epoch: u64,
    offset: u64,
    len: usize,
) -> (u64, u64, Result<Vec<u8>, SmbError>) {
    let res = if len <= chunk_size as usize {
        reader
            .read_at(offset, len as u64)
            .await
            .map_err(SmbError::from)
    } else {
        let mut out = vec![0u8; len];
        read_into_pipelined(&reader, chunk_size, &mut out, offset)
            .await
            .map(|n| {
                out.truncate(n);
                out
            })
    };
    (epoch, offset, res)
}

/// Single-thread async driver that keeps up to `MAX_IN_FLIGHT_PREFETCH` chunks pipelined ahead of
/// sequential reads, sleeping with 0% CPU when caught up and exiting immediately on `SmbFile::drop`.
async fn drive_prefetch(
    weak_reader: Weak<FileReader>,
    chunk_size: u32,
    file_size: u64,
    shared: Arc<PrefetchShared>,
) {
    let mut in_flight = FuturesUnordered::new();
    let mut active_epoch = 0u64;

    futures::future::poll_fn(|cx| {
        loop {
            // 0. Drop stale-epoch in-flight reads immediately on seek, or exit cleanly on close.
            {
                let st = shared.lock();
                if st.closed {
                    in_flight.clear();
                    return Poll::Ready(());
                }
                if st.epoch != active_epoch {
                    in_flight.clear();
                    active_epoch = st.epoch;
                }
            }

            // 1. Poll in-flight prefetch futures and commit completed chunks for the active epoch.
            let mut progressed = false;
            while let Poll::Ready(Some((fut_epoch, off, res))) =
                Pin::new(&mut in_flight).poll_next(cx)
            {
                let res: Result<Vec<u8>, SmbError> = res;
                progressed = true;
                let mut st = shared.lock();
                if !st.closed
                    && st.epoch == fut_epoch
                    && matches!(st.chunks.get(&off), Some(ChunkState::InFlight(_)))
                {
                    match res {
                        Ok(bytes) if !bytes.is_empty() => {
                            st.chunks.insert(off, ChunkState::Ready(Arc::from(bytes)));
                        }
                        _ => {
                            st.chunks.remove(&off);
                        }
                    }
                }
                drop(st);
                shared.cv.notify_all();
            }

            // 2. Dispatch full `chunk_unit` prefetch blocks (preventing splintering on small reads).
            let mut dispatched = false;
            {
                let mut st = shared.lock();
                if st.closed {
                    in_flight.clear();
                    return Poll::Ready(());
                }
                if st.epoch != active_epoch {
                    in_flight.clear();
                    active_epoch = st.epoch;
                }
                while in_flight.len() < MAX_IN_FLIGHT_PREFETCH
                    && st.chunks.len() < MAX_CACHED_CHUNKS
                    && st.dispatched_up_to < file_size
                    && (st.target_end.saturating_sub(st.dispatched_up_to) >= st.chunk_unit
                        || st.target_end >= file_size)
                {
                    let Some(reader) = weak_reader.upgrade() else {
                        st.chunks.clear();
                        drop(st);
                        shared.cv.notify_all();
                        in_flight.clear();
                        return Poll::Ready(());
                    };
                    let off = st.dispatched_up_to;
                    let len = st.chunk_unit.min(file_size - off) as usize;
                    if len == 0 {
                        break;
                    }
                    st.dispatched_up_to = off + len as u64;
                    st.chunks.insert(off, ChunkState::InFlight(len));
                    in_flight.push(prefetch_chunk(reader, chunk_size, active_epoch, off, len));
                    dispatched = true;
                }
                if !dispatched && !progressed {
                    // Park until foreground advances `target_end`, bumps epoch, or drops `SmbFile`.
                    st.driver_waker = Some(cx.waker().clone());
                    return Poll::Pending;
                }
            }
        }
    })
    .await;
}
