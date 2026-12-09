package com.ntv.player.transfer;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * The fake cloud drive used by the tests: a Range service (HTTP/1.1) throttling <b>per connection</b>, imitating Quark's "short requests at full speed, long connections cut off".
 *
 * <p>The file content is computed from the position ({@link #byteAt}) and takes no memory. The URL is {@code /f/<token>} and data is only served for a token in {@link #validToken},
 * otherwise a 403 (imitating an expired direct link). It can inject a drop after so many bytes per request, a 200 ignoring Range and a first byte delay.
 */
final class FakeDrive implements AutoCloseable {
    final long size;
    /** How many bytes per second each connection sends at most; 0 for no limit. */
    volatile long bytesPerSecond;
    /** The valid tokens (everything else gets a 403). */
    volatile String validToken = "ok";
    /** Optional second valid token accepted simultaneously during proactive-renewal tests. */
    volatile String extraValidToken;
    /** How many bytes of a response are sent before the connection is cut; 0 for never. */
    volatile long dropAfter;
    /** Ignores Range and answers 200 with the whole file. */
    volatile boolean ignoreRange;
    /** How long (ms) to wait before the first byte. */
    volatile long firstByteDelayMs;
    /** How long (ms) to wait before answering a 302 redirect on /r/. */
    volatile long redirectDelayMs;
    /** When > 0, returns 503 on that 1-based /f/ request index (once) to simulate a transient throttle. */
    volatile int throttleRequestIndex;

    /** The requests received, the body bytes sent and the peak number of responses in flight. */
    final AtomicInteger requests = new AtomicInteger();
    final AtomicInteger redirectHits = new AtomicInteger();
    final AtomicInteger forbiddenHits = new AtomicInteger();
    final java.util.concurrent.atomic.AtomicLong bytesSent = new java.util.concurrent.atomic.AtomicLong();
    final AtomicInteger concurrent = new AtomicInteger();
    final AtomicInteger peakConcurrent = new AtomicInteger();

    private final HttpServer server;
    private final ExecutorService pool = Executors.newCachedThreadPool();

    FakeDrive(long size) throws IOException {
        this.size = size;
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 64);
        server.createContext("/f/", this::handle);
        server.createContext("/r/", this::handleRedirect);
        server.setExecutor(pool);
        server.start();
    }

    String url(String token) {
        return "http://127.0.0.1:" + server.getAddress().getPort() + "/f/" + token;
    }

    String redirectUrl(String token) {
        return "http://127.0.0.1:" + server.getAddress().getPort() + "/r/" + token;
    }

    private void handleRedirect(HttpExchange ex) throws IOException {
        redirectHits.incrementAndGet();
        try {
            if (redirectDelayMs > 0) sleep(redirectDelayMs);
            String token = ex.getRequestURI().getPath().substring(3);
            ex.getResponseHeaders().set("Location", url(token));
            ex.sendResponseHeaders(302, -1);
        } finally {
            ex.close();
        }
    }

    static byte byteAt(long position) {
        return (byte) ((position * 31 + (position >>> 11) * 7 + 13) & 0xFF);
    }

    private void handle(HttpExchange exchange) throws IOException {
        int reqNo = requests.incrementAndGet();
        int now = concurrent.incrementAndGet();
        peakConcurrent.accumulateAndGet(now, Math::max);
        HttpExchange ex = exchange;
        try {
            if (throttleRequestIndex > 0 && reqNo == throttleRequestIndex) {
                ex.sendResponseHeaders(503, -1);
                return;
            }
            String token = ex.getRequestURI().getPath().substring(3);
            if (!token.equals(validToken) && !token.equals(extraValidToken)) {
                forbiddenHits.incrementAndGet();
                ex.sendResponseHeaders(403, -1);
                return;
            }
            String range = ex.getRequestHeaders().getFirst("Range");
            long start = 0;
            long end = size - 1;
            boolean partial = false;
            if (range != null && !ignoreRange) {
                String[] r = range.substring("bytes=".length()).split("-", 2);
                start = Long.parseLong(r[0]);
                if (r.length > 1 && !r[1].isEmpty()) end = Math.min(Long.parseLong(r[1]), size - 1);
                if (start >= size) {
                    ex.getResponseHeaders().set("Content-Range", "bytes */" + size);
                    ex.sendResponseHeaders(416, -1);
                    return;
                }
                partial = true;
            }
            long length = end - start + 1;
            ex.getResponseHeaders().set("Content-Type", "video/x-matroska");
            ex.getResponseHeaders().set("Accept-Ranges", "bytes");
            if (partial) ex.getResponseHeaders().set("Content-Range", "bytes " + start + "-" + end + "/" + size);
            if (firstByteDelayMs > 0) sleep(firstByteDelayMs);
            ex.sendResponseHeaders(partial ? 206 : 200, length);
            send(ex.getResponseBody(), start, length);
        } catch (IOException e) {
            // The client cancelled the request
        } finally {
            ex.close();
            concurrent.decrementAndGet();
        }
    }

    /** Sends at the throttled rate, a small piece every 10 ms. */
    private void send(OutputStream out, long start, long length) throws IOException {
        byte[] chunk = new byte[16 * 1024];
        long sent = 0;
        long began = System.nanoTime();
        long limit = dropAfter;
        while (sent < length) {
            if (limit > 0 && sent >= limit) throw new IOException("故意掐断");
            int n = (int) Math.min(chunk.length, length - sent);
            if (limit > 0) n = (int) Math.min(n, limit - sent);
            for (int i = 0; i < n; i++) chunk[i] = byteAt(start + sent + i);
            out.write(chunk, 0, n);
            sent += n;
            bytesSent.addAndGet(n);
            long rate = bytesPerSecond;
            if (rate > 0) {
                long due = began + sent * 1_000_000_000L / rate;
                long wait = (due - System.nanoTime()) / 1_000_000;
                if (wait > 0) sleep(wait);
            }
        }
        out.flush();
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    @Override
    public void close() {
        server.stop(0);
        pool.shutdownNow();
    }
}
