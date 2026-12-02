package com.ntv.player.transfer;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import okhttp3.Request;

/**
 * The transfer state of one file (by {@link TransferSpec#key}): the blocks already fetched, the range requests in flight, the readers reading it
 * and the "shadows" readers leave behind for a while. Every read of the same file (a new connection after the player seeks, the TV's several connections, a download) shares this one copy:
 * anyone can read a fetched block and each block is fetched once.
 *
 * <h2>Scheduling ({@link #plan}, called after every change)</h2>
 * <ul>
 *   <li><b>Window</b>: every reader prefetches some blocks ahead from the block it is on. The prefetch amount doubles with the bytes it has read sequentially (a slow start):
 *       a fresh open asks for the current block only, so the player's probing when it opens a file (reading the header, seeking to the end for the index) does not pull tens of MB for nothing;
 *       once {@link TransferConfig#rampBytes} have been read the prefetch starts and from then on every doubling doubles the blocks one request covers,
 *       up to {@link TransferConfig#maxSpanBlocks} blocks per request and a window filling every connection (when the memory budget is tight the requests are made smaller
 *       so that all the connections are used).
 *   <li><b>Requests</b>: by distance from the reader, requests go out for the contiguous blocks in the window that are not fetched and have no request on them, at most as many at once as there are connections;
 *       while the length is unknown only one goes out (the first response brings the file's total length).
 *   <li><b>Cancelling and reclaiming</b>: a request whose blocks are in no window any more (the reader seeked away) is cancelled; a block outside every window (one block is kept behind each reader
 *       for small step backs) with no request writing it goes back to the memory pool.
 *   <li><b>Shadows</b>: after a reader closes, its position and prefetch amount are kept for {@link TransferConfig#lingerMs}: the blocks near it and the requests in flight stay
 *       (but no new ones go out for it) and a new reader opening nearby carries on with them and inherits its prefetch amount. When a new reader needs a connection and the shadows hold them all,
 *       a shadow's request is cancelled and given to it.
 *   <li><b>Renewal</b>: a renewable stream hitting 401 / 403 / 410 stops all requests and asks the app for a new URL ({@link TransferHub#renew});
 *       the new URL arrives and fetching carries on where it stopped, the reader only waiting a little longer; without one that status code is reported.
 *   <li><b>Throttling</b>: on 429 / 5xx the request backs off and retries using one connection fewer (never below one).
 * </ul>
 *
 * All state is protected by {@link #lock}; network IO happens outside it (on {@link Fetch}'s worker threads) and only memory copies and scheduling happen inside.
 */
final class Stream {
    final TransferHub hub;
    final TransferConfig config;
    final String key;
    final ReentrantLock lock = new ReentrantLock();
    /** There is new data or a new state: readers waiting for data wake up and look. */
    private final Condition changed = lock.newCondition();

    private String url;
    private Map<String, String> headers;
    private boolean renewable;
    private int connections;
    /** The most connections used after being throttled. */
    private int throttleCap = Integer.MAX_VALUE;
    /** The file's total length; -1 while unknown. */
    private long length = -1;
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

    /** One block: its memory, the bytes written and the request writing it. What is written is always a contiguous run from the block's start. */
    private static final class Block {
        final long index;
        final ByteBuffer buffer;
        int filled;
        Fetch owner;

        Block(long index, ByteBuffer buffer) {
            this.index = index;
            this.buffer = buffer;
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

        Window(long from, long to, int span, boolean live) {
            this.from = from;
            this.to = to;
            this.keepFrom = Math.max(0, from - 1);
            this.span = span;
            this.live = live;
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
            Reader reader = new Reader(this, spec.position, end, inheritLevel(spec.position));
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
                if (length >= 0) {
                    if (reader.position > length) throw TransferException.status(416);
                    if (reader.end < 0 || reader.end > length) reader.end = length;
                    return reader.end - reader.position;
                }
                await();
            }
        } finally {
            lock.unlock();
        }
    }

