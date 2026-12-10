package com.ntv.player.transfer;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * Shared transfer state for one file (by {@link TransferSpec#key}): fetched blocks, in-flight range requests,
 * active readers, and short-lived reader shadows ("ghosts"). Every reader of the same file shares this state
 * so each block is fetched once.
 *
 * <p>Network I/O runs lock-free: {@link Fetch} reads directly from sockets into its exclusively-owned
 * {@link Block#data} arrays outside the stream monitor and publishes progress via volatile {@link Block#filled}.
 * State transitions, block scheduling, redirect URL caching, bounded probe clamping, and additive throttle
 * recovery are synchronized on the stream monitor.
 */
final class Stream {
    /** Consecutive clean range fetches required to recover one throttled connection slot. */
    private static final int RECOVER_AFTER_CLEAN = 2;

    final TransferHub hub;
    final TransferConfig config;
    final String key;

    private String url;
    private Map<String, String> headers;
    /** Monotonic version bumped on every renewal so stale in-flight fetches cannot poison {@link #resolvedUrl} or trigger false expiry. */
    private long urlVersion;
    /** Cached post-redirect CDN URL (null when not redirected or cleared on renewal/failure). */
    private String resolvedUrl;
    private boolean resolvedCrossOrigin;
    private boolean renewable;
    private int connections;
    /** Connection cap after throttling. */
    private int throttleCap = Integer.MAX_VALUE;
    /** Consecutive clean fetches since the last throttle event, driving additive recovery. */
    private int cleanFetches;
    /** Total file length; -1 while unknown. Volatile for lock-free length/header checks from Fetch workers. */
    private volatile long length = -1;
    private Map<String, List<String>> responseHeaders = Collections.emptyMap();

    private final Map<Long, Block> blocks = new HashMap<>();
    private final List<Fetch> fetches = new ArrayList<>();
    private final List<Reader> readers = new ArrayList<>();
    private final List<Ghost> ghosts = new ArrayList<>();

    /** Failure handed to readers; cleared when a new reader attaches (retrying the stream). */
    private IOException failure;
    /** Timestamp (ms) when expiry renewal wait began; 0 while not waiting. */
    private long awaitingSince;
    private int expiredStatus;
    private boolean closed;

    /** One cached block: pooled byte[], contiguous filled count, and current writer ownership. */
    static final class Block {
        final long index;
        final byte[] data;
        /** Contiguous bytes written from offset 0; written by {@link #owner} outside the monitor. */
        volatile int filled;
        Fetch owner;

        Block(long index, byte[] data) {
            this.index = index;
            this.data = data;
        }
    }

    /** Immutable snapshot of parameters for building an OkHttp request outside the stream monitor. */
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

    /** The position and prefetch level left behind by a recently closed reader. */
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

    /** A reader or shadow window: fetch blocks [from, to], retain [keepFrom, to], max `span` blocks per request. */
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

    /** Attaches a reader; returns null if closed (caller creates a new stream). A new URL counts as a renewal. */
    synchronized Reader attach(TransferSpec spec) {
        if (closed) return null;
        if (!spec.url.equals(url) || !spec.headers.equals(headers)) applyRenewal(spec.url, spec.headers);
        connections = spec.connections;
        renewable = spec.renewable;
        failure = null;
        long end = spec.length < 0 ? -1 : spec.position + spec.length;
        Reader reader = new Reader(this, spec.position, end, inheritLevel(spec.position));
        readers.add(reader);
        plan();
        return reader;
    }

    /** Inherits prefetch level when opening inside a shadow's window so small seeks or reconnects skip slow-start. */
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

    /** Waits until the file length is known and returns the total bytes this reader will deliver. */
    synchronized long awaitOpen(Reader reader) throws IOException {
        while (true) {
            if (failure != null) throw failure;
            long len = length;
            if (len >= 0) {
                if (reader.position > len) throw TransferException.status(416);
                if (reader.end < 0 || reader.end > len) reader.end = len;
                return reader.end - reader.position;
            }
            await();
        }
    }

    /** Reads bytes sequentially into {@code target[offset..]}, blocking until buffered bytes arrive or EOF/error. */
    synchronized int read(Reader reader, byte[] target, int offset, int max) throws IOException {
        while (true) {
            if (reader.closed) throw new IOException("reading is closed");
            if (reader.position >= reader.end) return -1;
            long index = reader.position / config.blockSize;
            int at = (int) (reader.position - index * config.blockSize);
            Block block = blocks.get(index);
            if (block != null) {
                int filled = block.filled;
                if (filled > at) {
                    int n = (int) Math.min(Math.min(max, filled - at), reader.end - reader.position);
                    System.arraycopy(block.data, at, target, offset, n);
                    reader.position += n;
                    reader.consumed += n;
                    int newLevel = Math.max(reader.level, levelOf(reader.consumed));
                    if (newLevel != reader.level || reader.position / config.blockSize != index) {
                        reader.level = newLevel;
                        plan();
                    }
                    return n;
                }
            }
            if (failure != null) throw failure;
            plan();
            await();
        }
    }

    /** Detaches a reader, leaving a lingering shadow and scheduling cleanup when no readers remain. */
    synchronized void detach(Reader reader) {
        if (!readers.remove(reader)) return;
        reader.closed = true;
        ghosts.add(new Ghost(reader.position, reader.end, reader.level, hub.now() + config.lingerMs));
        plan();
        notifyAll();
        if (readers.isEmpty()) hub.scheduleLinger(this, config.lingerMs);
    }

    /** Closes the stream once all shadows expire and no readers remain. */
    synchronized void lingerCheck() {
        if (closed || !readers.isEmpty()) return;
        long now = hub.now();
        ghosts.removeIf(g -> g.until <= now);
        if (!ghosts.isEmpty()) {
            hub.scheduleLinger(this, ghosts.get(0).until - now);
            return;
        }
        shutdown();
    }

    synchronized String url() {
        return url;
    }

    synchronized Map<String, List<String>> responseHeaders() {
        return responseHeaders;
    }

    /** True only before the first 206 response arrives (avoids multimap allocation on subsequent ranges). */
    boolean needsResponseHeaders() {
        return length < 0;
    }

    // ---------------------------------------------------------------- Renewal

    /** Switches to a renewed URL for the same file and resumes waiting readers. Returns the replaced URL. */
    synchronized String renew(String newUrl, Map<String, String> newHeaders) {
        String old = url;
        if (closed) return old;
        applyRenewal(newUrl, newHeaders);
        plan();
        notifyAll();
        return old;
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

    // ---------------------------------------------------------------- Request callbacks (worker threads)

    /** Snapshots URL, headers, and byte range under monitor so OkHttp construction runs lock-free. */
    synchronized RequestSpec requestSpecFor(Fetch fetch) {
        if (closed || fetch.cancelled || awaitingSince > 0) return null;
        boolean useResolved = resolvedUrl != null;
        String target = useResolved ? resolvedUrl : url;
        return new RequestSpec(target, headers, useResolved && resolvedCrossOrigin, useResolved, urlVersion, fetch.position, fetch.end);
    }

    /** Clears a cached post-redirect URL if it matches {@code failedUrl}; returns true if caller should retry. */
    synchronized boolean clearResolvedUrl(String failedUrl, long specUrlVersion) {
        if (specUrlVersion != urlVersion) return true;
        if (resolvedUrl != null && resolvedUrl.equals(failedUrl)) {
            resolvedUrl = null;
            resolvedCrossOrigin = false;
            return true;
        }
        return false;
    }

    /** Records file length and post-redirect URL on a 206 response; returns whether the fetch should continue. */
    synchronized boolean onHeaders(Fetch fetch, RequestSpec spec, long total, Map<String, List<String>> response, String finalUrl) {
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
        notifyAll();
        plan();
        return !fetch.cancelled && fetch.position < fetch.end;
    }

    /** Clears writer ownership on a filled block, wakes waiting readers, and advances scheduling. */
    synchronized void onBlockComplete(Fetch fetch, Block block) {
        if (block.owner == fetch) block.owner = null;
        notifyAll();
        if (closed) releaseBlocks();
        else plan();
    }

    /** Wakes readers waiting for in-progress bytes. */
    synchronized void notifyWaiters() {
        notifyAll();
    }

    /** Returns whether the fetch finished its assigned range (or was cancelled/closed). */
    synchronized boolean fetchDone(Fetch fetch) {
        return fetch.cancelled || closed || fetch.position >= fetch.end;
    }

    /** Handles HTTP 416: records known total length and fails if the requested position is within bounds. */
    synchronized void onUnsatisfiable(Fetch fetch, long total) {
        if (fetch.cancelled || closed) return;
        if (total >= 0 && length < 0) length = total;
        if (length < 0 || fetch.position < length) fail(TransferException.status(416));
        notifyAll();
    }

    /** Marks the site as not supporting Range and fails current readers so callers fall back to plain reads. */
    synchronized void onUnsupported(Fetch fetch) {
        if (fetch.cancelled || closed) return;
        hub.markUnsupported(url);
        fail(TransferException.unsupported());
    }

    /** Handles link expiry (401/403/410): returns true if already renewed so caller retries immediately. */
    synchronized boolean onExpired(Fetch fetch, long specUrlVersion, int status) {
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
        notifyAll();
        return false;
    }

    /** Reduces concurrency by one (floor 1) on 429/5xx and resets additive recovery progress. */
    synchronized void onThrottled() {
        cleanFetches = 0;
        throttleCap = Math.max(1, Math.min(throttleCap, activeCount()) - 1);
    }

    /** Delivers an unrecoverable or retry-exhausted failure to readers. */
    synchronized void onFailure(Fetch fetch, IOException error) {
        if (fetch.cancelled || closed) return;
        fail(error);
    }

    /** Cleans up a finished fetch, returns unfinished blocks to scheduling, and tracks throttle recovery. */
    synchronized void fetchEnded(Fetch fetch, boolean completedCleanly) {
        fetches.remove(fetch);
        for (Block block : fetch.targets) if (block.owner == fetch) block.owner = null;
        if (completedCleanly && throttleCap < connections && ++cleanFetches >= RECOVER_AFTER_CLEAN) {
            throttleCap = Math.min(connections, throttleCap + 1);
            cleanFetches = 0;
        }
        if (closed) releaseBlocks();
        else plan();
        notifyAll();
    }

    // ---------------------------------------------------------------- Scheduling

    /** Reconciles active fetches and cached blocks against live reader and shadow windows (called under monitor). */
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
            if (b.owner == null && !anyKeeps(windows, b.index)) {
                hub.pool.release(b.data);
                it.remove();
            }
        }
        if (failure != null || awaitingSince > 0) return;

        int active = activeCount();
        int limit = length < 0 ? 1 : effectiveConnections();
        if (length < 0 && active > 0) return;

        // Nearest-first scheduling across all live reader windows by block distance d = 0..maxDist
        for (long d = 0; d <= maxDist; d++) {
            for (Window window : windows) {
                if (!window.live) continue;
                long b = window.from + d;
                if (b > window.to || !isMissingFor(b, window)) continue;
                if (active >= limit) {
                    if (!preemptGhost(windows)) return;
                    active--;
                }
                if (!launch(b, window, windows)) return; // Memory budget full; wait for consumption
                active++;
            }
        }
    }

    /** Launches one contiguous range fetch starting at block {@code first}; returns false when memory budget is full. */
    private boolean launch(long first, Window window, List<Window> allWindows) {
        List<Block> span = new ArrayList<>(window.span);
        long last = length < 0 ? first : Math.min(window.to, lastBlock());
        for (long i = first; i <= last && span.size() < window.span; i++) {
            Block b = blocks.get(i);
            if (b != null && (b.owner != null || b.filled >= blockLength(i))) break;
            if (!span.isEmpty() && b != null && b.filled > 0) break; // Keep request range contiguous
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
        // Clamp level-0 bounded probes so small header reads do not over-fetch a full block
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

    /** Returns the furthest bounded end among live windows wanting {@code blockIndex}, or -1 if any is unbounded. */
    private static long boundedEndForBlock(long blockIndex, List<Window> windows) {
        long maxEnd = -1;
        for (Window w : windows) {
            if (!w.live || !w.wants(blockIndex)) continue;
            if (w.boundedEnd < 0) return -1;
            if (w.boundedEnd > maxEnd) maxEnd = w.boundedEnd;
        }
        return maxEnd;
    }

    /** Cancels one shadow-only fetch to free a connection slot for a live reader. */
    private boolean preemptGhost(List<Window> windows) {
        for (Fetch f : fetches) {
            if (!f.cancelled && !anyWants(windows, f.currentBlock(), true)) {
                f.cancel();
                return true;
            }
        }
        return false;
    }

    /** Computes a reader or shadow window with slow-start ramp and memory-budget clamping. */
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

    /** Sequential bytes consumed -> slow-start prefetch level (0 below rampBytes, +1 per doubling). */
    private int levelOf(long consumed) {
        int level = 0;
        long threshold = config.rampBytes;
        while (consumed >= threshold && level < 30) {
            level++;
            threshold <<= 1;
        }
        return level;
    }

    private boolean isMissingFor(long index, Window window) {
        if (length >= 0 && index > lastBlock()) return false;
        Block b = blocks.get(index);
        if (b == null) return true;
        if (b.owner != null) return false;
        long need = blockLength(index);
        if (window.boundedEnd > 0) need = Math.min(need, window.boundedEnd - index * config.blockSize);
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

    /** Returns the expected byte length of {@code index} (the final block may be short). */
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
        notifyAll();
    }

    /** Waits up to 500 ms for progress or state changes, checking renewal timeout along the way. */
    private void await() throws IOException {
        if (awaitingSince > 0 && hub.now() - awaitingSince >= config.renewTimeoutMs) {
            awaitingSince = 0;
            fail(TransferException.status(expiredStatus));
            return;
        }
        try {
            wait(500);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException("reading was interrupted");
        }
    }

    /** Closes the stream, cancels in-flight fetches, releases unowned blocks, and unregisters from the hub. */
    private void shutdown() {
        closed = true;
        for (Fetch f : fetches) f.cancel();
        releaseBlocks();
        hub.removeStream(this);
    }

    /** Returns all unowned blocks back to the pool. */
    private void releaseBlocks() {
        for (Iterator<Block> it = blocks.values().iterator(); it.hasNext(); ) {
            Block b = it.next();
            if (b.owner == null) {
                hub.pool.release(b.data);
                it.remove();
            }
        }
    }

    // ---------------------------------------------------------------- For tests

    synchronized int fetchCount() {
        return activeCount();
    }
}
