package com.ntv.player.transfer;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;

/**
 * The transfer state of one file (by {@link TransferSpec#key}): the blocks already fetched, the range requests in flight, the readers reading it
 * and the "shadows" readers leave behind for a while. Every read of the same file (a new connection after the player seeks, the TV's several connections, a download) shares this one copy:
 * anyone can read a fetched block and each block is fetched once.
 *
 * <h2>Fast path & concurrency</h2>
 * <ul>
 *   <li><b>Zero-copy direct socket reads</b>: {@link Fetch} reads directly into its exclusively-owned {@link Block#data} {@code byte[]} outside {@link #lock}
 *       and publishes progress via volatile {@link Block#filled}, only acquiring {@link #lock} on block completion or when {@link #waitingReaders} &gt; 0.
 *   <li><b>Lock-free reader fast path</b>: each {@link Reader} pins its current {@link Block} ({@link Block#pins} &gt; 0 prevents pool reclamation) and reads
 *       with zero lock acquisitions until crossing a block boundary or a slow-start ramp threshold.
 *   <li><b>Redirect URL caching</b>: after a 302 redirect from an origin API to a signed CDN edge, subsequent range requests target the cached CDN URL directly
 *       (stripping credential headers across origins) and fall back to the original URL once on expiry or error.
 *   <li><b>Bounded probe clamping</b>: initial level-0 reads with an explicit small {@code length} (e.g., 40 KiB header/index probes) request only up to {@code reader.end}
 *       instead of over-fetching a full 2 MiB block; later reads seamlessly resume from {@code block.filled}.
 *   <li><b>Additive throttle recovery</b>: after a transient 429/5xx lowers {@code throttleCap}, consecutive clean fetches gradually restore concurrency back up to {@code connections}.
 * </ul>
 */
final class Stream {
    /** Consecutive clean range fetches required to recover one throttled connection slot. */
    private static final int RECOVER_AFTER_CLEAN = 2;

    final TransferHub hub;
    final TransferConfig config;
    final String key;
    final ReentrantLock lock = new ReentrantLock();
    /** Signalled when new data or state changes arrive for blocked readers. */
    private final Condition changed = lock.newCondition();
    /** Number of reader threads currently waiting for bytes; volatile so writers skip locking when 0. */
    volatile int waitingReaders;

    private String url;
    private Map<String, String> headers;
    /** Monotonic version bumped on every renewal so stale in-flight fetches cannot poison {@link #resolvedUrl} or trigger false expiry. */
    private long urlVersion;
    /** Cached post-redirect CDN URL (null when not redirected or cleared on renewal/failure). */
    private String resolvedUrl;
    private boolean resolvedCrossOrigin;
    private boolean renewable;
    private int connections;
    /** The most connections used after being throttled. */
    private int throttleCap = Integer.MAX_VALUE;
    /** Consecutive clean fetches since the last throttle event, driving additive recovery. */
    private int cleanFetches;
    /** The file's total length; -1 while unknown. Volatile for lock-free blockLength/header checks. */
    private volatile long length = -1;
    private Map<String, List<String>> responseHeaders = Collections.emptyMap();

    private final Map<Long, Block> blocks = new HashMap<>();
    private final List<Fetch> fetches = new ArrayList<>();
    private final List<Reader> readers = new ArrayList<>();
    private final List<Ghost> ghosts = new ArrayList<>();

    /** The error handed to readers (retries exhausted, a status code, ranges unsupported); a new reader clears it, which amounts to a retry. */
    private IOException failure;
    /** When the link expired and renewal started waiting (milliseconds); 0 while not waiting. */
    private long awaitingSince;
    private int expiredStatus;
    private boolean closed;

    /** One block: its pooled byte[], contiguous filled byte count, writer ownership and active reader pins. */
    static final class Block {
        final long index;
        final byte[] data;
        /** Bytes written contiguously from offset 0; written by {@link #owner} and read lock-free by pinned readers. */
        volatile int filled;
        Fetch owner;
        int pins;

        Block(long index, byte[] data) {
            this.index = index;
            this.data = data;
        }
    }