    /** A reader reads: data is copied out when there is some, otherwise it waits (making sure a request is fetching it). -1 at the reader's end. */
    int read(Reader reader, byte[] target, int offset, int max) throws IOException {
        lock.lock();
        try {
            while (true) {
                if (reader.closed) throw new IOException("reading is closed");
                if (reader.position >= reader.end) return -1;
                long index = reader.position / config.blockSize;
                int at = (int) (reader.position - index * config.blockSize);
                Block block = blocks.get(index);
                if (block != null && block.filled > at) {
                    int n = (int) Math.min(Math.min(max, block.filled - at), reader.end - reader.position);
                    ByteBuffer view = block.buffer.duplicate();
                    view.position(at);
                    view.get(target, offset, n);
                    reader.position += n;
                    reader.consumed += n;
                    int level = levelOf(reader.consumed);
                    // The next block was reached, or the prefetch amount stepped up: schedule again
                    if (level != reader.level || reader.position / config.blockSize != index) {
                        reader.level = level;
                        plan();
                    }
                    return n;
                }
                if (failure != null) throw failure;
                plan();
                await();
            }
        } finally {
            lock.unlock();
        }
    }

    /** A reader closes: it leaves a shadow, and with no readers left a clean-up is scheduled. */
    void detach(Reader reader) {
        lock.lock();
        try {
            if (!readers.remove(reader)) return;
            reader.closed = true;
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
        if (awaitingSince > 0) {
            awaitingSince = 0;
            failure = null;
        }
    }

    // ---------------------------------------------------------------- Request callbacks (called on worker threads)

    /** The HTTP request to send: the current URL, the headers and the range; null (the request ends) when the stream is closed, waiting for renewal or cancelled. */
    Request requestFor(Fetch fetch) {
        lock.lock();
        try {
            if (closed || fetch.cancelled || awaitingSince > 0) return null;
            Request.Builder request = new Request.Builder().url(url);
            for (Map.Entry<String, String> h : headers.entrySet()) request.header(h.getKey(), h.getValue());
            // No compression: byte positions of ranges refer to the original file (OkHttp adds gzip by itself and decompresses transparently)
            request.header("Accept-Encoding", "identity");
            request.header("Range", "bytes=" + fetch.position + "-" + (fetch.end - 1));
            return request.build();
        } finally {
            lock.unlock();
        }
    }

    /** A 206 response header arrived: the total length is recorded (the first response) or checked (later ones). It returns whether to go on receiving the body. */
    boolean onHeaders(Fetch fetch, long total, Map<String, List<String>> response) {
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
            fetch.end = Math.min(fetch.end, total);
            changed.signalAll();
            plan();
            return !fetch.cancelled && fetch.position < fetch.end;
        } finally {
            lock.unlock();
        }
    }

