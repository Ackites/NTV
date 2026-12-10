package com.ntv.player;

import static com.ntv.player.TestRunner.check;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.datasource.TransferListener;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * End-to-end loopback HTTP/1.1 integration tests for {@link LocalMediaProxy}:
 * <ul>
 *   <li>P0: exact {@code Content-Range: bytes first-last/total} on uncached open-ended Range requests
 *       (never {@code /*}) and keep-alive safety (never pairing {@code /*} with {@code keep-alive});
 *   <li>P0: mid-body upstream read errors close the socket cleanly without injecting {@code HTTP/1.1 502};
 *   <li>P1: transient upstream 5xx / timeout / connection-reset retries before headers with session-close cancellation;
 *   <li>P2: bounded VOD HLS ahead-prefetch (2 segments ahead, 4 MiB per-segment &amp; 8 MiB per-session caps,
 *       in-flight coalescing, consume / seek-miss / session-close eviction, live / BYTERANGE / offline skip).
 * </ul>
 */
public final class LocalMediaProxyTest {
    public static void main(String[] args) throws Exception {
        TestRunner.run(LocalMediaProxyTest.class, false);
    }

    // ---------------------------------------------------------------- P0: Content-Range & keep-alive

    /** Uncached open-ended {@code Range: bytes=0-} must return exact {@code /total} (never {@code /*}) over keep-alive. */
    public void testOpenRangeOnUncachedStreamEmitsExactContentRangeAndKeepAlive() throws Exception {
        byte[] seg0 = patternBytes(8192, 1);
        byte[] seg1 = patternBytes(12345, 2);
        byte[] seg2 = patternBytes(4096, 3);
        String m3u8Url = "https://cdn.example/vod/index.m3u8";
        String u0 = "https://cdn.example/vod/seg0.ts";
        String u1 = "https://cdn.example/vod/seg1.ts";
        String u2 = "https://cdn.example/vod/seg2.ts";

        MockBackend backend = new MockBackend();
        backend.putText(m3u8Url, "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\nseg2.ts\n");
        // Deliberately omit upstream Content-Range header to reproduce the exact CDN 200 / open-range case.
        backend.putBytes(u0, seg0);
        backend.putBytes(u1, seg1);
        backend.putBytes(u2, seg2);

        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8Url, false), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());

                // Fetch playlist first to populate allow-list.
                HttpResp pl = request(out, in, "GET", pathAndQuery(playUri), null, true);
                check(pl.status == 200, "playlist status: " + pl.status);
                List<String> segProxyUrls = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));
                check(segProxyUrls.size() == 3, "expected 3 segment URLs, got " + segProxyUrls.size());

                // Reuse ONE TCP keep-alive socket for 3 sequential Range: bytes=0- requests (just like FFmpeg hls).
                byte[][] expected = {seg0, seg1, seg2};
                for (int i = 0; i < expected.length; i++) {
                    HttpResp r = request(out, in, "GET", segProxyUrls.get(i), "bytes=0-", true);
                    int len = expected[i].length;
                    check(r.status == 206, "seg" + i + " expected 206, got " + r.status);
                    check(String.valueOf(len).equals(r.header("content-length")), "seg" + i + " Content-Length: " + r.header("content-length"));
                    String expectedRange = "bytes 0-" + (len - 1) + "/" + len;
                    String actualRange = r.header("content-range");
                    check(expectedRange.equals(actualRange), "seg" + i + " Content-Range=" + actualRange + ", want " + expectedRange);
                    check(!actualRange.endsWith("/*"), "Content-Range must never contain /*: " + actualRange);
                    check("keep-alive".equalsIgnoreCase(r.header("connection")), "seg" + i + " expected keep-alive, got " + r.header("connection"));
                    check(Arrays.equals(expected[i], r.body), "seg" + i + " body mismatch");
                }
            }
            check(backend.activeOpens.get() == 0, "leaked upstream opens: " + backend.activeOpens.get());
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }
    }

    /** Closed ranges parse upstream {@code Content-Range} total, never pair {@code /*} with keep-alive, and handle suffix + 416. */
    public void testClosedRangeUsesUpstreamContentRangeOrDisablesKeepAliveOnWildcard() throws Exception {
        byte[] known = patternBytes(100, 7);
        byte[] wildcard = patternBytes(100, 8);
        String m3u8Url = "https://cdn.example/ranges/index.m3u8";
        String uKnown = "https://cdn.example/ranges/known.ts";
        String uWild = "https://cdn.example/ranges/wild.ts";

        MockBackend backend = new MockBackend();
        backend.putText(m3u8Url, "#EXTM3U\n#EXTINF:4,\nknown.ts\n#EXTINF:4,\nwild.ts\n");
        backend.putProvider(uKnown, () -> new MemoryDataSource(known, true, false));
        backend.putProvider(uWild, () -> new MemoryDataSource(wildcard, false, true));

        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8Url, false), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            List<String> segs;
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp pl = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", pathAndQuery(playUri), null, false);
                segs = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));
            }
            String knownPath = segs.get(0);
            String wildPath = segs.get(1);

            // Case A: closed range with upstream Content-Range: bytes 10-29/100 -> exact total & keep-alive.
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                HttpResp r = request(out, in, "GET", knownPath, "bytes=10-29", true);
                check(r.status == 206, "closed known status: " + r.status);
                check("bytes 10-29/100".equals(r.header("content-range")), "Content-Range: " + r.header("content-range"));
                check("keep-alive".equalsIgnoreCase(r.header("connection")), "expected keep-alive");
                check(Arrays.equals(Arrays.copyOfRange(known, 10, 30), r.body), "closed range body mismatch");

                // Case C: suffix range on the SAME keep-alive socket resolves total=100.
                HttpResp suffix = request(out, in, "GET", knownPath, "bytes=-20", true);
                check(suffix.status == 206, "suffix status: " + suffix.status);
                check("bytes 80-99/100".equals(suffix.header("content-range")), "suffix Content-Range: " + suffix.header("content-range"));
                check("keep-alive".equalsIgnoreCase(suffix.header("connection")), "suffix expected keep-alive");
                check(Arrays.equals(Arrays.copyOfRange(known, 80, 100), suffix.body), "suffix body mismatch");
            }

            // Case B: closed range where upstream returns Content-Range: bytes 10-29/* -> MUST send Connection: close.
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                HttpResp r = request(out, in, "GET", wildPath, "bytes=10-29", true);
                check(r.status == 206, "wildcard status: " + r.status);
                check("bytes 10-29/*".equals(r.header("content-range")), "wildcard Content-Range: " + r.header("content-range"));
                check("close".equalsIgnoreCase(r.header("connection")), "/* MUST disable keep-alive, got: " + r.header("connection"));
                check(Arrays.equals(Arrays.copyOfRange(wildcard, 10, 30), r.body), "wildcard body mismatch");
                check(in.read() == -1, "server must close socket after Connection: close");
            }

            // Case D: out-of-bounds range -> 416 Range Not Satisfiable.
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp r = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", knownPath, "bytes=500-", true);
                check(r.status == 416, "expected 416, got " + r.status);
                check("bytes */100".equals(r.header("content-range")), "416 Content-Range: " + r.header("content-range"));
            }
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }
    }

    // ---------------------------------------------------------------- P0: No mid-body 502 corruption

    /** An upstream read exception after response headers were sent must close the socket cleanly and NEVER write {@code 502} mid-body. */
    public void testMidBodyUpstreamFailureNeverInjects502() throws Exception {
        byte[] payload = patternBytes(4096, 11);
        String m3u8Url = "https://cdn.example/drop/index.m3u8";
        String uSeg = "https://cdn.example/drop/seg0.ts";

        MockBackend backend = new MockBackend();
        backend.putText(m3u8Url, "#EXTM3U\n#EXTINF:4,\nseg0.ts\n");
        backend.putProvider(uSeg, () -> new MemoryDataSource(payload, false, false) {
            private int delivered;

            @Override
            public int read(byte[] buffer, int offset, int length) throws IOException {
                if (delivered >= 512) {
                    throw new SocketException("Connection reset");
                }
                int n = super.read(buffer, offset, Math.min(length, 512 - delivered));
                if (n > 0) delivered += n;
                return n;
            }
        });

        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8Url, false), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            String segPath;
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp pl = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", pathAndQuery(playUri), null, false);
                segPath = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8)).get(0);
            }

            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                writeRequest(out, "GET", segPath, "bytes=0-", true);

                // Parse status + headers, then drain EVERYTHING until EOF to confirm zero 502 injection.
                String statusLine = readHeaderLine(in);
                check(statusLine != null && statusLine.startsWith("HTTP/1.1 206"), "expected 206, got " + statusLine);
                Map<String, String> hdrs = readHeaders(in);
                check("bytes 0-4095/4096".equals(hdrs.get("content-range")), "Content-Range: " + hdrs.get("content-range"));

                ByteArrayOutputStream rawBody = new ByteArrayOutputStream();
                byte[] buf = new byte[1024];
                int n;
                while ((n = in.read(buf)) != -1) rawBody.write(buf, 0, n);
                byte[] actual = rawBody.toByteArray();
                String bodyAscii = new String(actual, StandardCharsets.ISO_8859_1);
                check(!bodyAscii.contains("HTTP/1.1 502") && !bodyAscii.contains("Bad Gateway"),
                        "mid-body 502 corruption detected! len=" + actual.length);
                check(actual.length == 512, "expected exactly 512 clean prefix bytes before EOF, got " + actual.length);
                check(Arrays.equals(Arrays.copyOf(payload, 512), actual), "prefix bytes corrupted");
            }
            check(LocalMediaProxy.takeLastError(handle.sessionId) != null, "expected classified upstream error recorded");
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }
    }

    // ---------------------------------------------------------------- P1: Transient retries & session close abort

    /** Upstream 5xx / timeout / connection reset retries up to 2 times before headers; 404 fails fast; session close aborts backoff immediately. */
    public void testRetriesTransientUpstreamErrorsBeforeHeadersSent() throws Exception {
        byte[] okBody = patternBytes(2048, 21);
        String m3u8Url = "https://cdn.example/retry/index.m3u8";
        String uFlaky = "https://cdn.example/retry/flaky.ts";
        String uReset = "https://cdn.example/retry/reset.ts";
        String u404 = "https://cdn.example/retry/missing.ts";
        String uAlways502 = "https://cdn.example/retry/down.ts";

        AtomicInteger flakyAttempts = new AtomicInteger();
        AtomicInteger resetAttempts = new AtomicInteger();
        AtomicInteger missingAttempts = new AtomicInteger();
        AtomicInteger downAttempts = new AtomicInteger();

        MockBackend backend = new MockBackend(new long[] {10L, 20L});
        backend.putText(m3u8Url, "#EXTM3U\n#EXTINF:4,\nflaky.ts\n#EXTINF:4,\nreset.ts\n#EXTINF:4,\nmissing.ts\n#EXTINF:4,\ndown.ts\n");
        backend.putProvider(uFlaky, () -> new FailThenSucceedDataSource(flakyAttempts, okBody, new IOException[] {
            new HttpDataSource.InvalidResponseCodeException(503, Collections.emptyMap()),
            new SocketTimeoutException("read timed out"),
        }));
        backend.putProvider(uReset, () -> new FailThenSucceedDataSource(resetAttempts, okBody, new IOException[] {
            new SocketException("Connection reset"),
        }));
        backend.putProvider(u404, () -> new FailThenSucceedDataSource(missingAttempts, okBody, new IOException[] {
            new HttpDataSource.InvalidResponseCodeException(404, Collections.emptyMap()),
        }));
        backend.putProvider(uAlways502, () -> new FailThenSucceedDataSource(downAttempts, okBody, new IOException[] {
            new HttpDataSource.InvalidResponseCodeException(502, Collections.emptyMap()),
            new HttpDataSource.InvalidResponseCodeException(502, Collections.emptyMap()),
            new HttpDataSource.InvalidResponseCodeException(502, Collections.emptyMap()),
        }));

        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8Url, false), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            List<String> segs;
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp pl = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", pathAndQuery(playUri), null, false);
                segs = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));
            }

            // 1. 503 -> timeout -> 206 success on 3rd attempt (2 retries).
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp r = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", segs.get(0), "bytes=0-", true);
                check(r.status == 206, "flaky status: " + r.status);
                check(flakyAttempts.get() == 3, "flaky attempts=" + flakyAttempts.get() + ", want 3");
                check(Arrays.equals(okBody, r.body), "flaky body mismatch");
                check(LocalMediaProxy.takeLastError(handle.sessionId) == null, "successful retry must not record error");
            }

            // 2. Connection reset -> retried -> 206 success on 2nd attempt.
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp r = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", segs.get(1), "bytes=0-", true);
                check(r.status == 206, "reset status: " + r.status);
                check(resetAttempts.get() == 2, "reset attempts=" + resetAttempts.get() + ", want 2");
                check(Arrays.equals(okBody, r.body), "reset body mismatch");
            }

            // 3. 404 is non-transient -> fails immediately on attempt 1 without retries.
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp r = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", segs.get(2), "bytes=0-", true);
                check(r.status == 502, "404 proxy status: " + r.status);
                check(missingAttempts.get() == 1, "404 must NOT retry, attempts=" + missingAttempts.get());
                check(LocalMediaProxy.takeLastError(handle.sessionId) != null, "404 should record lastError");
            }

            // 4. Persistent 502 exhausts initial + 2 retries (3 total attempts) and returns 502 cleanly.
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp r = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", segs.get(3), "bytes=0-", true);
                check(r.status == 502, "down status: " + r.status);
                check(downAttempts.get() == 3, "down attempts=" + downAttempts.get() + ", want 3");
            }
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }

        // 5. Session close during long retry backoff wakes immediately without waiting for the backoff timer.
        CountDownLatch enteredBackoff = new CountDownLatch(1);
        MockBackend slowBackoff = new MockBackend(new long[] {5_000L, 5_000L});
        String slowM3u8 = "https://cdn.example/abort/index.m3u8";
        String slowSeg = "https://cdn.example/abort/seg0.ts";
        slowBackoff.putText(slowM3u8, "#EXTM3U\n#EXTINF:4,\nseg0.ts\n");
        slowBackoff.putProvider(slowSeg, () -> new MemoryDataSource(okBody, false, false) {
            @Override
            public long open(DataSpec spec) throws IOException {
                enteredBackoff.countDown();
                throw new HttpDataSource.InvalidResponseCodeException(503, Collections.emptyMap());
            }
        });
        LocalMediaProxy.Handle abortHandle = LocalMediaProxy.openForTest(media(slowM3u8, false), slowBackoff);
        try {
            Uri playUri = Uri.parse(abortHandle.playbackUrl);
            String segPath;
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp pl = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", pathAndQuery(playUri), null, false);
                segPath = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8)).get(0);
            }
            AtomicBoolean finished = new AtomicBoolean(false);
            long startedNs = System.nanoTime();
            Thread client = new Thread(() -> {
                try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                    sock.setSoTimeout(5_000);
                    writeRequest(sock.getOutputStream(), "GET", segPath, "bytes=0-", false);
                    sock.getInputStream().read();
                } catch (IOException ignored) {
                    // Expected on session close
                } finally {
                    finished.set(true);
                }
            });
            client.start();
            check(enteredBackoff.await(2, TimeUnit.SECONDS), "request never entered retry backoff");
            LocalMediaProxy.close(abortHandle.sessionId);
            client.join(1_500);
            long elapsedMs = (System.nanoTime() - startedNs) / 1_000_000L;
            check(finished.get() && elapsedMs < 1_500L, "session close did not abort retry backoff promptly: " + elapsedMs + "ms");
        } finally {
            LocalMediaProxy.close(abortHandle.sessionId);
        }
    }

    // ---------------------------------------------------------------- P2: Bounded VOD HLS ahead-prefetch

    /** VOD HLS playlists prefetch 2 segments ahead, evict immediately on consume / seek-miss / session close, and coalesce in-flight hits. */
    public void testVodHlsAheadPrefetchConsumeSeekAndSessionCleanup() throws Exception {
        int segSize = 16 * 1024;
        byte[][] segData = new byte[6][];
        String[] segUrls = new String[6];
        StringBuilder plText = new StringBuilder("#EXTM3U\n#EXT-X-TARGETDURATION:4\n");
        MockBackend backend = new MockBackend();
        for (int i = 0; i < 6; i++) {
            segData[i] = patternBytes(segSize, 30 + i);
            segUrls[i] = "https://cdn.example/vod6/seg" + i + ".ts";
            backend.putBytes(segUrls[i], segData[i]);
            plText.append("#EXTINF:4,\nseg").append(i).append(".ts\n");
        }
        plText.append("#EXT-X-ENDLIST\n");
        String m3u8Url = "https://cdn.example/vod6/index.m3u8";
        backend.putText(m3u8Url, plText.toString());

        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8Url, false), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());

                HttpResp pl = request(out, in, "GET", pathAndQuery(playUri), null, true);
                check(pl.status == 200, "VOD playlist status: " + pl.status);
                List<String> paths = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));
                check(paths.size() == 6, "expected 6 segments");

                // Fetch seg0 -> triggers background prefetch of seg1 and seg2 ONLY (2 ahead).
                HttpResp r0 = request(out, in, "GET", paths.get(0), "bytes=0-", true);
                check(r0.status == 206 && Arrays.equals(segData[0], r0.body), "seg0 mismatch");
                waitUntil(() -> LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId) == 2L * segSize, 2_000);
                check(backend.opensOf(segUrls[0]) == 1, "seg0 opens: " + backend.opensOf(segUrls[0]));
                check(backend.opensOf(segUrls[1]) == 1, "seg1 should be prefetched once: " + backend.opensOf(segUrls[1]));
                check(backend.opensOf(segUrls[2]) == 1, "seg2 should be prefetched once: " + backend.opensOf(segUrls[2]));
                check(backend.opensOf(segUrls[3]) == 0, "seg3 must NOT be prefetched yet: " + backend.opensOf(segUrls[3]));
                check(LocalMediaProxy.prefetchSlotCountForTest(handle.sessionId) == 2, "expected 2 slots");

                // Fetch seg1 -> served from prefetch cache (0 extra upstream opens), evicted on consume, triggers seg3!
                HttpResp r1 = request(out, in, "GET", paths.get(1), "bytes=0-", true);
                check(r1.status == 206, "seg1 status: " + r1.status);
                check(("bytes 0-" + (segSize - 1) + "/" + segSize).equals(r1.header("content-range")),
                        "seg1 prefetched Content-Range: " + r1.header("content-range"));
                check("keep-alive".equalsIgnoreCase(r1.header("connection")), "seg1 prefetched keep-alive");
                check(Arrays.equals(segData[1], r1.body), "seg1 body mismatch");
                check(backend.opensOf(segUrls[1]) == 1, "seg1 must hit prefetch without re-opening upstream");
                waitUntil(() -> backend.opensOf(segUrls[3]) == 1
                        && LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId) == 2L * segSize, 2_000);

                // Seek-miss directly to seg5 (last segment) -> seg2 and seg3 must be immediately evicted!
                HttpResp r5 = request(out, in, "GET", paths.get(5), "bytes=0-", true);
                check(r5.status == 206 && Arrays.equals(segData[5], r5.body), "seg5 mismatch");
                check(LocalMediaProxy.prefetchSlotCountForTest(handle.sessionId) == 0,
                        "seek to last segment must evict all prior prefetch slots, got "
                                + LocalMediaProxy.prefetchSlotCountForTest(handle.sessionId));
                check(LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId) == 0,
                        "seek to last segment must leave 0 cached bytes");

                // Re-populate prefetch via seg0, then close session and verify complete cleanup.
                HttpResp r0Again = request(out, in, "GET", paths.get(0), "bytes=0-", true);
                check(r0Again.status == 206, "seg0 revisit status");
                waitUntil(() -> LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId) == 2L * segSize, 2_000);
            }
            LocalMediaProxy.close(handle.sessionId);
            check(LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId) == 0, "close must clear cached bytes");
            check(LocalMediaProxy.prefetchSlotCountForTest(handle.sessionId) == 0, "close must clear slots");
            waitUntil(() -> backend.activeOpens.get() == 0, 2_000);
            check(backend.activeOpens.get() == 0, "leaked upstream opens after close: " + backend.activeOpens.get());
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }
    }

    /** Coalesces onto an in-flight prefetch when the player catches up to segment N+1 mid-download (zero duplicate fetch). */
    public void testInFlightPrefetchCoalescesWithoutDuplicateUpstreamOpen() throws Exception {
        byte[] s0 = patternBytes(4096, 40);
        byte[] s1 = patternBytes(8192, 41);
        byte[] s2 = patternBytes(4096, 42);
        String m3u8 = "https://cdn.example/coal/index.m3u8";
        String u0 = "https://cdn.example/coal/s0.ts";
        String u1 = "https://cdn.example/coal/s1.ts";
        String u2 = "https://cdn.example/coal/s2.ts";

        CountDownLatch s1Started = new CountDownLatch(1);
        CountDownLatch releaseS1 = new CountDownLatch(1);
        MockBackend backend = new MockBackend();
        backend.putText(m3u8, "#EXTM3U\n#EXTINF:4,\ns0.ts\n#EXTINF:4,\ns1.ts\n#EXTINF:4,\ns2.ts\n#EXT-X-ENDLIST\n");
        backend.putBytes(u0, s0);
        backend.putBytes(u2, s2);
        backend.putProvider(u1, () -> new MemoryDataSource(s1, false, false) {
            @Override
            public long open(DataSpec spec) throws IOException {
                long len = super.open(spec);
                s1Started.countDown();
                try {
                    if (!releaseS1.await(3, TimeUnit.SECONDS)) throw new SocketTimeoutException("test gate timeout");
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new IOException("interrupted", e);
                }
                return len;
            }
        });

        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8, false), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                HttpResp pl = request(out, in, "GET", pathAndQuery(playUri), null, true);
                List<String> paths = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));

                HttpResp r0 = request(out, in, "GET", paths.get(0), "bytes=0-", true);
                check(r0.status == 206, "s0 status");
                check(s1Started.await(2, TimeUnit.SECONDS), "s1 prefetch should start in background");

                // Release s1 slightly after client sends its GET for s1 so client coalesces onto the in-flight slot.
                Thread releaser = new Thread(() -> {
                    try {
                        Thread.sleep(60);
                    } catch (InterruptedException ignored) {
                        // Proceed
                    }
                    releaseS1.countDown();
                });
                releaser.start();

                HttpResp r1 = request(out, in, "GET", paths.get(1), "bytes=0-", true);
                releaser.join(2_000);
                check(r1.status == 206 && Arrays.equals(s1, r1.body), "coalesced s1 mismatch");
                check(backend.opensOf(u1) == 1, "coalesced s1 must open upstream once, got " + backend.opensOf(u1));
            }
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }
    }

    /** Prefetch MUST stay disabled for live playlists, BYTERANGE playlists, offline SimpleCache segments, and segments > 4 MiB (with 8 MiB session cap). */
    public void testPrefetchSkipsLiveByterangeOfflineAndOversizedSegments() throws Exception {
        byte[] small = patternBytes(4096, 50);

        // 1. Live playlist (no #EXT-X-ENDLIST): zero prefetch.
        assertNoPrefetch("https://cdn.example/live/index.m3u8", false,
                "#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n",
                "https://cdn.example/live/a.ts", "https://cdn.example/live/b.ts", small, false);

        // 2. Media marked live=true even if playlist happens to contain ENDLIST: zero prefetch.
        assertNoPrefetch("https://cdn.example/liveflag/index.m3u8", true,
                "#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST\n",
                "https://cdn.example/liveflag/a.ts", "https://cdn.example/liveflag/b.ts", small, false);

        // 3. #EXT-X-BYTERANGE VOD playlist: zero prefetch.
        assertNoPrefetch("https://cdn.example/br/index.m3u8", false,
                "#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:1024@0\na.ts\n#EXTINF:4,\n#EXT-X-BYTERANGE:1024@1024\nb.ts\n#EXT-X-ENDLIST\n",
                "https://cdn.example/br/a.ts", "https://cdn.example/br/b.ts", small, false);

        // 4. Offline SimpleCache VOD playlist (cachedContentLength >= 0): zero RAM prefetch interference.
        assertNoPrefetch("https://cdn.example/off/index.m3u8", false,
                "#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST\n",
                "https://cdn.example/off/a.ts", "https://cdn.example/off/b.ts", small, true);

        // 5. Oversized segment (> 4 MiB) skipped; <= 4 MiB neighbor cached; total never exceeds 8 MiB.
        byte[] seg0 = patternBytes(1024, 60);
        byte[] segTooBig = new byte[LocalMediaProxy.MAX_PREFETCH_SEGMENT_BYTES + 1];
        byte[] segOk = new byte[3 * 1024 * 1024]; // 3 MiB (<= 4 MiB)
        segOk[0] = 0x47;
        segOk[segOk.length - 1] = 0x5A;

        String m3u8 = "https://cdn.example/caps/index.m3u8";
        String u0 = "https://cdn.example/caps/s0.ts";
        String uBig = "https://cdn.example/caps/big.ts";
        String uOk = "https://cdn.example/caps/ok.ts";
        MockBackend backend = new MockBackend();
        backend.putText(m3u8, "#EXTM3U\n#EXTINF:4,\ns0.ts\n#EXTINF:4,\nbig.ts\n#EXTINF:4,\nok.ts\n#EXT-X-ENDLIST\n");
        backend.putBytes(u0, seg0);
        backend.putBytes(uBig, segTooBig);
        backend.putBytes(uOk, segOk);

        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8, false), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                HttpResp pl = request(out, in, "GET", pathAndQuery(playUri), null, true);
                List<String> paths = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));

                HttpResp r0 = request(out, in, "GET", paths.get(0), "bytes=0-", true);
                check(r0.status == 206, "s0 status");

                // Wait until ok.ts finishes prefetching and big.ts has been rejected.
                waitUntil(() -> LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId) == segOk.length
                        && LocalMediaProxy.prefetchSlotCountForTest(handle.sessionId) == 1, 2_000);
                long cached = LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId);
                check(cached == segOk.length, "expected only 3 MiB ok.ts cached, got " + cached);
                check(cached <= LocalMediaProxy.MAX_PREFETCH_SESSION_BYTES, "exceeded 8 MiB cap: " + cached);
                check(LocalMediaProxy.prefetchSlotCountForTest(handle.sessionId) == 1,
                        "oversized >4 MiB segment must be evicted from slots");
            }
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }

        // 6. Empty 0-byte chunked response (LENGTH_UNSET + immediate EOF) must never be cached as a prefetched segment.
        String emptyM3u8 = "https://cdn.example/empty/index.m3u8";
        String uE0 = "https://cdn.example/empty/e0.ts";
        String uE1 = "https://cdn.example/empty/e1.ts";
        MockBackend emptyBackend = new MockBackend();
        emptyBackend.putText(emptyM3u8, "#EXTM3U\n#EXTINF:4,\ne0.ts\n#EXTINF:4,\ne1.ts\n#EXT-X-ENDLIST\n");
        emptyBackend.putBytes(uE0, small);
        emptyBackend.putProvider(uE1, () -> new MemoryDataSource(new byte[0], false, false) {
            @Override
            public long open(DataSpec spec) {
                return C.LENGTH_UNSET;
            }
        });
        LocalMediaProxy.Handle emptyHandle = LocalMediaProxy.openForTest(media(emptyM3u8, false), emptyBackend);
        try {
            Uri playUri = Uri.parse(emptyHandle.playbackUrl);
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                HttpResp pl = request(out, in, "GET", pathAndQuery(playUri), null, true);
                List<String> paths = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));
                HttpResp r0 = request(out, in, "GET", paths.get(0), "bytes=0-", true);
                check(r0.status == 206, "e0 status");
                waitUntil(() -> emptyBackend.opensOf(uE1) == 1
                        && LocalMediaProxy.prefetchSlotCountForTest(emptyHandle.sessionId) == 0, 2_000);
                check(emptyBackend.opensOf(uE1) == 1, "e1 should have been attempted once");
                check(LocalMediaProxy.prefetchSlotCountForTest(emptyHandle.sessionId) == 0,
                        "0-byte chunked segment must not remain cached in prefetch slots");
                check(LocalMediaProxy.prefetchCachedBytesForTest(emptyHandle.sessionId) == 0,
                        "0-byte chunked segment must leave 0 cached bytes");
            }
        } finally {
            LocalMediaProxy.close(emptyHandle.sessionId);
        }

        // 7. Cancelling an in-flight prefetch on seek/close must close the DataSource ONLY on its owner worker thread.
        String cancelM3u8 = "https://cdn.example/cancel/index.m3u8";
        String uC0 = "https://cdn.example/cancel/c0.ts";
        String uC1 = "https://cdn.example/cancel/c1.ts";
        CountDownLatch c1Blocked = new CountDownLatch(1);
        CountDownLatch c1Closed = new CountDownLatch(1);
        AtomicBoolean crossThreadClose = new AtomicBoolean(false);
        MockBackend cancelBackend = new MockBackend();
        cancelBackend.putText(cancelM3u8, "#EXTM3U\n#EXTINF:4,\nc0.ts\n#EXTINF:4,\nc1.ts\n#EXT-X-ENDLIST\n");
        cancelBackend.putBytes(uC0, small);
        cancelBackend.putProvider(uC1, () -> new MemoryDataSource(small, false, false) {
            private volatile Thread owner;

            @Override
            public long open(DataSpec spec) throws IOException {
                owner = Thread.currentThread();
                c1Blocked.countDown();
                try {
                    Thread.sleep(5_000);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new IOException("interrupted", e);
                }
                return super.open(spec);
            }

            @Override
            public void close() {
                if (owner != null && Thread.currentThread() != owner) {
                    crossThreadClose.set(true);
                }
                c1Closed.countDown();
            }
        });
        LocalMediaProxy.Handle cancelHandle = LocalMediaProxy.openForTest(media(cancelM3u8, false), cancelBackend);
        try {
            Uri playUri = Uri.parse(cancelHandle.playbackUrl);
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                HttpResp pl = request(out, in, "GET", pathAndQuery(playUri), null, true);
                List<String> paths = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));
                HttpResp r0 = request(out, in, "GET", paths.get(0), "bytes=0-", true);
                check(r0.status == 206, "c0 status");
                check(c1Blocked.await(2, TimeUnit.SECONDS), "c1 prefetch should start");
            }
            LocalMediaProxy.close(cancelHandle.sessionId);
            check(c1Closed.await(2, TimeUnit.SECONDS), "c1 worker must close DataSource promptly after interrupt");
            check(!crossThreadClose.get(), "DataSource.close() must never be called from another thread");
        } finally {
            LocalMediaProxy.close(cancelHandle.sessionId);
        }
    }

    private static void assertNoPrefetch(
            String m3u8Url, boolean liveFlag, String playlist, String uA, String uB, byte[] body, boolean offlineCached)
            throws Exception {
        MockBackend backend = new MockBackend();
        backend.putText(m3u8Url, playlist);
        backend.putBytes(uA, body);
        backend.putBytes(uB, body);
        if (offlineCached) {
            backend.setCachedLength(uA, body.length);
            backend.setCachedLength(uB, body.length);
        }
        LocalMediaProxy.Handle handle = LocalMediaProxy.openForTest(media(m3u8Url, liveFlag), backend);
        try {
            Uri playUri = Uri.parse(handle.playbackUrl);
            try (Socket sock = new Socket("127.0.0.1", playUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
                HttpResp pl = request(out, in, "GET", pathAndQuery(playUri), null, true);
                List<String> paths = extractProxyPaths(new String(pl.body, StandardCharsets.UTF_8));
                HttpResp rA = request(out, in, "GET", paths.get(0), "bytes=0-", true);
                check(rA.status == 206 && Arrays.equals(body, rA.body), "segment A failed for " + m3u8Url);
                Thread.sleep(80);
                check(backend.opensOf(uB) == 0, "must NOT prefetch " + uB + ", opens=" + backend.opensOf(uB));
                check(LocalMediaProxy.prefetchSlotCountForTest(handle.sessionId) == 0, "slots must be 0 for " + m3u8Url);
                check(LocalMediaProxy.prefetchCachedBytesForTest(handle.sessionId) == 0, "cachedBytes must be 0 for " + m3u8Url);
            }
        } finally {
            LocalMediaProxy.close(handle.sessionId);
        }
    }

    // ---------------------------------------------------------------- Mock Backend & DataSources

    private interface DataSourceProvider {
        DataSource create();
    }

    private static final class MockBackend implements LocalMediaProxy.Backend {
        private final long[] backoffMs;
        private final Map<String, DataSourceProvider> providers = new ConcurrentHashMap<>();
        private final Map<String, Long> cachedLengths = new ConcurrentHashMap<>();
        private final Map<String, AtomicInteger> openCounts = new ConcurrentHashMap<>();
        final AtomicInteger activeOpens = new AtomicInteger();

        MockBackend() {
            this(new long[] {10L, 20L});
        }

        MockBackend(long[] backoffMs) {
            this.backoffMs = backoffMs;
        }

        void putText(String url, String text) {
            putBytes(url, text.getBytes(StandardCharsets.UTF_8));
        }

        void putBytes(String url, byte[] data) {
            providers.put(url, () -> new MemoryDataSource(data, false, false));
        }

        void putProvider(String url, DataSourceProvider provider) {
            providers.put(url, provider);
        }

        void setCachedLength(String url, long len) {
            cachedLengths.put(url, len);
        }

        int opensOf(String url) {
            AtomicInteger c = openCounts.get(url);
            return c == null ? 0 : c.get();
        }

        @Override
        public DataSource openDataSource(LocalMediaProxy.Session session, String url) {
            DataSourceProvider p = providers.get(url);
            if (p == null) {
                return new MemoryDataSource(new byte[0], false, false) {
                    @Override
                    public long open(DataSpec spec) throws IOException {
                        throw new HttpDataSource.InvalidResponseCodeException(404, Collections.emptyMap());
                    }
                };
            }
            DataSource inner = p.create();
            return new DataSource() {
                private boolean opened;

                @Override
                public void addTransferListener(TransferListener listener) {
                    inner.addTransferListener(listener);
                }

                @Override
                public long open(DataSpec spec) throws IOException {
                    openCounts.computeIfAbsent(url, k -> new AtomicInteger()).incrementAndGet();
                    long res = inner.open(spec);
                    opened = true;
                    activeOpens.incrementAndGet();
                    return res;
                }

                @Override
                public int read(byte[] buffer, int offset, int length) throws IOException {
                    return inner.read(buffer, offset, length);
                }

                @Override
                public Uri getUri() {
                    return inner.getUri();
                }

                @Override
                public Map<String, List<String>> getResponseHeaders() {
                    return inner.getResponseHeaders();
                }

                @Override
                public void close() throws IOException {
                    if (opened) {
                        opened = false;
                        activeOpens.decrementAndGet();
                    }
                    inner.close();
                }
            };
        }

        @Override
        public long cachedContentLength(LocalMediaProxy.Session session, String url) {
            Long v = cachedLengths.get(url);
            return v == null ? C.LENGTH_UNSET : v;
        }

        @Override
        public byte[] rewritePlaylist(String effectiveUrl, byte[] original, String base, boolean relay) {
            // Simple pure-Java HLS rewriter mirroring CastProxy.rewritePlaylist's packed binary format:
            // [u32 BE playlist_len][playlist UTF-8][route + ' ' + target]\0...
            String baseDir = effectiveUrl.substring(0, effectiveUrl.lastIndexOf('/') + 1);
            String text = new String(original, StandardCharsets.UTF_8);
            StringBuilder rewritten = new StringBuilder();
            ByteArrayOutputStream allowList = new ByteArrayOutputStream();
            for (String raw : text.split("\r?\n")) {
                String line = raw.trim();
                if (line.isEmpty()) continue;
                if (line.startsWith("#")) {
                    rewritten.append(line).append('\n');
                } else {
                    String abs = line.startsWith("http://") || line.startsWith("https://") ? line : baseDir + line;
                    rewritten.append(base).append("/s.ts?u=").append(Uri.encode(abs)).append('\n');
                    byte[] entry = ("s " + abs).getBytes(StandardCharsets.UTF_8);
                    allowList.write(entry, 0, entry.length);
                    allowList.write(0);
                }
            }
            byte[] body = rewritten.toString().getBytes(StandardCharsets.UTF_8);
            byte[] allowed = allowList.toByteArray();
            byte[] packed = new byte[4 + body.length + allowed.length];
            packed[0] = (byte) ((body.length >>> 24) & 0xFF);
            packed[1] = (byte) ((body.length >>> 16) & 0xFF);
            packed[2] = (byte) ((body.length >>> 8) & 0xFF);
            packed[3] = (byte) (body.length & 0xFF);
            System.arraycopy(body, 0, packed, 4, body.length);
            System.arraycopy(allowed, 0, packed, 4 + body.length, allowed.length);
            return packed;
        }

        @Override
        public String classifyError(Throwable error) {
            return "{\"message\":\"" + error.getClass().getSimpleName() + "\"}";
        }

        @Override
        public long[] retryBackoffMs() {
            return backoffMs;
        }
    }

    private static class MemoryDataSource implements DataSource {
        private final byte[] data;
        private final boolean emitContentRange;
        private final boolean emitWildcardContentRange;
        private int pos;
        private int remaining;
        private Uri uri;
        private Map<String, List<String>> headers = Collections.emptyMap();

        MemoryDataSource(byte[] data, boolean emitContentRange, boolean emitWildcardContentRange) {
            this.data = data;
            this.emitContentRange = emitContentRange;
            this.emitWildcardContentRange = emitWildcardContentRange;
        }

        @Override
        public void addTransferListener(TransferListener listener) {}

        @Override
        public long open(DataSpec spec) throws IOException {
            uri = spec.uri;
            if (spec.position < 0 || spec.position >= data.length && data.length > 0) {
                Map<String, List<String>> errHdr = Collections.singletonMap(
                        "Content-Range", Collections.singletonList("bytes */" + data.length));
                throw new HttpDataSource.InvalidResponseCodeException(416, errHdr);
            }
            pos = (int) spec.position;
            int avail = data.length - pos;
            remaining = spec.length == C.LENGTH_UNSET ? avail : (int) Math.min(spec.length, avail);
            if (emitContentRange) {
                headers = Collections.singletonMap(
                        "Content-Range",
                        Collections.singletonList("bytes " + pos + "-" + (pos + remaining - 1) + "/" + data.length));
            } else if (emitWildcardContentRange) {
                headers = Collections.singletonMap(
                        "Content-Range",
                        Collections.singletonList("bytes " + pos + "-" + (pos + remaining - 1) + "/*"));
            } else {
                headers = Collections.emptyMap();
            }
            return remaining;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            if (length == 0) return 0;
            if (remaining <= 0) return C.RESULT_END_OF_INPUT;
            int n = Math.min(length, remaining);
            System.arraycopy(data, pos, buffer, offset, n);
            pos += n;
            remaining -= n;
            return n;
        }

        @Override
        public Uri getUri() {
            return uri;
        }

        @Override
        public Map<String, List<String>> getResponseHeaders() {
            return headers;
        }

        @Override
        public void close() {}
    }

    private static final class FailThenSucceedDataSource extends MemoryDataSource {
        private final AtomicInteger counter;
        private final IOException[] failures;

        FailThenSucceedDataSource(AtomicInteger counter, byte[] body, IOException[] failures) {
            super(body, false, false);
            this.counter = counter;
            this.failures = failures;
        }

        @Override
        public long open(DataSpec spec) throws IOException {
            int idx = counter.getAndIncrement();
            if (idx < failures.length) throw failures[idx];
            return super.open(spec);
        }
    }

    // ---------------------------------------------------------------- Raw HTTP/1.1 test client helpers

    private static final class HttpResp {
        final int status;
        final Map<String, String> headers;
        final byte[] body;

        HttpResp(int status, Map<String, String> headers, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }

        String header(String name) {
            return headers.get(name.toLowerCase(Locale.ROOT));
        }
    }

    private static void writeRequest(OutputStream out, String method, String path, String range, boolean keepAlive)
            throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append(method).append(' ').append(path).append(" HTTP/1.1\r\n");
        sb.append("Host: 127.0.0.1\r\n");
        if (range != null) sb.append("Range: ").append(range).append("\r\n");
        sb.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    private static HttpResp request(OutputStream out, InputStream in, String method, String path, String range, boolean keepAlive)
            throws IOException {
        writeRequest(out, method, path, range, keepAlive);
        String statusLine = readHeaderLine(in);
        check(statusLine != null, "unexpected EOF reading status line for " + path);
        String[] parts = statusLine.split(" ");
        int code = Integer.parseInt(parts[1]);
        Map<String, String> headers = readHeaders(in);
        byte[] body;
        if ("HEAD".equals(method)) {
            body = new byte[0];
        } else {
            String cl = headers.get("content-length");
            if (cl != null) {
                int expected = Integer.parseInt(cl);
                body = new byte[expected];
                int got = 0;
                while (got < expected) {
                    int n = in.read(body, got, expected - got);
                    check(n != -1, "EOF after " + got + "/" + expected + " bytes");
                    got += n;
                }
            } else {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) != -1) baos.write(buf, 0, n);
                body = baos.toByteArray();
            }
        }
        return new HttpResp(code, headers, body);
    }

    private static String readHeaderLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder(128);
        int b;
        boolean any = false;
        while ((b = in.read()) != -1) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') sb.append((char) b);
        }
        return any ? sb.toString() : null;
    }

    private static Map<String, String> readHeaders(InputStream in) throws IOException {
        Map<String, String> map = new LinkedHashMap<>();
        for (String line; (line = readHeaderLine(in)) != null && !line.isEmpty(); ) {
            int colon = line.indexOf(':');
            if (colon > 0) {
                map.put(line.substring(0, colon).trim().toLowerCase(Locale.ROOT), line.substring(colon + 1).trim());
            }
        }
        return map;
    }

    private static Media media(String url, boolean live) {
        return new Media(url, Collections.emptyMap(), url, 1, false, 0,
                Collections.emptyList(), "hls", live, Collections.emptyMap());
    }

    private static String pathAndQuery(Uri uri) {
        String p = uri.getEncodedPath();
        String q = uri.getEncodedQuery();
        return q != null && !q.isEmpty() ? p + "?" + q : p;
    }

    private static List<String> extractProxyPaths(String playlist) {
        List<String> out = new java.util.ArrayList<>();
        for (String raw : playlist.split("\r?\n")) {
            String line = raw.trim();
            if (!line.isEmpty() && !line.startsWith("#")) {
                out.add(pathAndQuery(Uri.parse(line)));
            }
        }
        return out;
    }

    private static byte[] patternBytes(int len, int seed) {
        byte[] out = new byte[len];
        for (int i = 0; i < len; i++) {
            out[i] = (byte) ((i * 31 + seed * 17) & 0xFF);
        }
        return out;
    }

    private interface Condition {
        boolean ok();
    }

    private static void waitUntil(Condition cond, long timeoutMs) throws InterruptedException {
        long deadline = System.nanoTime() + timeoutMs * 1_000_000L;
        while (!cond.ok() && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
    }
}