    /** Immutable snapshot of parameters for building an OkHttp request outside {@link #lock}. */
    static final class RequestSpec {
        final String url;
        final Map<String, String> headers;
        final boolean stripCredentials;
        final boolean usedResolved;
        final long urlVersion;
        final long start;
        final long end;

        RequestSpec(String url, Map<String, String> headers, boolean stripCredentials, boolean usedResolved,
                    long urlVersion, long start, long end) {
            this.url = url;
            this.headers = headers;
            this.stripCredentials = stripCredentials;
            this.usedResolved = usedResolved;
            this.urlVersion = urlVersion;
            this.start = start;
            this.end = end;
        }
    }

    /** The position and prefetch amount a closed reader left behind. */
    private static final class Ghost {
        final long position;
        final long end;
        final int level;
        final long until;

        Ghost(long position, long end, int level, long until) {
            this.position = position;
            this.end = end;
            this.level = level;
            this.until = until;
        }
    }

    /** A reader's (or shadow's) window: blocks [from, to] to fetch and [keepFrom, to] to keep; one request spans at most `span` blocks. */
    private static final class Window {
        final long from;
        final long to;
        final long keepFrom;
        final int span;
        final boolean live;
        /** Bounded byte end for level-0 probes (-1 for unbounded reads or level > 0). */
        final long boundedEnd;

        Window(long from, long to, int span, boolean live, long boundedEnd) {
            this.from = from;
            this.to = to;
            this.keepFrom = Math.max(0, from - 1);
            this.span = span;
            this.live = live;
            this.boundedEnd = boundedEnd;
        }

        boolean wants(long block) {
            return block >= from && block <= to;
        }

        boolean keeps(long block) {
            return block >= keepFrom && block <= to;
        }
    }

    Stream(TransferHub hub, TransferSpec spec) {
        this.hub = hub;
        this.config = hub.config;
        this.key = spec.key;
        this.url = spec.url;
        this.headers = spec.headers;
        this.connections = spec.connections;
        this.renewable = spec.renewable;
    }

    // ---------------------------------------------------------------- Readers

    /** Attaches a reader; null when the stream is closed (the caller creates a new one). Opening with a new URL is a renewal. */
    Reader attach(TransferSpec spec) {
        lock.lock();
        try {
            if (closed) return null;
            if (!spec.url.equals(url) || !spec.headers.equals(headers)) applyRenewal(spec.url, spec.headers);
            connections = spec.connections;
            renewable = spec.renewable;
            failure = null;
            long end = spec.length < 0 ? -1 : spec.position + spec.length;
            int level = inheritLevel(spec.position);
            Reader reader = new Reader(this, spec.position, end, level, thresholdFor(level));
            readers.add(reader);
            plan();
            return reader;
        } finally {
            lock.unlock();
        }
    }

    /** Opens inside a shadow's window and carries on with its prefetch amount (so a TV changing connections or a small seek in the player does not slow start again). */
    private int inheritLevel(long position) {
        long block = position / config.blockSize;
        for (Iterator<Ghost> it = ghosts.iterator(); it.hasNext(); ) {
            Ghost g = it.next();
            if (windowOf(g.position, g.end, g.level, false).keeps(block)) {
                it.remove();
                return g.level;
            }
        }
        return 0;
    }

    /** Waits until the file length is known (the first response arrived) and returns the bytes this reader can read. */
    long awaitOpen(Reader reader) throws IOException {
        lock.lock();
        try {
            while (true) {
                if (failure != null) throw failure;
                long len = length;
                if (len >= 0) {
                    if (reader.position > len) throw TransferException.status(416);
                    if (reader.end < 0 || reader.end > len) reader.end = len;
                    return reader.end - reader.position;
                }
                waitingReaders++;
                try {
                    if (failure != null || length >= 0) continue;
                    await();
                } finally {
                    waitingReaders--;
                }
            }
        } finally {
            lock.unlock();
        }
    }