    /** A piece of body arrived and is written into a block. It returns whether to keep receiving (false once done or cancelled). */
    boolean deliver(Fetch fetch, byte[] data, int n) {
        lock.lock();
        try {
            if (fetch.cancelled || closed) return false;
            int off = 0;
            boolean completed = false;
            while (off < n && fetch.position < fetch.end) {
                long index = fetch.position / config.blockSize;
                Block block = blocks.get(index);
                int at = (int) (fetch.position - index * config.blockSize);
                if (block == null || block.owner != fetch || block.filled != at) {
                    // Should not happen: the block ownership is out of order. Better to drop this request (and reschedule later) than to write wrong data
                    fetch.cancel();
                    return false;
                }
                int k = (int) Math.min(n - off, Math.min(blockLength(index) - at, fetch.end - fetch.position));
                ByteBuffer view = block.buffer.duplicate();
                view.position(at);
                view.put(data, off, k);
                block.filled += k;
                fetch.position += k;
                off += k;
                if (block.filled >= blockLength(index)) {
                    block.owner = null;
                    completed = true;
                }
            }
            changed.signalAll();
            if (completed) plan();
            return !fetch.cancelled && fetch.position < fetch.end;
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

    /** The link expired: a renewable stream stops every request and asks the app for a URL while an unrenewable one errors. */
    void onExpired(Fetch fetch, int status) {
        lock.lock();
        try {
            if (fetch.cancelled || closed) return;
            if (!renewable) {
                fail(TransferException.status(status));
                return;
            }
            if (awaitingSince == 0) {
                awaitingSince = hub.now();
                expiredStatus = status;
                for (Fetch f : fetches) if (f != fetch) f.cancel();
                hub.requestRenew(key);
            }
            changed.signalAll();
        } finally {
            lock.unlock();
        }
    }

    /** 429 / 5xx: one connection fewer (never below one). */
    void onThrottled(Fetch fetch) {
        lock.lock();
        try {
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

    /** The request ended (for any reason): the blocks it did not finish go back to scheduling. */
    void fetchEnded(Fetch fetch) {
        lock.lock();
        try {
            fetches.remove(fetch);
            for (Block block : blocks.values()) if (block.owner == fetch) block.owner = null;
            if (closed) releaseBlocks(true);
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
        List<Window> windows = new ArrayList<>();
        for (Reader r : readers) windows.add(windowOf(r.position, r.end, r.level, true));
        for (Ghost g : ghosts) windows.add(windowOf(g.position, g.end, g.level, false));

        for (Fetch f : fetches) {
            if (!f.cancelled && !anyWants(windows, f.currentBlock(), false)) f.cancel();
        }
        for (Iterator<Block> it = blocks.values().iterator(); it.hasNext(); ) {
            Block b = it.next();
            if (b.owner == null && !anyKeeps(windows, b.index)) {
                hub.pool.release(b.buffer);
                it.remove();
            }
        }
        if (failure != null || awaitingSince > 0) return;

        int active = activeCount();
        int limit = length < 0 ? 1 : effectiveConnections();
        if (length < 0 && active > 0) return;
        // Requests go out only for live readers, nearest first
        List<long[]> needs = new ArrayList<>();
        for (int w = 0; w < windows.size(); w++) {
            Window window = windows.get(w);
            if (!window.live) continue;
            for (long b = window.from; b <= window.to; b++) {
                if (isMissing(b)) needs.add(new long[] {b - window.from, b, w});
            }
        }
        needs.sort((x, y) -> Long.compare(x[0], y[0]));
        for (long[] need : needs) {
            if (!isMissing(need[1])) continue; // A request just sent already covers it
            if (active >= limit) {
                if (!preemptGhost(windows)) break;
                active--;
            }
            if (!launch(need[1], windows.get((int) need[2]))) break; // The memory budget is spent, so it waits for the reader to consume some
            active++;
        }
    }

    /** From block `first`, sends one request for the contiguous missing blocks of a window; false when memory is short. */
    private boolean launch(long first, Window window) {
        List<Block> span = new ArrayList<>();
        long last = length < 0 ? first : Math.min(window.to, lastBlock());
        for (long i = first; i <= last && span.size() < window.span; i++) {
            Block b = blocks.get(i);
            if (b != null && (b.owner != null || b.filled >= blockLength(i))) break;
            // The range must be contiguous: when a later block already has a part, this request stops before it
            if (!span.isEmpty() && b != null && b.filled > 0) break;
            if (b == null) {
                ByteBuffer buffer = hub.pool.tryAcquire();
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
        Fetch fetch = new Fetch(this, start, end);
        for (Block b : span) b.owner = fetch;
        fetches.add(fetch);
        hub.execute(fetch);
        return true;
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
        if (length < 0) return new Window(from, from, 1, live);
        long lastNeeded = lastBlock();
        long stop = end >= 0 ? Math.min(end, length) : length;
        if (stop > 0) lastNeeded = Math.min(lastNeeded, (stop - 1) / config.blockSize);
        int conns = effectiveConnections();
        int span = level == 0 ? 1 : Math.min(config.maxSpanBlocks, 1 << Math.min(level - 1, 20));
        long ahead = level == 0 ? 0 : Math.min(config.maxAheadBlocks(), (long) conns * span);
        span = (int) Math.max(1, Math.min(span, (ahead + 1) / conns));
        return new Window(from, Math.max(from, Math.min(from + ahead, lastNeeded)), span, live);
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

    private boolean isMissing(long index) {
        if (length >= 0 && index > lastBlock()) return false;
        Block b = blocks.get(index);
        return b == null || (b.owner == null && b.filled < blockLength(index));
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
    private long blockLength(long index) {
        if (length < 0) return config.blockSize;
        return Math.max(0, Math.min(config.blockSize, length - index * config.blockSize));
    }

    private long lastBlock() {
        return length <= 0 ? 0 : (length - 1) / config.blockSize;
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

    /** Closes this stream: cancels the requests, returns the memory and removes it from the hub (called under the lock). */
    private void shutdown() {
        closed = true;
        for (Fetch f : fetches) f.cancel();
        releaseBlocks(false);
        hub.removeStream(this);
    }

    /** Returns the blocks no request is writing (`all`: after closing every request has ended, so all of them). */
    private void releaseBlocks(boolean all) {
        for (Iterator<Block> it = blocks.values().iterator(); it.hasNext(); ) {
            Block b = it.next();
            if (all || b.owner == null) {
                hub.pool.release(b.buffer);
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
