package com.ntv.player.transfer;

import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import okhttp3.Call;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * One range request: a worker thread pulls the stretch [{@link #position}, {@link #end}) over one connection,
 * reading straight from the socket into the stream's pooled block arrays without intermediate bounce copies or lock contention.
 * Drops, timeouts and 5xx / 429 are retried from where they stopped with exponential backoff; cached redirect URLs automatically
 * fall back to the original URL once on expiry/error before escalating.
 */
final class Fetch implements Runnable {
    private static final String[] CREDENTIALS = {"Authorization", "Cookie", "Proxy-Authorization"};

    final Stream stream;
    /** The ordered blocks exclusively owned by this fetch until completed or fetchEnded(). */
    final Stream.Block[] targets;
    /** The next byte to receive (an absolute position); updated exclusively by this worker thread. */
    volatile long position;
    /** Receiving up to here (exclusive). May shrink once the file length is known. */
    volatile long end;
    /** Cancelled: nothing more is written and it ends as soon as it can. */
    volatile boolean cancelled;

    private volatile Call call;
    private final Object sleeper = new Object();
    /** The number of failures in a row, reset as soon as data arrives. */
    private int failures;
    /** Whether this fetch finished its entire assigned range cleanly without throttling/errors. */
    private boolean completedCleanly;

    Fetch(Stream stream, Stream.Block[] targets, long position, long end) {
        this.stream = stream;
        this.targets = targets;
        this.position = position;
        this.end = end;
    }

    /** The block being received. */
    long currentBlock() {
        return position / stream.config.blockSize;
    }

    /** Cancels (called under the stream's lock), interrupting the network call in flight and the backoff wait. */
    void cancel() {
        cancelled = true;
        Call c = call;
        if (c != null) c.cancel();
        synchronized (sleeper) {
            sleeper.notifyAll();
        }
    }

    @Override
    public void run() {
        try {
            while (!cancelled) {
                Stream.RequestSpec spec = stream.requestSpecFor(this);
                if (spec == null) return;
                Request request = buildRequest(spec);
                IOException error;
                try {
                    Call c = stream.hub.client.newCall(request);
                    call = c;
                    if (cancelled) {
                        c.cancel();
                        return;
                    }
                    try (Response response = c.execute()) {
                        int outcome = handle(response, spec);
                        if (outcome == OUTCOME_DONE) return;
                        if (outcome == OUTCOME_RETRY_ORIGINAL) continue;
                        error = new IOException("the connection ended early");
                    }
                } catch (IOException e) {
                    if (cancelled) return;
                    // If a cached redirect target failed (or renewal replaced the URL), clear it and retry via the current URL immediately
                    if (spec.usedResolved && stream.clearResolvedUrl(spec.url, spec.urlVersion)) continue;
                    error = e;
                }
                failures++;
                if (failures >= stream.config.maxAttempts) {
                    stream.onFailure(this, error);
                    return;
                }
                backoff();
            }
        } finally {
            stream.fetchEnded(this, completedCleanly);
        }
    }

    private static Request buildRequest(Stream.RequestSpec spec) {
        Request.Builder request = new Request.Builder().url(spec.url);
        for (Map.Entry<String, String> h : spec.headers.entrySet()) {
            if (spec.stripCredentials && isCredential(h.getKey())) continue;
            request.header(h.getKey(), h.getValue());
        }
        // No compression: byte positions of ranges refer to the original file (OkHttp adds gzip by itself and decompresses transparently)
        request.header("Accept-Encoding", "identity");
        request.header("Range", "bytes=" + spec.start + "-" + (spec.end - 1));
        return request.build();
    }

    private static boolean isCredential(String name) {
        for (String cred : CREDENTIALS) if (cred.equalsIgnoreCase(name)) return true;
        return false;
    }

    private static final int OUTCOME_DONE = 0;
    private static final int OUTCOME_RETRY = 1;
    private static final int OUTCOME_RETRY_ORIGINAL = 2;

    /**
     * Handles one response: OUTCOME_DONE ends this request, OUTCOME_RETRY_ORIGINAL immediately retries via the pre-redirect URL,
     * and OUTCOME_RETRY retries after backoff; an IOException is a retryable failure.
     */
    private int handle(Response response, Stream.RequestSpec spec) throws IOException {
        int code = response.code();
        if (code == 206) {
            ContentRange range = ContentRange.parse(response.header("Content-Range"));
            if (range == null || range.total < 0) {
                stream.onUnsupported(this);
                return OUTCOME_DONE;
            }
            long expected = position;
            if (range.start != expected) {
                throw new IOException("the server's range starts at " + range.start + ", " + expected + " was asked for");
            }
            String finalUrl = response.request().url().toString();
            Map<String, List<String>> respHeaders = stream.needsResponseHeaders()
                    ? response.headers().toMultimap()
                    : Collections.emptyMap();
            if (!stream.onHeaders(this, spec, range.total, respHeaders, finalUrl)) return OUTCOME_DONE;
            ResponseBody body = response.body();
            if (body == null) throw new IOException("the response has no body");
            if (receive(body.byteStream())) {
                if (!cancelled && position >= end) completedCleanly = true;
                return OUTCOME_DONE;
            }
            return OUTCOME_RETRY;
        }
        if (code == 416) {
            ContentRange range = ContentRange.parse(response.header("Content-Range"));
            stream.onUnsatisfiable(this, range == null ? -1 : range.total);
            return OUTCOME_DONE;
        }
        if (code == 200) {
            stream.onUnsupported(this);
            return OUTCOME_DONE;
        }
        // A cached CDN redirect URL expiring/404ing falls back to the original URL once before declaring link expiry or failure
        if (spec.usedResolved && (TransferException.isExpiry(code) || code == 404) && stream.clearResolvedUrl(spec.url, spec.urlVersion)) {
            return OUTCOME_RETRY_ORIGINAL;
        }
        if (TransferException.isExpiry(code)) {
            return stream.onExpired(this, spec.urlVersion, code) ? OUTCOME_RETRY_ORIGINAL : OUTCOME_DONE;
        }
        if (TransferException.isThrottle(code)) {
            stream.onThrottled(this);
            throw TransferException.status(code);
        }
        stream.onFailure(this, TransferException.status(code));
        return OUTCOME_DONE;
    }

    /**
     * Streams socket bytes directly into the owned blocks' pooled {@code byte[]} arrays without acquiring {@link Stream#lock}
     * during I/O or memory writes; only touches the lock on block completion or when a reader is blocked waiting for data.
     */
    private boolean receive(InputStream in) throws IOException {
        int blockSize = stream.config.blockSize;
        int ti = 0;
        while (!cancelled && position < end) {
            while (ti < targets.length && position >= (targets[ti].index + 1) * blockSize) ti++;
            if (ti >= targets.length) return true;
            Stream.Block block = targets[ti];
            long blockStart = block.index * blockSize;
            int at = (int) (position - blockStart);
            int targetEnd = (int) Math.min(blockSize, end - blockStart);
            int want = targetEnd - at;
            if (want <= 0) {
                ti++;
                continue;
            }
            int n = in.read(block.data, at, want);
            if (n < 0) return stream.fetchDone(this);
            if (n == 0) continue;
            failures = 0;
            if (cancelled) return true;
            int newFilled = at + n;
            // Release-store publishes bytes [at, newFilled) to lock-free readers before checking waitingReaders
            block.filled = newFilled;
            position += n;
            long fullLen = stream.blockLength(block.index);
            if (newFilled >= fullLen) {
                stream.onBlockComplete(this, block);
                ti++;
            } else if (stream.waitingReaders > 0) {
                stream.notifyWaiters();
            }
        }
        if (stream.waitingReaders > 0) stream.notifyWaiters();
        return true;
    }

    /** The backoff wait: 250 ms doubling each time up to 4 seconds, waking at once on cancellation. */
    private void backoff() {
        long delay = Math.min(TransferConfig.MAX_BACKOFF_MS, stream.config.retryBaseMs << Math.min(failures - 1, 16));
        long until = System.nanoTime() / 1_000_000 + delay;
        synchronized (sleeper) {
            while (!cancelled) {
                long left = until - System.nanoTime() / 1_000_000;
                if (left <= 0) return;
                try {
                    sleeper.wait(left);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }
    }

    /** Zero-allocation ASCII parser for `Content-Range: bytes start-end/total` and the 416 form `bytes *`/total. */
    static final class ContentRange {
        /** The start; -1 in the 416 form. */
        final long start;
        /** The file's total length; -1 when unknown (*). */
        final long total;

        private ContentRange(long start, long total) {
            this.start = start;
            this.total = total;
        }

        static ContentRange parse(String header) {
            if (header == null) return null;
            int len = header.length();
            int i = 0;
            while (i < len && header.charAt(i) <= ' ') i++;
            while (len > i && header.charAt(len - 1) <= ' ') len--;
            if (len - i < 8 || !header.regionMatches(true, i, "bytes", 0, 5)) return null;
            i += 5;
            if (i >= len || header.charAt(i) > ' ') return null;
            while (i < len && header.charAt(i) <= ' ') i++;
            int slash = header.indexOf('/', i);
            if (slash < 0 || slash >= len - 1) return null;

            long start;
            if (slash - i == 1 && header.charAt(i) == '*') {
                start = -1;
            } else {
                int dash = header.indexOf('-', i);
                if (dash <= i || dash >= slash - 1) return null;
                start = parseUnsigned(header, i, dash);
                long end = parseUnsigned(header, dash + 1, slash);
                if (start < 0 || end < 0) return null;
            }

            long total;
            if (len - (slash + 1) == 1 && header.charAt(slash + 1) == '*') {
                total = -1;
            } else {
                total = parseUnsigned(header, slash + 1, len);
                if (total < 0) return null;
            }
            return new ContentRange(start, total);
        }

        private static long parseUnsigned(String s, int from, int to) {
            if (from >= to || to - from > 18) return -1;
            long val = 0;
            for (int k = from; k < to; k++) {
                char c = s.charAt(k);
                if (c < '0' || c > '9') return -1;
                val = val * 10 + (c - '0');
            }
            return val;
        }
    }
}