    /**
     * Reads bytes sequentially into {@code target[offset..]}: serves buffered bytes from the reader's pinned block
     * without acquiring {@link #lock}, falling back to the locked path only on block boundaries, ramp transitions or network waits.
     */
    int read(Reader reader, byte[] target, int offset, int max) throws IOException {
        // Lock-free fast path on the pinned current block
        Block pinned = reader.pinned;
        if (pinned != null && !reader.closed) {
            long pos = reader.position;
            long end = reader.end;
            if (pos >= end) return -1;
            int at = (int) (pos - pinned.index * config.blockSize);
            int avail = pinned.filled - at;
            if (avail > 0 && at >= 0 && at < config.blockSize) {
                int n = (int) Math.min(Math.min(max, avail), end - pos);
                System.arraycopy(pinned.data, at, target, offset, n);
                long nextPos = pos + n;
                reader.position = nextPos;
                reader.consumed += n;
                if (nextPos >= (pinned.index + 1) * config.blockSize || reader.consumed >= reader.nextRampAt) {
                    onReaderAdvance(reader);
                }
                return n;
            }
        }

        // Slow path: pin block, wait for network bytes, or handle EOF/close/errors
        lock.lock();
        try {
            while (true) {
                if (reader.closed) throw new IOException("reading is closed");
                if (reader.position >= reader.end) {
                    unpin(reader);
                    return -1;
                }
                long index = reader.position / config.blockSize;
                int at = (int) (reader.position - index * config.blockSize);
                Block block = blocks.get(index);
                if (block != null) {
                    pin(reader, block);
                    int filled = block.filled;
                    if (filled > at) {
                        int n = (int) Math.min(Math.min(max, filled - at), reader.end - reader.position);
                        System.arraycopy(block.data, at, target, offset, n);
                        reader.position += n;
                        reader.consumed += n;
                        int newLevel = Math.max(reader.level, levelOf(reader.consumed));
                        if (newLevel != reader.level || reader.position / config.blockSize != index) {
                            reader.level = newLevel;
                            reader.nextRampAt = thresholdFor(newLevel);
                            if (reader.position / config.blockSize != index) unpin(reader);
                            plan();
                        }
                        return n;
                    }
                } else {
                    unpin(reader);
                }
                if (failure != null) throw failure;
                plan();
                // Dekker check: increment waitingReaders before re-checking block.filled so no writer wakeup can be missed
                waitingReaders++;
                try {
                    Block latest = blocks.get(index);
                    if (latest != null && latest.filled > at) continue;
                    if (failure != null) throw failure;
                    await();
                } finally {
                    waitingReaders--;
                }
            }
        } finally {
            lock.unlock();
        }
    }

    /** Called when a lock-free fast-path read crossed a block boundary or a prefetch ramp threshold. */
    private void onReaderAdvance(Reader reader) {
        lock.lock();
        try {
            if (reader.closed) return;
            long index = reader.position / config.blockSize;
            if (reader.pinned != null && reader.pinned.index != index) {
                unpin(reader);
                Block next = blocks.get(index);
                if (next != null) pin(reader, next);
            }
            int newLevel = Math.max(reader.level, levelOf(reader.consumed));
            reader.level = newLevel;
            reader.nextRampAt = thresholdFor(newLevel);
            plan();
        } finally {
            lock.unlock();
        }
    }

    private static void pin(Reader reader, Block block) {
        if (reader.pinned == block) return;
        if (reader.pinned != null) reader.pinned.pins--;
        reader.pinned = block;
        block.pins++;
    }

    private static void unpin(Reader reader) {
        if (reader.pinned != null) {
            reader.pinned.pins--;
            reader.pinned = null;
        }
    }

    /** A reader closes: it unpins its block, leaves a shadow, and with no readers left a clean-up is scheduled. */
    void detach(Reader reader) {
        lock.lock();
        try {
            if (!readers.remove(reader)) return;
            reader.closed = true;
            unpin(reader);
            ghosts.add(new Ghost(reader.position, reader.end, reader.level, hub.now() + config.lingerMs));
            plan();
            changed.signalAll();
            if (readers.isEmpty()) hub.scheduleLinger(this, config.lingerMs);
        } finally {
            lock.unlock();
        }
    }

    /** When a shadow expires: with no readers left the stream is closed (requests cancelled, memory returned), otherwise nothing happens. */
    void lingerCheck() {
        lock.lock();
        try {
            if (closed || !readers.isEmpty()) return;
            long now = hub.now();
            ghosts.removeIf(g -> g.until <= now);
            if (!ghosts.isEmpty()) {
                hub.scheduleLinger(this, ghosts.get(0).until - now);
                return;
            }
            shutdown();
        } finally {
            lock.unlock();
        }
    }

