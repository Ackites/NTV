package com.ntv.player.transfer;

import java.io.IOException;
import java.io.InputStream;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import okhttp3.Call;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * One range request: a worker thread pulls the stretch [{@link #position}, {@link #end}) over one connection, writing into the stream's blocks as it receives
 * (so a reader need not wait for the whole stretch). Drops, timeouts and 5xx / 429 are retried from where they stopped with exponential backoff; what comes in is handed to the stream, which decides:
 * expiry, unsupported ranges, a changed file, retries exhausted and so on.
 *
 * <p>{@link #position}, {@link #end} and {@link #cancelled} are protected by the stream's lock; cancelling also interrupts the network call and the backoff wait directly.
 */
final class Fetch implements Runnable {
    /** How many bytes are read from the network before being handed to the stream (so the lock only covers one memory copy). */
    private static final int READ_BUFFER = 64 * 1024;

    final Stream stream;
    /** The next byte to receive (an absolute position). */
    long position;
    /** Receiving up to here (exclusive). It may shrink once the file length is known. */
    long end;
    /** Cancelled: nothing more is written and it ends as soon as it can. */
    volatile boolean cancelled;

    private volatile Call call;
    private final Object sleeper = new Object();
    /** The number of failures in a row, reset as soon as data arrives. */
    private int failures;

    Fetch(Stream stream, long position, long end) {
        this.stream = stream;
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
                Request request = stream.requestFor(this);
                if (request == null) return;
                IOException error;
                try {
                    Call c = stream.hub.client.newCall(request);
                    call = c;
                    if (cancelled) {
                        c.cancel();
                        return;
                    }
                    try (Response response = c.execute()) {
                        if (handle(response)) return;
                        error = new IOException("the connection ended early");
                    }
                } catch (IOException e) {
                    if (cancelled) return;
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
            stream.fetchEnded(this);
        }
    }

    /**
     * Handles one response: true means this request is over (received, cancelled, or a terminal case handed to the stream)
     * while false means it broke off after part of the data and is retried from there; an IOException is a retryable failure.
     */
    private boolean handle(Response response) throws IOException {
        int code = response.code();
        if (code == 206) {
            ContentRange range = ContentRange.parse(response.header("Content-Range"));
            if (range == null || range.total < 0) {
                stream.onUnsupported(this);
                return true;
            }
            long expected = expectedStart();
            if (range.start != expected) throw new IOException("the server's range starts at " + range.start + ", " + expected + " was asked for");
            if (!stream.onHeaders(this, range.total, response.headers().toMultimap())) return true;
            ResponseBody body = response.body();
            if (body == null) throw new IOException("the response has no body");
            return receive(body.byteStream());
        }
        if (code == 416) {
            ContentRange range = ContentRange.parse(response.header("Content-Range"));
            stream.onUnsatisfiable(this, range == null ? -1 : range.total);
            return true;
        }
        if (code == 200) {
            stream.onUnsupported(this);
            return true;
        }
        if (TransferException.isExpiry(code)) {
            stream.onExpired(this, code);
            return true;
        }
        if (TransferException.isThrottle(code)) {
            stream.onThrottled(this);
            throw TransferException.status(code);
        }
        stream.onFailure(this, TransferException.status(code));
        return true;
    }

    /** Hands the data to the stream as it arrives, returning whether it is complete (or cancelled). */
    private boolean receive(InputStream in) throws IOException {
        byte[] buffer = new byte[READ_BUFFER];
        while (true) {
            int n = in.read(buffer);
            if (n < 0) return stream.fetchDone(this);
            if (n == 0) continue;
            failures = 0;
            if (!stream.deliver(this, buffer, n)) return true;
        }
    }

    private long expectedStart() {
        stream.lock.lock();
        try {
            return position;
        } finally {
            stream.lock.unlock();
        }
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

    /** `Content-Range: bytes start-end/total` (the total possibly *), plus the 416 form `bytes *`/total. */
    static final class ContentRange {
        private static final Pattern RANGE = Pattern.compile("bytes\\s+(?:(\\d+)-(\\d+)|\\*)/(\\d+|\\*)", Pattern.CASE_INSENSITIVE);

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
            Matcher m = RANGE.matcher(header.trim());
            if (!m.matches()) return null;
            try {
                long start = m.group(1) == null ? -1 : Long.parseLong(m.group(1));
                long total = "*".equals(m.group(3)) ? -1 : Long.parseLong(m.group(3));
                return new ContentRange(start, total);
            } catch (NumberFormatException e) {
                return null;
            }
        }
    }
}