    /** The URL in use now. */
    String url() {
        lock.lock();
        try {
            return url;
        } finally {
            lock.unlock();
        }
    }

    Map<String, List<String>> responseHeaders() {
        lock.lock();
        try {
            return responseHeaders;
        } finally {
            lock.unlock();
        }
    }

    /** True only before the first 206 response arrives (avoids Response.headers().toMultimap() on every subsequent chunk). */
    boolean needsResponseHeaders() {
        return length < 0;
    }

    // ---------------------------------------------------------------- Renewal

    /** Switches to a new URL (the same file): a renewal in progress carries on fetching. It returns the URL replaced. */
    String renew(String newUrl, Map<String, String> newHeaders) {
        lock.lock();
        try {
            String old = url;
            if (closed) return old;
            applyRenewal(newUrl, newHeaders);
            plan();
            changed.signalAll();
            return old;
        } finally {
            lock.unlock();
        }
    }

    private void applyRenewal(String newUrl, Map<String, String> newHeaders) {
        url = newUrl;
        headers = newHeaders;
        urlVersion++;
        resolvedUrl = null;
        resolvedCrossOrigin = false;
        if (awaitingSince > 0) {
            awaitingSince = 0;
            failure = null;
        }
    }

    // ---------------------------------------------------------------- Request callbacks (called on worker threads)

    /** Snapshots the request URL, headers and range under lock so OkHttp request construction runs outside the lock. */
    RequestSpec requestSpecFor(Fetch fetch) {
        lock.lock();
        try {
            if (closed || fetch.cancelled || awaitingSince > 0) return null;
            boolean useResolved = resolvedUrl != null;
            String target = useResolved ? resolvedUrl : url;
            return new RequestSpec(target, headers, useResolved && resolvedCrossOrigin, useResolved, urlVersion, fetch.position, fetch.end);
        } finally {
            lock.unlock();
        }
    }

    /** Clears a cached post-redirect URL if it matches {@code failedUrl}; returns true if cleared (or already renewed) so the caller retries. */
    boolean clearResolvedUrl(String failedUrl, long specUrlVersion) {
        lock.lock();
        try {
            if (specUrlVersion != urlVersion) return true;
            if (resolvedUrl != null && resolvedUrl.equals(failedUrl)) {
                resolvedUrl = null;
                resolvedCrossOrigin = false;
                return true;
            }
            return false;
        } finally {
            lock.unlock();
        }
    }

    /** A 206 response header arrived: records total length & caches any post-redirect URL. Returns whether to continue receiving. */
    boolean onHeaders(Fetch fetch, RequestSpec spec, long total, Map<String, List<String>> response, String finalUrl) {
        lock.lock();
        try {
            if (fetch.cancelled || closed) return false;
            if (length < 0) {
                length = total;
                responseHeaders = response;
            } else if (length != total) {
                fail(new IOException("the file changed while being read (length " + length + " → " + total + ")"));
                return false;
            }
            if (spec.urlVersion == urlVersion && !spec.usedResolved && finalUrl != null && !finalUrl.equals(url)) {
                resolvedUrl = finalUrl;
                resolvedCrossOrigin = !sameOrigin(url, finalUrl);
            }
            fetch.end = Math.min(fetch.end, total);
            changed.signalAll();
            plan();
            return !fetch.cancelled && fetch.position < fetch.end;
        } finally {
            lock.unlock();
        }
    }

    /** Called when a Fetch finishes filling a block completely: clears writer ownership, wakes waiters and advances scheduling. */
    void onBlockComplete(Fetch fetch, Block block) {
        lock.lock();
        try {
            if (block.owner == fetch) block.owner = null;
            if (waitingReaders > 0) changed.signalAll();
            if (closed) releaseBlocks();
            else plan();
        } finally {
            lock.unlock();
        }
    }

    /** Wakes readers waiting on in-progress bytes (only invoked when volatile {@link #waitingReaders} > 0). */
    void notifyWaiters() {
        lock.lock();
        try {
            if (waitingReaders > 0) changed.signalAll();
        } finally {
            lock.unlock();
        }
    }

    /** The body is read out: whether it was complete (an incomplete one counts as a drop and is retried from where it stopped). */
    boolean fetchDone(Fetch fetch) {
        lock.lock();
        try {
            return fetch.cancelled || closed || fetch.position >= fetch.end;
        } finally {
            lock.unlock();
        }
    }

    /** 416: the position asked for is past the end of the file. The total length is recorded and readers treat it as the end. */
    void onUnsatisfiable(Fetch fetch, long total) {
        lock.lock();
        try {
            if (fetch.cancelled || closed) return;
            if (total >= 0 && length < 0) length = total;
            if (length < 0 || fetch.position < length) fail(TransferException.status(416));
            changed.signalAll();
        } finally {
            lock.unlock();
        }
    }

    /** The server does not accept Range: this site is no longer fetched in ranges and readers fall back to plain reads. */
    void onUnsupported(Fetch fetch) {
        lock.lock();
        try {
            if (fetch.cancelled || closed) return;
            hub.markUnsupported(url);
            fail(TransferException.unsupported());
        } finally {
            lock.unlock();
        }
    }

    /** The link expired: returns true if a newer renewal is already active (caller should retry immediately), otherwise requests renewal or fails. */
    boolean onExpired(Fetch fetch, long specUrlVersion, int status) {
        lock.lock();
        try {
            if (fetch.cancelled || closed) return false;
            if (specUrlVersion != urlVersion) return true;
            if (!renewable) {
                fail(TransferException.status(status));
                return false;
            }
            if (awaitingSince == 0) {
                awaitingSince = hub.now();
                expiredStatus = status;
                resolvedUrl = null;
                resolvedCrossOrigin = false;
                for (Fetch f : fetches) if (f != fetch) f.cancel();
                hub.requestRenew(key);
            }
            changed.signalAll();
            return false;
        } finally {
            lock.unlock();
        }
    }

    /** 429 / 5xx: back off by one connection (never below one) and reset additive recovery counter. */
    void onThrottled(Fetch fetch) {
        lock.lock();
        try {
            cleanFetches = 0;
            throttleCap = Math.max(1, Math.min(throttleCap, activeCount()) - 1);
        } finally {
            lock.unlock();
        }
    }

    /** Retries exhausted or an unrecoverable status code: handed to the readers. */
    void onFailure(Fetch fetch, IOException error) {
        lock.lock();
        try {
            if (fetch.cancelled || closed) return;
            fail(error);
        } finally {
            lock.unlock();
        }
    }

    /** The request ended (for any reason): releases unfinished blocks back to scheduling and tracks clean completions for throttle recovery. */
    void fetchEnded(Fetch fetch, boolean completedCleanly) {
        lock.lock();
        try {
            fetches.remove(fetch);
            for (Block block : fetch.targets) if (block.owner == fetch) block.owner = null;
            if (completedCleanly && throttleCap < connections) {
                if (++cleanFetches >= RECOVER_AFTER_CLEAN) {
                    throttleCap = Math.min(connections, throttleCap + 1);
                    cleanFetches = 0;
                }
            }
            if (closed) releaseBlocks();
            else plan();
            changed.signalAll();
        } finally {
            lock.unlock();
        }
    }

    // ---------------------------------------------------------------- Scheduling

    /** By the readers' and shadows' windows: cancel requests no longer needed, reclaim blocks no longer needed and request the missing ones (called under the lock). */
    private void plan() {
        if (closed) return;
        long now = hub.now();
        ghosts.removeIf(g -> g.until <= now);
        List<Window> windows = new ArrayList<>(readers.size() + ghosts.size());
        long maxDist = 0;
        for (Reader r : readers) {
            Window w = windowOf(r.position, r.end, r.level, true);
            windows.add(w);
            maxDist = Math.max(maxDist, w.to - w.from);
        }
        for (Ghost g : ghosts) windows.add(windowOf(g.position, g.end, g.level, false));

        for (Fetch f : fetches) {
            if (!f.cancelled && !anyWants(windows, f.currentBlock(), false)) f.cancel();
        }
        for (Iterator<Block> it = blocks.values().iterator(); it.hasNext(); ) {
            Block b = it.next();
            if (b.owner == null && b.pins == 0 && !anyKeeps(windows, b.index)) {
                hub.pool.release(b.data);
                it.remove();
            }
        }
        if (failure != null || awaitingSince > 0) return;

        int active = activeCount();
        int limit = length < 0 ? 1 : effectiveConnections();
        if (length < 0 && active > 0) return;

        // Allocation-free nearest-first scheduling across all live reader windows by block distance d = 0..maxDist
        for (long d = 0; d <= maxDist; d++) {
            for (int wi = 0; wi < windows.size(); wi++) {
                Window window = windows.get(wi);
                if (!window.live) continue;
                long b = window.from + d;
                if (b > window.to || !isMissingFor(b, window)) continue;
                if (active >= limit) {
                    if (!preemptGhost(windows)) return;
                    active--;
                }
                if (!launch(b, window, windows)) return; // Memory budget spent; wait for reader consumption
                active++;
            }
        }
    }

    /** From block `first`, sends one request for the contiguous missing blocks of a window; false when memory is short. */
    private boolean launch(long first, Window window, List<Window> allWindows) {
        List<Block> span = new ArrayList<>(window.span);
        long last = length < 0 ? first : Math.min(window.to, lastBlock());
        for (long i = first; i <= last && span.size() < window.span; i++) {
            Block b = blocks.get(i);
            if (b != null && (b.owner != null || b.filled >= blockLength(i))) break;
            // The range must be contiguous: when a later block already has a part, this request stops before it
            if (!span.isEmpty() && b != null && b.filled > 0) break;
            if (b == null) {
                byte[] buffer = hub.pool.tryAcquire();
                if (buffer == null) break;
                b = new Block(i, buffer);
                blocks.put(i, b);
            }
            span.add(b);
        }
        if (span.isEmpty()) return false;
        Block head = span.get(0);
        long start = head.index * config.blockSize + head.filled;
        long end = (span.get(span.size() - 1).index + 1) * config.blockSize;
        if (length >= 0) end = Math.min(end, length);
        // Bounded level-0 probe clamp: only fetch up to the requested byte end instead of pulling a full 2 MiB block
        if (span.size() == 1 && window.boundedEnd > 0) {
            long bound = boundedEndForBlock(head.index, allWindows);
            if (bound > 0) end = Math.min(end, bound);
        }
        if (end <= start) return false;
        Block[] targetArray = span.toArray(new Block[0]);
        Fetch fetch = new Fetch(this, targetArray, start, end);
        for (Block b : targetArray) b.owner = fetch;
        fetches.add(fetch);
        hub.execute(fetch);
        return true;
    }

    /** Returns the furthest bounded end among live windows wanting {@code blockIndex}, or -1 if any live window is unbounded. */
    private static long boundedEndForBlock(long blockIndex, List<Window> windows) {
        long maxEnd = -1;
        for (Window w : windows) {
            if (!w.live || !w.wants(blockIndex)) continue;
            if (w.boundedEnd < 0) return -1;
            if (w.boundedEnd > maxEnd) maxEnd = w.boundedEnd;
        }
        return maxEnd;
    }

    /** With every connection taken, cancels a request fetching only for a shadow to give it to a live reader; false when there is none. */
    private boolean preemptGhost(List<Window> windows) {
        for (Fetch f : fetches) {
            if (!f.cancelled && !anyWants(windows, f.currentBlock(), true)) {
                f.cancel();
                return true;
            }
        }
        return false;
    }

    /**
     * One reader's window. The prefetch amount: 0 until rampBytes have been read sequentially (only the current block), then doubling per step: one request spans `span` blocks
     * (1, 2, 4... up to maxSpanBlocks) and the window is connections × span blocks (at most half the memory budget); when the budget cannot fill it the requests are made smaller
     * so all the connections are used. While the length is unknown only the current block counts.
     */
    private Window windowOf(long position, long end, int level, boolean live) {
        long from = position / config.blockSize;
        long bound = level == 0 && end > 0 ? end : -1;
        if (length < 0) return new Window(from, from, 1, live, bound);
        long lastNeeded = lastBlock();
        long stop = end >= 0 ? Math.min(end, length) : length;
        if (stop > 0) lastNeeded = Math.min(lastNeeded, (stop - 1) / config.blockSize);
        int conns = effectiveConnections();
        int span = level == 0 ? 1 : Math.min(config.maxSpanBlocks, 1 << Math.min(level - 1, 20));
        long ahead = level == 0 ? 0 : Math.min(config.maxAheadBlocks(), (long) conns * span);
        span = (int) Math.max(1, Math.min(span, (ahead + 1) / conns));
        return new Window(from, Math.max(from, Math.min(from + ahead, lastNeeded)), span, live, bound);
    }

    /** Bytes read sequentially → the prefetch step: 0 below rampBytes and one more step per doubling after that. */
    private int levelOf(long consumed) {
        int level = 0;
        long threshold = config.rampBytes;
        while (consumed >= threshold && level < 30) {
            level++;
            threshold <<= 1;
        }
        return level;
    }

    /** Next `consumed` byte threshold that advances past `level` (Long.MAX_VALUE at max level). */
    private long thresholdFor(int level) {
        if (level >= 30) return Long.MAX_VALUE;
        long t = config.rampBytes;
        for (int i = 0; i < level; i++) {
            if (t > Long.MAX_VALUE >>> 1) return Long.MAX_VALUE;
            t <<= 1;
        }
        return t;
    }

    private boolean isMissingFor(long index, Window window) {
        if (length >= 0 && index > lastBlock()) return false;
        Block b = blocks.get(index);
        if (b == null) return true;
        if (b.owner != null) return false;
        long need = blockLength(index);
        if (window.boundedEnd > 0) {
            long relEnd = window.boundedEnd - index * config.blockSize;
            if (relEnd < need) need = relEnd;
        }
        return b.filled < need;
    }

    private static boolean anyWants(List<Window> windows, long block, boolean liveOnly) {
        for (Window w : windows) if ((!liveOnly || w.live) && w.wants(block)) return true;
        return false;
    }

    private static boolean anyKeeps(List<Window> windows, long block) {
        for (Window w : windows) if (w.keeps(block)) return true;
        return false;
    }

    private int activeCount() {
        int n = 0;
        for (Fetch f : fetches) if (!f.cancelled) n++;
        return n;
    }

    private int effectiveConnections() {
        return Math.max(1, Math.min(connections, throttleCap));
    }

    /** The length of block `index`: the last one may be short. */
    long blockLength(long index) {
        long len = length;
        if (len < 0) return config.blockSize;
        return Math.max(0, Math.min(config.blockSize, len - index * config.blockSize));
    }

    private long lastBlock() {
        long len = length;
        return len <= 0 ? 0 : (len - 1) / config.blockSize;
    }

    private static boolean sameOrigin(String a, String b) {
        String oa = TransferHub.originOf(a);
        return oa != null && oa.equals(TransferHub.originOf(b));
    }

    // ---------------------------------------------------------------- Wrapping up

    private void fail(IOException error) {
        failure = error;
        for (Fetch f : fetches) f.cancel();
        changed.signalAll();
    }

    /** Waits for new data or a new state (at most half a second, checking on the way whether renewal timed out). */
    private void await() throws IOException {
        if (awaitingSince > 0 && hub.now() - awaitingSince >= config.renewTimeoutMs) {
            awaitingSince = 0;
            fail(TransferException.status(expiredStatus));
            return;
        }
        try {
            changed.await(500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException("reading was interrupted");
        }
    }

    /** Closes this stream: cancels the requests, returns unowned memory and removes it from the hub (called under the lock). */
    private void shutdown() {
        closed = true;
        for (Fetch f : fetches) f.cancel();
        releaseBlocks();
        hub.removeStream(this);
    }

    /** Returns blocks that no active fetch owns and no reader pins back to the pool. */
    private void releaseBlocks() {
        for (Iterator<Block> it = blocks.values().iterator(); it.hasNext(); ) {
            Block b = it.next();
            if (b.owner == null && b.pins == 0) {
                hub.pool.release(b.data);
                it.remove();
            }
        }
    }

    // ---------------------------------------------------------------- For tests

    int fetchCount() {
        lock.lock();
        try {
            return activeCount();
        } finally {
            lock.unlock();
        }
    }
}
