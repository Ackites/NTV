package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.util.Log;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSourceException;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.datasource.cache.ContentMetadata;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.SSLException;

/**
 * Loopback-only ({@code 127.0.0.1:0}) HTTP/1.1 bridge for local {@code libmpv} playback of HLS ({@code .m3u8})
 * and DASH ({@code .mpd}) streams.
 *
 * <ul>
 *   <li><b>HLS</b> ({@code /{sid}/m.m3u8?u=...} and {@code /{sid}/s.<ext>?u=...}): fetches via {@link Http#cachedReadOnly}
 *       (hitting offline {@code SimpleCache} downloads first, stripping credentials across origins), preserves post-redirect
 *       URIs ({@code exo_redir}/30x), and delegates rewriting + ad stripping ({@code ads::strip} + RFC 3986 resolution) to
 *       Rust via {@link CastProxy#rewritePlaylist}.
 *   <li><b>DASH</b> ({@code /{sid}/d/{scheme}/{authority}/{path}?{query}}): serves manifests and segments via
 *       {@link Http#cachedReadOnly} so FFmpeg resolves relative {@code <SegmentTemplate>} URLs naturally against the
 *       loopback path while hitting offline {@code DashDownloader} caches and episode headers.
 * </ul>
 */
final class LocalMediaProxy {
    private static final String TAG = "ntv.localproxy";
    private static final int RELAY_BUFFER = 128 * 1024;
    private static final int MAX_MANIFEST = 8 * 1024 * 1024;
    private static final int MAX_ALLOWED = 50_000;
    private static final int MAX_CACHED_PLAYLISTS = 16;
    /** Up to 2 transient-error retries (250ms, then 750ms backoff) before response headers are sent. */
    private static final long[] DEFAULT_RETRY_BACKOFF_MS = {250L, 750L};
    /** Number of upcoming VOD HLS segments prefetched ahead of the active playback cursor. */
    static final int PREFETCH_AHEAD = 2;
    /** Hard per-segment byte cap (4 MiB) for in-memory VOD HLS ahead-prefetch. */
    static final int MAX_PREFETCH_SEGMENT_BYTES = 4 * 1024 * 1024;
    /** Hard per-session total memory cap (8 MiB) across all buffered VOD HLS segments. */
    static final long MAX_PREFETCH_SESSION_BYTES = 8L * 1024 * 1024;
    private static final int PREFETCH_READ_BUFFER = 64 * 1024;

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Pattern DASH_BASE_URL =
            Pattern.compile("(<BaseURL\\b[^>]*>)\\s*(https?://[^<\\s]+)\\s*(</BaseURL>)", Pattern.CASE_INSENSITIVE);

    /** Abstraction over Android/Media3/JNI calls so {@link LocalMediaProxy} can be tested end-to-end on desktop JVM. */
    interface Backend {
        DataSource openDataSource(Session session, String url);

        long cachedContentLength(Session session, String url);

        byte[] rewritePlaylist(String effectiveUrl, byte[] original, String base, boolean relay);

        String classifyError(Throwable error);

        default long[] retryBackoffMs() {
            return DEFAULT_RETRY_BACKOFF_MS;
        }
    }

    private static final Backend ANDROID_BACKEND = new Backend() {
        @Override
        public DataSource openDataSource(Session session, String url) {
            return Http.cachedReadOnly(session.context, session.mediaFor(url)).createDataSource();
        }

        @Override
        public long cachedContentLength(Session session, String url) {
            return ContentMetadata.getContentLength(Downloads.cache(session.context).getContentMetadata(url));
        }

        @Override
        public byte[] rewritePlaylist(String effectiveUrl, byte[] original, String base, boolean relay) {
            return CastProxy.rewritePlaylist(effectiveUrl, original, base, relay);
        }

        @Override
        public String classifyError(Throwable error) {
            return StreamBridge.classifyError(error);
        }
    };

    private static final Object LOCK = new Object();
    private static ServerSocket server;
    private static ExecutorService pool;
    private static final Map<String, Session> SESSIONS = new ConcurrentHashMap<>();

    static final class Handle {
        final String sessionId;
        final String playbackUrl;

        Handle(String sessionId, String playbackUrl) {
            this.sessionId = sessionId;
            this.playbackUrl = playbackUrl;
        }
    }

    static final class Session {
        final String id;
        final Context context;
        final Media media;
        final Backend backend;
        final Set<String> allowed = ConcurrentHashMap.newKeySet();
        final Set<String> allowedHosts = ConcurrentHashMap.newKeySet();
        final Set<String> manifestUrls = ConcurrentHashMap.newKeySet();
        final Map<String, byte[]> playlists = new ConcurrentHashMap<>();
        final SegmentPrefetcher prefetcher;
        final Object closeLock = new Object();
        volatile boolean closed;
        volatile String lastErrorJson;

        Session(String id, Context context, Media media, Backend backend) {
            this.id = id;
            this.context = context != null ? context.getApplicationContext() : null;
            this.media = media;
            this.backend = backend;
            this.prefetcher = (!media.isDash() && !media.isLive()) ? new SegmentPrefetcher(this) : null;
        }

        Media mediaFor(String url) {
            return url.equals(media.url) ? media : new Media(url, media.headers, null, 1, false, 0);
        }

        /** Sleeps for {@code delayMs} between retries, waking immediately if the session closes or the thread is interrupted. */
        boolean awaitRetryDelay(long delayMs) {
            if (closed || Thread.currentThread().isInterrupted()) return false;
            if (delayMs <= 0) return !closed;
            long deadline = System.nanoTime() + delayMs * 1_000_000L;
            synchronized (closeLock) {
                while (!closed) {
                    long remainingNs = deadline - System.nanoTime();
                    if (remainingNs <= 0) return true;
                    long ms = remainingNs / 1_000_000L;
                    int ns = (int) (remainingNs % 1_000_000L);
                    try {
                        closeLock.wait(ms, ns);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return false;
                    }
                }
            }
            return false;
        }

        void close() {
            synchronized (closeLock) {
                if (closed) return;
                closed = true;
                closeLock.notifyAll();
            }
            if (prefetcher != null) prefetcher.close();
            playlists.clear();
        }
    }

    private LocalMediaProxy() {}

    /** Opens a loopback proxy session for an HLS or DASH {@link Media} episode. */
    static Handle open(Context context, Media media) throws IOException {
        return open(context, media, ANDROID_BACKEND);
    }

    /** Package-private test entry point using a custom {@link Backend} on desktop JVM. */
    static Handle openForTest(Media media, Backend backend) throws IOException {
        return open(null, media, backend);
    }

    private static Handle open(Context context, Media media, Backend backend) throws IOException {
        int port = ensureStarted();
        byte[] bytes = new byte[12];
        RANDOM.nextBytes(bytes);
        String id = Http.hex(bytes);
        Session session = new Session(id, context, media, backend);
        String base = "http://127.0.0.1:" + port + "/" + id;
        String playbackUrl;
        if (media.isDash()) {
            Uri parsed = Uri.parse(media.url);
            String hostPort = authorityOf(parsed);
            if (hostPort != null) session.allowedHosts.add(hostPort.toLowerCase(Locale.ROOT));
            session.manifestUrls.add(media.url);
            session.manifestUrls.add(canonicalDashUpstreamUrl(parsed));
            playbackUrl = dashProxyUrl(base, parsed);
        } else {
            session.allowed.add("m " + media.url);
            playbackUrl = base + "/m.m3u8?u=" + Uri.encode(media.url);
        }
        SESSIONS.put(id, session);
        return new Handle(id, playbackUrl);
    }

    /** Closes one playback session (stopping the loopback server when no sessions remain). */
    static void close(String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) return;
        Session removed = SESSIONS.remove(sessionId);
        if (removed != null) removed.close();
        synchronized (LOCK) {
            if (SESSIONS.isEmpty() && server != null) {
                try {
                    server.close();
                } catch (IOException ignored) {
                    // Already closed
                }
                server = null;
                if (pool != null) pool.shutdownNow();
                pool = null;
            }
        }
    }

    /** Atomically takes and clears the last classified error JSON recorded for {@code sessionId} (called from Rust). */
    static String takeLastError(String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) return null;
        Session s = SESSIONS.get(sessionId);
        if (s == null) return null;
        String err = s.lastErrorJson;
        s.lastErrorJson = null;
        return err;
    }

    /** Test helper: returns total in-memory bytes currently held by {@code sessionId}'s VOD prefetch buffer. */
    static long prefetchCachedBytesForTest(String sessionId) {
        Session s = sessionId == null ? null : SESSIONS.get(sessionId);
        return (s == null || s.prefetcher == null) ? 0L : s.prefetcher.cachedBytes();
    }

    /** Test helper: returns the number of active/cached prefetch slots held by {@code sessionId}. */
    static int prefetchSlotCountForTest(String sessionId) {
        Session s = sessionId == null ? null : SESSIONS.get(sessionId);
        return (s == null || s.prefetcher == null) ? 0 : s.prefetcher.slotCount();
    }

    private static int ensureStarted() throws IOException {
        synchronized (LOCK) {
            if (server == null || server.isClosed()) {
                ServerSocket socket = new ServerSocket();
                socket.setReuseAddress(true);
                // Bind explicit IPv4 loopback: Android ART's InetAddress.getLoopbackAddress() returns IPv6 ::1,
                // which would refuse connections to the http://127.0.0.1:<port> URLs handed to libmpv.
                socket.bind(new InetSocketAddress(InetAddress.getByAddress(new byte[] {127, 0, 0, 1}), 0));
                server = socket;
                ExecutorService workers = Executors.newCachedThreadPool();
                pool = workers;
                Thread accept = new Thread(() -> {
                    while (!socket.isClosed()) {
                        try {
                            Socket client = socket.accept();
                            workers.execute(() -> serve(client));
                        } catch (IOException e) {
                            break;
                        } catch (RuntimeException e) {
                            Log.w(TAG, "local media proxy accept failed", e);
                            break;
                        }
                    }
                }, "ntv-local-proxy");
                accept.setDaemon(true);
                accept.start();
            }
            return server.getLocalPort();
        }
    }

    // ---------------------------------------------------------------- HTTP/1.1 handling

    private static void serve(Socket client) {
        try (Socket c = client) {
            c.setSoTimeout(30_000);
            c.setTcpNoDelay(true);
            BufferedInputStream in = new BufferedInputStream(c.getInputStream(), 8 * 1024);
            OutputStream out = c.getOutputStream();
            while (true) {
                String requestLine = readLine(in);
                if (requestLine == null) return;
                if (requestLine.isEmpty()) continue;
                String[] parts = requestLine.split(" ");
                String range = null;
                boolean clientClose = parts.length < 3 || !"HTTP/1.1".equalsIgnoreCase(parts[2]);
                for (String line; (line = readLine(in)) != null && !line.isEmpty(); ) {
                    int colon = line.indexOf(':');
                    if (colon <= 0) continue;
                    String name = line.substring(0, colon).trim();
                    String value = line.substring(colon + 1).trim();
                    if (name.equalsIgnoreCase("range")) range = value;
                    else if (name.equalsIgnoreCase("connection") && value.toLowerCase(Locale.ROOT).contains("close")) {
                        clientClose = true;
                    }
                }
                if (parts.length < 2) {
                    status(out, 400, "Bad Request");
                    return;
                }
                String method = parts[0];
                boolean head = "HEAD".equals(method);
                if (!head && !"GET".equals(method)) {
                    status(out, 405, "Method Not Allowed");
                    return;
                }
                String rawTarget = parts[1];
                Uri req = rawTarget.startsWith("/") ? Uri.parse("http://127.0.0.1" + rawTarget) : Uri.parse(rawTarget);
                List<String> segments = req.getPathSegments();
                if (segments.size() < 2) {
                    status(out, 404, "Not Found");
                    return;
                }
                Session s = SESSIONS.get(segments.get(0));
                if (s == null || s.closed) {
                    status(out, 404, "Not Found");
                    return;
                }
                String base = "http://127.0.0.1:" + c.getLocalPort() + "/" + s.id;
                String route = segments.get(1);
                boolean keepAlive;
                if (route.equals("d")) {
                    keepAlive = serveDash(out, s, rawTarget, base, range, head, !clientClose);
                } else {
                    String canon = route.equals("m") || route.startsWith("m.")
                            ? "m"
                            : (route.equals("s") || route.startsWith("s.") ? "s" : null);
                    String target = req.getQueryParameter("u");
                    if (canon == null || target == null) {
                        status(out, 404, "Not Found");
                        return;
                    }
                    if (!s.allowed.contains(canon + " " + target)) {
                        status(out, 403, "Forbidden");
                        return;
                    }
                    keepAlive = canon.equals("m")
                            ? serveHlsPlaylist(out, s, target, base, head, !clientClose)
                            : serveBytes(out, s, target, range, head, !clientClose, "video/mp2t", /* allowPrefetch= */ true);
                }
                if (!keepAlive) return;
            }
        } catch (IOException ignored) {
            // Client closed on seek/stop
        } catch (RuntimeException e) {
            Log.w(TAG, "local media proxy error", e);
        }
    }

    private static boolean serveHlsPlaylist(
            OutputStream out, Session s, String url, String base, boolean head, boolean keepAlive) throws IOException {
        byte[] body = s.playlists.get(url);
        if (body == null) {
            long[] delays = s.backend.retryBackoffMs();
            for (int attempt = 0; ; attempt++) {
                if (s.closed || Thread.currentThread().isInterrupted()) return false;
                DataSource source = s.backend.openDataSource(s, url);
                try {
                    source.open(new DataSpec(Uri.parse(url)));
                    Uri opened = source.getUri();
                    String effectiveUrl = opened != null ? opened.toString() : url;
                    byte[] original = Http.readAll(source, null, 0, MAX_MANIFEST);
                    if (original.length > MAX_MANIFEST) throw new IOException("playlist too large");
                    byte[] packed = s.backend.rewritePlaylist(effectiveUrl, original, base, /* relay= */ true);
                    body = unpackRewritten(packed, original, s);
                    if (AdFilter.hasEndlist(body)) {
                        if (s.playlists.size() < MAX_CACHED_PLAYLISTS) s.playlists.put(url, body);
                        if (s.prefetcher != null) s.prefetcher.registerPlaylist(body);
                    }
                    break;
                } catch (Throwable t) {
                    if (attempt < delays.length && !s.closed && isTransientUpstreamError(t)) {
                        long delayMs = delays[attempt];
                        Log.w(TAG, "transient HLS playlist error (attempt " + (attempt + 1)
                                + "), retrying in " + delayMs + "ms: " + url, t);
                        if (!s.awaitRetryDelay(delayMs)) return false;
                        continue;
                    }
                    s.lastErrorJson = s.backend.classifyError(t);
                    Log.w(TAG, "fetching HLS playlist failed: " + url, t);
                    status(out, 502, "Bad Gateway");
                    return false;
                } finally {
                    closeQuietly(source);
                }
            }
        }
        StringBuilder headers = new StringBuilder(256);
        headers.append("HTTP/1.1 200 OK\r\n");
        headers.append("Content-Type: ")
                .append(overrideContentType(s.media.responseHeaders, "application/vnd.apple.mpegurl"))
                .append("\r\n");
        headers.append("Content-Length: ").append(body.length).append("\r\n");
        headers.append("Cache-Control: no-cache\r\n");
        appendResponseHeaderOverrides(headers, s.media.responseHeaders);
        headers.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
        out.write(headers.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!head) out.write(body);
        out.flush();
        return keepAlive;
    }

    private static byte[] unpackRewritten(byte[] packed, byte[] fallback, Session s) {
        if (packed == null || packed.length < 4) return fallback;
        int len = ((packed[0] & 0xFF) << 24)
                | ((packed[1] & 0xFF) << 16)
                | ((packed[2] & 0xFF) << 8)
                | (packed[3] & 0xFF);
        if (len < 0 || 4 + len > packed.length) return fallback;
        byte[] body = new byte[len];
        System.arraycopy(packed, 4, body, 0, len);
        int start = 4 + len;
        for (int i = start; i < packed.length; i++) {
            if (packed[i] == 0) {
                if (i > start && s.allowed.size() < MAX_ALLOWED) {
                    s.allowed.add(new String(packed, start, i - start, StandardCharsets.UTF_8));
                }
                start = i + 1;
            }
        }
        return body;
    }

    /** Serves DASH manifests and segments under {@code /{sid}/d/{scheme}/{authority}/{path}?{query}}. */
    private static boolean serveDash(
            OutputStream out, Session s, String rawTarget, String base, String range, boolean head, boolean keepAlive)
            throws IOException {
        String prefix = "/" + s.id + "/d/";
        if (!rawTarget.startsWith(prefix)) {
            status(out, 404, "Not Found");
            return false;
        }
        String rest = rawTarget.substring(prefix.length());
        int firstSlash = rest.indexOf('/');
        if (firstSlash <= 0) {
            status(out, 404, "Not Found");
            return false;
        }
        String scheme = rest.substring(0, firstSlash).toLowerCase(Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) {
            status(out, 403, "Forbidden");
            return false;
        }
        String afterScheme = rest.substring(firstSlash + 1);
        int pathStart = afterScheme.indexOf('/');
        int queryStart = afterScheme.indexOf('?');
        int authorityEnd = pathStart >= 0
                ? (queryStart >= 0 ? Math.min(pathStart, queryStart) : pathStart)
                : (queryStart >= 0 ? queryStart : afterScheme.length());
        String authority = afterScheme.substring(0, authorityEnd);
        if (authority.isEmpty() || !s.allowedHosts.contains(authority.toLowerCase(Locale.ROOT))) {
            status(out, 403, "Forbidden");
            return false;
        }
        String upstreamUrl = scheme + "://" + afterScheme;
        String pathOnly = afterScheme.substring(authorityEnd).split("\\?", 2)[0].toLowerCase(Locale.ROOT);
        if (pathOnly.endsWith(".mpd") || s.manifestUrls.contains(upstreamUrl)) {
            return serveDashManifest(out, s, upstreamUrl, base, head, keepAlive);
        }
        return serveBytes(out, s, upstreamUrl, range, head, keepAlive, "application/octet-stream", /* allowPrefetch= */ false);
    }

    private static boolean serveDashManifest(
            OutputStream out, Session s, String url, String base, boolean head, boolean keepAlive) throws IOException {
        DataSource source = s.backend.openDataSource(s, url);
        boolean headersSent = false;
        try {
            source.open(new DataSpec(Uri.parse(url)));
            Uri opened = source.getUri();
            String effectiveUrl = opened != null ? opened.toString() : url;
            if (!effectiveUrl.equals(url)) {
                Uri eff = Uri.parse(effectiveUrl);
                String auth = authorityOf(eff);
                String canonicalEff = canonicalDashUpstreamUrl(eff);
                if (auth != null && !canonicalEff.equals(url)) {
                    s.allowedHosts.add(auth.toLowerCase(Locale.ROOT));
                    if (s.manifestUrls.size() < MAX_ALLOWED) {
                        s.manifestUrls.add(effectiveUrl);
                        s.manifestUrls.add(canonicalEff);
                    }
                    String location = dashProxyUrl(base, eff);
                    String redirect = "HTTP/1.1 302 Found\r\nLocation: " + location
                            + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    out.write(redirect.getBytes(StandardCharsets.ISO_8859_1));
                    headersSent = true;
                    out.flush();
                    return false;
                }
            }
            byte[] original = Http.readAll(source, null, 0, MAX_MANIFEST);
            if (original.length > MAX_MANIFEST) throw new IOException("MPD manifest too large");
            String xml = new String(original, StandardCharsets.UTF_8);
            String rewritten = rewriteDashBaseUrls(xml, base, s);
            byte[] body = rewritten.getBytes(StandardCharsets.UTF_8);
            StringBuilder headers = new StringBuilder(256);
            headers.append("HTTP/1.1 200 OK\r\n");
            headers.append("Content-Type: ")
                    .append(overrideContentType(s.media.responseHeaders, "application/dash+xml"))
                    .append("\r\n");
            headers.append("Content-Length: ").append(body.length).append("\r\n");
            headers.append("Cache-Control: no-cache\r\n");
            appendResponseHeaderOverrides(headers, s.media.responseHeaders);
            headers.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
            out.write(headers.toString().getBytes(StandardCharsets.ISO_8859_1));
            headersSent = true;
            if (!head) out.write(body);
            out.flush();
            return keepAlive;
        } catch (Throwable t) {
            s.lastErrorJson = s.backend.classifyError(t);
            Log.w(TAG, "fetching DASH manifest failed: " + url, t);
            if (!headersSent) status(out, 502, "Bad Gateway");
            return false;
        } finally {
            closeQuietly(source);
        }
    }

    private static String rewriteDashBaseUrls(String xml, String base, Session s) {
        Matcher m = DASH_BASE_URL.matcher(xml);
        StringBuffer sb = new StringBuffer(xml.length());
        while (m.find()) {
            Uri target = Uri.parse(m.group(2));
            String auth = authorityOf(target);
            if (auth != null) {
                s.allowedHosts.add(auth.toLowerCase(Locale.ROOT));
                m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + dashProxyUrl(base, target) + m.group(3)));
            }
        }
        m.appendTail(sb);
        return sb.toString();
    }

    // ---------------------------------------------------------------- Segment relay, Range & retries

    private static boolean serveBytes(
            OutputStream out, Session s, String url, String rangeHeader, boolean head, boolean allowKeepAlive,
            String fallbackMime, boolean allowPrefetch) throws IOException {
        if (s.closed) return false;
        ByteRange parsedRange = ByteRange.parse(rangeHeader);

        // Serve from the bounded VOD HLS ahead-prefetch buffer when hit, while scheduling upcoming segments.
        if (allowPrefetch && s.prefetcher != null) {
            byte[] prefetched = s.prefetcher.takeAndSchedule(url, head);
            if (prefetched != null) {
                return serveBufferedBytes(out, s, prefetched, parsedRange, head, allowKeepAlive, fallbackMime);
            }
            if (s.closed) return false;
        }

        long cachedTotal = s.backend.cachedContentLength(s, url);
        long[] delays = s.backend.retryBackoffMs();
        DataSource source = null;
        boolean headersSent = false;
        try {
            ByteRange range = parsedRange;
            long total = cachedTotal;
            long size = C.LENGTH_UNSET;

            // Retry transient upstream errors (5xx / timeout / connection reset) strictly before headers are sent.
            for (int attempt = 0; ; attempt++) {
                if (s.closed || Thread.currentThread().isInterrupted()) return false;
                source = s.backend.openDataSource(s, url);
                try {
                    range = parsedRange;
                    total = cachedTotal;
                    if (range != null && range.suffix > 0) {
                        if (total == C.LENGTH_UNSET) {
                            total = source.open(new DataSpec(Uri.parse(url)));
                            closeQuietly(source);
                            source = null;
                        }
                        if (total <= 0) {
                            status416(out, total);
                            return false;
                        }
                        if (source == null) source = s.backend.openDataSource(s, url);
                        range = range.in(total);
                    }
                    if (range == null) {
                        size = source.open(new DataSpec(Uri.parse(url)));
                        if (size != C.LENGTH_UNSET) total = size;
                    } else if (total >= 0) {
                        // RFC 9110 §14.1.2: validate and clamp bounded ranges before opening CacheDataSource.
                        if (total == 0 || range.first >= total) {
                            status416(out, total);
                            return false;
                        }
                        long effectiveLast = range.last < 0 ? total - 1 : Math.min(range.last, total - 1);
                        long wantLen = effectiveLast - range.first + 1;
                        long openLen = range.last < 0 ? C.LENGTH_UNSET : wantLen;
                        long opened = source.open(new DataSpec.Builder()
                                .setUri(Uri.parse(url))
                                .setPosition(range.first)
                                .setLength(openLen)
                                .build());
                        size = (opened != C.LENGTH_UNSET && opened < wantLen) ? opened : wantLen;
                        if (size <= 0) {
                            status416(out, total);
                            return false;
                        }
                    } else {
                        long reqLen = range.last < 0 ? C.LENGTH_UNSET : (range.last - range.first + 1);
                        long opened = source.open(new DataSpec.Builder()
                                .setUri(Uri.parse(url))
                                .setPosition(range.first)
                                .setLength(reqLen)
                                .build());
                        // Resolve complete entity length from upstream Content-Range (ignoring `/*`), or
                        // from `range.first + opened` for open-ended ranges (`Range: bytes=0-`), so we never
                        // emit `Content-Range: bytes 0-(size-1)/*` (which breaks FFmpeg's libavformat/http.c).
                        long fromHeader = totalFromContentRange(source.getResponseHeaders());
                        if (fromHeader >= 0) {
                            total = fromHeader;
                        } else if (range.last < 0 && opened != C.LENGTH_UNSET) {
                            total = range.first + opened;
                        }
                        if (total >= 0) {
                            if (total == 0 || range.first >= total) {
                                status416(out, total);
                                return false;
                            }
                            long effectiveLast = range.last < 0 ? total - 1 : Math.min(range.last, total - 1);
                            long wantLen = effectiveLast - range.first + 1;
                            size = (opened != C.LENGTH_UNSET && opened < wantLen) ? opened : wantLen;
                        } else {
                            size = opened != C.LENGTH_UNSET ? opened : reqLen;
                        }
                        if (size == 0) {
                            status416(out, total);
                            return false;
                        }
                    }
                    break;
                } catch (Throwable t) {
                    closeQuietly(source);
                    source = null;
                    if (isRangeNotSatisfiable(t)) {
                        status416(out, totalFromRangeError(t, total));
                        return false;
                    }
                    if (attempt < delays.length && !s.closed && isTransientUpstreamError(t)) {
                        long delayMs = delays[attempt];
                        Log.w(TAG, "transient upstream error (attempt " + (attempt + 1)
                                + "), retrying in " + delayMs + "ms: " + url, t);
                        if (!s.awaitRetryDelay(delayMs)) return false;
                        continue;
                    }
                    throw t;
                }
            }

            // Never pair `Content-Range: .../*` (unknown entity total) with HTTP/1.1 keep-alive.
            boolean sendPartial = range != null && (size != C.LENGTH_UNSET || range.first > 0);
            boolean keepAlive = allowKeepAlive
                    && size != C.LENGTH_UNSET
                    && (range == null || total != C.LENGTH_UNSET);
            byte[] headerBytes = buildSegmentHeaders(
                    sendPartial, range, size, total, keepAlive, s.media.responseHeaders, fallbackMime);
            try {
                out.write(headerBytes);
                headersSent = true;
            } catch (IOException clientGone) {
                return false;
            }
            if (!head) {
                byte[] buf = new byte[RELAY_BUFFER];
                long sent = 0;
                while (size == C.LENGTH_UNSET || sent < size) {
                    int max = size == C.LENGTH_UNSET ? buf.length : (int) Math.min(buf.length, size - sent);
                    int n = source.read(buf, 0, max);
                    if (n == C.RESULT_END_OF_INPUT) break;
                    try {
                        out.write(buf, 0, n);
                    } catch (IOException clientGone) {
                        return false;
                    }
                    sent += n;
                }
                if (keepAlive && sent != size) keepAlive = false;
            }
            try {
                out.flush();
            } catch (IOException clientGone) {
                return false;
            }
            return keepAlive;
        } catch (Throwable t) {
            s.lastErrorJson = s.backend.classifyError(t);
            Log.w(TAG, "proxying segment failed: " + url, t);
            // Never inject an HTTP status line into an already-started response body; returning false closes the socket.
            if (!headersSent) {
                try {
                    status(out, 502, "Bad Gateway");
                } catch (IOException ignored) {
                    // Client already disconnected
                }
            }
            return false;
        } finally {
            closeQuietly(source);
        }
    }

    /** Serves an already-buffered in-memory VOD segment honoring RFC 9110 Range, HEAD, and keep-alive. */
    private static boolean serveBufferedBytes(
            OutputStream out, Session s, byte[] data, ByteRange parsedRange, boolean head, boolean allowKeepAlive,
            String fallbackMime) throws IOException {
        long total = data.length;
        ByteRange range = parsedRange;
        if (range != null && range.suffix > 0) {
            if (total <= 0) {
                status416(out, total);
                return false;
            }
            range = range.in(total);
        }
        long offset;
        long size;
        if (range == null) {
            offset = 0;
            size = total;
        } else {
            if (total == 0 || range.first >= total) {
                status416(out, total);
                return false;
            }
            long effectiveLast = range.last < 0 ? total - 1 : Math.min(range.last, total - 1);
            offset = range.first;
            size = effectiveLast - range.first + 1;
        }
        byte[] headerBytes = buildSegmentHeaders(
                range != null, range, size, total, allowKeepAlive, s.media.responseHeaders, fallbackMime);
        try {
            out.write(headerBytes);
            if (!head && size > 0) {
                out.write(data, (int) offset, (int) size);
            }
            out.flush();
            return allowKeepAlive;
        } catch (IOException clientGone) {
            return false;
        }
    }

    private static byte[] buildSegmentHeaders(
            boolean partial, ByteRange range, long size, long total, boolean keepAlive,
            Map<String, String> overrides, String fallbackMime) {
        StringBuilder h = new StringBuilder(256);
        h.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
        h.append("Content-Type: ").append(overrideContentType(overrides, fallbackMime)).append("\r\n");
        h.append("Accept-Ranges: bytes\r\n");
        if (size != C.LENGTH_UNSET) {
            h.append("Content-Length: ").append(size).append("\r\n");
            if (partial && range != null) {
                h.append("Content-Range: bytes ").append(range.first).append('-')
                        .append(range.first + size - 1).append('/')
                        .append(total != C.LENGTH_UNSET ? Long.toString(total) : "*").append("\r\n");
            }
        }
        appendResponseHeaderOverrides(h, overrides);
        h.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
        return h.toString().getBytes(StandardCharsets.ISO_8859_1);
    }

    /** Extracts the complete entity length after {@code /} from an upstream {@code Content-Range} header, or {@link C#LENGTH_UNSET}. */
    static long totalFromContentRange(Map<String, List<String>> headers) {
        if (headers == null || headers.isEmpty()) return C.LENGTH_UNSET;
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() == null || !e.getKey().equalsIgnoreCase("content-range")
                    || e.getValue() == null || e.getValue().isEmpty()) {
                continue;
            }
            String value = e.getValue().get(0);
            if (value == null) continue;
            int slash = value.lastIndexOf('/');
            if (slash < 0) continue;
            String tail = value.substring(slash + 1).trim();
            if (tail.isEmpty() || tail.length() > 18 || "*".equals(tail)) continue;
            boolean digits = true;
            for (int i = 0; i < tail.length(); i++) {
                char c = tail.charAt(i);
                if (c < '0' || c > '9') {
                    digits = false;
                    break;
                }
            }
            if (digits) return Long.parseLong(tail);
        }
        return C.LENGTH_UNSET;
    }

    /** Returns true when {@code error} is a transient upstream 5xx, timeout, or connection reset safe to retry before headers are sent. */
    static boolean isTransientUpstreamError(Throwable error) {
        if (error == null || error instanceof Error || Thread.currentThread().isInterrupted()) return false;
        if (isRangeNotSatisfiable(error)) return false;
        if (Http.findCause(error, HttpDataSource.CleartextNotPermittedException.class) != null) return false;
        HttpDataSource.InvalidResponseCodeException http =
                Http.findCause(error, HttpDataSource.InvalidResponseCodeException.class);
        if (http != null) {
            return http.responseCode >= 500 && http.responseCode < 600;
        }
        if (Http.findCause(error, SocketTimeoutException.class) != null) return true;
        if (Http.findCause(error, SocketException.class) != null) return true;
        if (Http.findCause(error, EOFException.class) != null) return true;
        if (Http.findCause(error, SSLException.class) != null) return true;
        return Http.findCause(error, InterruptedIOException.class) != null;
    }

    private static boolean isRangeNotSatisfiable(Throwable error) {
        DataSourceException dse = Http.findCause(error, DataSourceException.class);
        if (dse != null && dse.reason == PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE) return true;
        HttpDataSource.InvalidResponseCodeException http =
                Http.findCause(error, HttpDataSource.InvalidResponseCodeException.class);
        return http != null && http.responseCode == 416;
    }

    private static long totalFromRangeError(Throwable error, long fallback) {
        HttpDataSource.InvalidResponseCodeException http =
                Http.findCause(error, HttpDataSource.InvalidResponseCodeException.class);
        if (http != null && http.headerFields != null) {
            long fromHeader = totalFromContentRange(http.headerFields);
            if (fromHeader >= 0) return fromHeader;
        }
        return fallback;
    }

    // ---------------------------------------------------------------- VOD HLS ahead-prefetch

    /**
     * Bounded, per-session in-memory ahead-prefetch buffer for VOD HLS media playlists.
     *
     * <p>Keeps at most {@link #PREFETCH_AHEAD} upcoming segments ahead of the active playback cursor under
     * a strict {@link #MAX_PREFETCH_SESSION_BYTES} total cap (skipping live playlists, {@code #EXT-X-BYTERANGE}
     * playlists, segments exceeding {@link #MAX_PREFETCH_SEGMENT_BYTES}, and offline {@code SimpleCache} entries).
     * Entries are evicted immediately on consume, seek-miss, variant switch, or session close.
     */
    private static final class SegmentPrefetcher {
        private static final AtomicInteger THREAD_COUNTER = new AtomicInteger(1);

        private final Session session;
        private final Object lock = new Object();
        private final Map<String, SegmentRef> index = new HashMap<>();
        private final Map<String, PrefetchSlot> slots = new HashMap<>();
        private final Set<PrefetchSlot> claimedInFlight = new HashSet<>();
        private ExecutorService executor;
        private List<String> activeSequence;
        private int lastRequestedIndex = -1;
        private long cachedBytes;
        private boolean closed;

        SegmentPrefetcher(Session session) {
            this.session = session;
        }

        /** Registers ordered segment URLs from a rewritten VOD media playlist (ignoring master, live, and BYTERANGE playlists). */
        void registerPlaylist(byte[] rewrittenBody) {
            if (session.media.isLive() || !AdFilter.hasEndlist(rewrittenBody)) return;
            String text = new String(rewrittenBody, StandardCharsets.UTF_8);
            if (text.contains("#EXT-X-STREAM-INF") || text.contains("#EXT-X-BYTERANGE")) return;

            List<String> urls = new ArrayList<>();
            int pos = 0;
            int len = text.length();
            while (pos < len) {
                int nl = text.indexOf('\n', pos);
                int end = nl >= 0 ? nl : len;
                String line = text.substring(pos, end).trim();
                pos = nl >= 0 ? nl + 1 : len;
                if (line.isEmpty() || line.charAt(0) == '#') continue;
                String target = extractSegmentTarget(line);
                if (target != null && session.allowed.contains("s " + target)) {
                    urls.add(target);
                    if (urls.size() >= MAX_ALLOWED) break;
                }
            }
            if (urls.size() < 2) return;

            List<String> seq = Collections.unmodifiableList(urls);
            synchronized (lock) {
                if (closed) return;
                for (int i = 0; i < seq.size(); i++) {
                    String segUrl = seq.get(i);
                    if (index.containsKey(segUrl) || index.size() < MAX_ALLOWED) {
                        index.put(segUrl, new SegmentRef(seq, i));
                    }
                }
            }
        }

        /**
         * Claims and evicts a prefetched segment for {@code url} (waiting if already in-flight) while evicting
         * out-of-window entries on seek-miss and scheduling up to {@link #PREFETCH_AHEAD} upcoming segments.
         */
        byte[] takeAndSchedule(String url, boolean head) {
            byte[] readyData = null;
            PrefetchSlot waitSlot = null;
            List<PrefetchSlot> toCancel = null;
            List<String> candidateUrls = null;
            int[] candidateIndices = null;
            int candidateCount = 0;
            List<String> seq;
            int idx;

            synchronized (lock) {
                if (closed) return null;
                if (activeSequence != null
                        && lastRequestedIndex >= 0
                        && lastRequestedIndex + 1 < activeSequence.size()
                        && url.equals(activeSequence.get(lastRequestedIndex + 1))) {
                    seq = activeSequence;
                    idx = lastRequestedIndex + 1;
                } else {
                    SegmentRef ref = index.get(url);
                    if (ref == null) return null;
                    seq = ref.sequence;
                    idx = ref.index;
                }

                // HEAD probes reuse buffered length without consuming or mutating the prefetch window.
                if (head) {
                    PrefetchSlot existing = slots.get(url);
                    return (existing != null && existing.data != null) ? existing.data : null;
                }

                activeSequence = seq;
                lastRequestedIndex = idx;

                // Evict all entries outside [idx, idx + PREFETCH_AHEAD] (handles seeks and variant switches).
                for (Iterator<Map.Entry<String, PrefetchSlot>> it = slots.entrySet().iterator(); it.hasNext(); ) {
                    Map.Entry<String, PrefetchSlot> e = it.next();
                    PrefetchSlot slot = e.getValue();
                    if (e.getKey().equals(url)) continue;
                    boolean inWindow = slot.sequence == seq
                            && slot.seqIndex > idx
                            && slot.seqIndex <= idx + PREFETCH_AHEAD;
                    if (!inWindow) {
                        it.remove();
                        if (slot.data != null) {
                            cachedBytes -= slot.data.length;
                            slot.data = null;
                        }
                        if (toCancel == null) toCancel = new ArrayList<>();
                        toCancel.add(slot);
                    }
                }

                // Immediately evict on consume (or coalesce onto an in-flight prefetch for this exact URL).
                PrefetchSlot hit = slots.remove(url);
                if (hit != null) {
                    hit.claimed = true;
                    if (hit.data != null) {
                        cachedBytes -= hit.data.length;
                        readyData = hit.data;
                        hit.data = null;
                    } else {
                        claimedInFlight.add(hit);
                        waitSlot = hit;
                    }
                }

                // Collect up to PREFETCH_AHEAD upcoming segment candidates to inspect outside lock.
                for (int next = idx + 1; next <= idx + PREFETCH_AHEAD && next < seq.size(); next++) {
                    String nextUrl = seq.get(next);
                    if (nextUrl.equals(url) || slots.containsKey(nextUrl)) continue;
                    if (candidateUrls == null) {
                        candidateUrls = new ArrayList<>(PREFETCH_AHEAD);
                        candidateIndices = new int[PREFETCH_AHEAD];
                    }
                    candidateUrls.add(nextUrl);
                    candidateIndices[candidateCount++] = next;
                }
            }

            if (toCancel != null) {
                for (PrefetchSlot slot : toCancel) slot.cancel();
            }

            // Skip offline-cached segments outside lock so offline downloads incur zero RAM prefetch or threads.
            if (candidateCount > 0) {
                List<PrefetchSlot> toLaunch = null;
                ExecutorService exec = null;
                for (int i = 0; i < candidateCount; i++) {
                    String nextUrl = candidateUrls.get(i);
                    if (session.backend.cachedContentLength(session, nextUrl) != C.LENGTH_UNSET) continue;
                    synchronized (lock) {
                        if (closed || activeSequence != seq || lastRequestedIndex != idx) break;
                        if (slots.containsKey(nextUrl)) continue;
                        if (executor == null) {
                            executor = Executors.newFixedThreadPool(PREFETCH_AHEAD, r -> {
                                Thread t = new Thread(r, "ntv-hls-prefetch-" + THREAD_COUNTER.getAndIncrement());
                                t.setDaemon(true);
                                return t;
                            });
                        }
                        exec = executor;
                        PrefetchSlot nextSlot = new PrefetchSlot(nextUrl, seq, candidateIndices[i]);
                        slots.put(nextUrl, nextSlot);
                        if (toLaunch == null) toLaunch = new ArrayList<>(PREFETCH_AHEAD);
                        toLaunch.add(nextSlot);
                    }
                }
                if (toLaunch != null && exec != null) {
                    for (PrefetchSlot slot : toLaunch) {
                        try {
                            Future<?> f = exec.submit(() -> runPrefetch(slot));
                            slot.future = f;
                            if (slot.cancelled) f.cancel(true);
                        } catch (RejectedExecutionException rejected) {
                            finishSlot(slot, null);
                        }
                    }
                }
            }

            if (readyData != null) return readyData;
            if (waitSlot != null) {
                try {
                    return waitSlot.await();
                } finally {
                    synchronized (lock) {
                        claimedInFlight.remove(waitSlot);
                    }
                }
            }
            return null;
        }

        private void runPrefetch(PrefetchSlot slot) {
            if (closed || session.closed || slot.cancelled) {
                finishSlot(slot, null);
                return;
            }
            // Skip segments already present in offline SimpleCache so downloads incur zero RAM prefetch overhead.
            if (session.backend.cachedContentLength(session, slot.url) != C.LENGTH_UNSET) {
                finishSlot(slot, null);
                return;
            }
            slot.workerThread = Thread.currentThread();
            DataSource source = null;
            byte[] result = null;
            try {
                source = session.backend.openDataSource(session, slot.url);
                if (closed || session.closed || slot.cancelled) return;
                long opened = source.open(new DataSpec(Uri.parse(slot.url)));
                if (opened == 0 || opened > MAX_PREFETCH_SEGMENT_BYTES) return;
                int initCap = (opened > 0 && opened <= MAX_PREFETCH_SEGMENT_BYTES) ? (int) opened : PREFETCH_READ_BUFFER;
                ByteArrayOutputStream baos = new ByteArrayOutputStream(initCap);
                byte[] buf = new byte[PREFETCH_READ_BUFFER];
                int totalRead = 0;
                while (true) {
                    if (closed || session.closed || slot.cancelled || Thread.currentThread().isInterrupted()) {
                        result = null;
                        break;
                    }
                    int n = source.read(buf, 0, buf.length);
                    if (n == C.RESULT_END_OF_INPUT) {
                        if (totalRead > 0 && (opened == C.LENGTH_UNSET || totalRead == opened)) {
                            result = baos.toByteArray();
                        }
                        break;
                    }
                    if (totalRead + n > MAX_PREFETCH_SEGMENT_BYTES) {
                        result = null;
                        break;
                    }
                    baos.write(buf, 0, n);
                    totalRead += n;
                }
            } catch (Throwable ignored) {
                // Best-effort prefetch: leave session.lastErrorJson untouched; on-demand serveBytes handles retries/errors.
                result = null;
            } finally {
                slot.workerThread = null;
                closeQuietly(source);
                finishSlot(slot, result);
                // Clear any stale interrupt flag left by seek cancellation before reusing this pooled worker thread.
                if (!closed) Thread.interrupted();
            }
        }

        private void finishSlot(PrefetchSlot slot, byte[] data) {
            synchronized (lock) {
                if (closed || slot.cancelled || data == null || data.length > MAX_PREFETCH_SEGMENT_BYTES) {
                    if (slots.get(slot.url) == slot) slots.remove(slot.url);
                    slot.complete(null);
                    return;
                }
                if (slot.claimed) {
                    // Active request already claimed this in-flight slot; hand bytes directly without retaining in map.
                    slot.complete(data);
                    return;
                }
                if (slots.get(slot.url) != slot) {
                    slot.complete(null);
                    return;
                }
                // Enforce strict 8 MiB per-session total cap by evicting the furthest cached entry first.
                while (cachedBytes + data.length > MAX_PREFETCH_SESSION_BYTES) {
                    PrefetchSlot victim = pickEvictionVictimLocked(slot);
                    if (victim == null) {
                        slots.remove(slot.url);
                        slot.complete(null);
                        return;
                    }
                    slots.remove(victim.url);
                    cachedBytes -= victim.data.length;
                    victim.data = null;
                }
                slot.data = data;
                cachedBytes += data.length;
                slot.complete(data);
            }
        }

        private PrefetchSlot pickEvictionVictimLocked(PrefetchSlot incoming) {
            PrefetchSlot best = null;
            int bestDist = -1;
            for (PrefetchSlot candidate : slots.values()) {
                if (candidate == incoming || candidate.data == null) continue;
                int dist = candidate.sequence == activeSequence
                        ? Math.abs(candidate.seqIndex - lastRequestedIndex)
                        : Integer.MAX_VALUE;
                if (best == null || dist > bestDist) {
                    best = candidate;
                    bestDist = dist;
                }
            }
            return best;
        }

        long cachedBytes() {
            synchronized (lock) {
                return cachedBytes;
            }
        }

        int slotCount() {
            synchronized (lock) {
                return slots.size();
            }
        }

        void close() {
            List<PrefetchSlot> toCancel;
            ExecutorService exec;
            synchronized (lock) {
                if (closed) return;
                closed = true;
                toCancel = new ArrayList<>(slots.size() + claimedInFlight.size());
                toCancel.addAll(slots.values());
                toCancel.addAll(claimedInFlight);
                slots.clear();
                claimedInFlight.clear();
                index.clear();
                cachedBytes = 0;
                exec = executor;
                executor = null;
            }
            for (PrefetchSlot slot : toCancel) slot.cancel();
            if (exec != null) exec.shutdownNow();
        }

        private static String extractSegmentTarget(String line) {
            Uri uri = Uri.parse(line);
            List<String> path = uri.getPathSegments();
            if (path.size() < 2) return null;
            String route = path.get(1);
            if (!route.equals("s") && !route.startsWith("s.")) return null;
            String target = uri.getQueryParameter("u");
            return (target != null && !target.isEmpty()) ? target : null;
        }

        private static final class SegmentRef {
            final List<String> sequence;
            final int index;

            SegmentRef(List<String> sequence, int index) {
                this.sequence = sequence;
                this.index = index;
            }
        }

        private static final class PrefetchSlot {
            final String url;
            final List<String> sequence;
            final int seqIndex;
            private final Object doneLock = new Object();
            boolean claimed;
            byte[] data;
            private boolean done;
            private byte[] result;
            volatile boolean cancelled;
            volatile Future<?> future;
            volatile Thread workerThread;

            PrefetchSlot(String url, List<String> sequence, int seqIndex) {
                this.url = url;
                this.sequence = sequence;
                this.seqIndex = seqIndex;
            }

            void complete(byte[] bytes) {
                synchronized (doneLock) {
                    if (done) return;
                    result = bytes;
                    done = true;
                    doneLock.notifyAll();
                }
            }

            byte[] await() {
                synchronized (doneLock) {
                    while (!done && !cancelled) {
                        try {
                            doneLock.wait();
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                            return null;
                        }
                    }
                    return cancelled ? null : result;
                }
            }

            void cancel() {
                cancelled = true;
                Future<?> f = future;
                if (f != null) f.cancel(true);
                Thread t = workerThread;
                if (t != null) t.interrupt();
                // Never call DataSource.close() cross-thread (Media3 CacheDataSource/OkHttpDataSource is unsynchronized);
                // interrupting the worker cancels OkHttp and runPrefetch's finally block closes the DataSource on its own thread.
                complete(null);
            }
        }
    }

    // ---------------------------------------------------------------- Helpers

    private static void closeQuietly(DataSource source) {
        if (source == null) return;
        try {
            source.close();
        } catch (IOException | RuntimeException ignored) {
            // Already closed or cancelled
        }
    }

    /**
     * Canonicalizes a DASH upstream URI with the exact scheme, authority, path, and query encoding
     * used by {@link #dashProxyUrl} so extensionless manifests match before and after redirects.
     */
    private static String canonicalDashUpstreamUrl(Uri uri) {
        String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.ROOT) : "https";
        String auth = authorityOf(uri);
        String encodedPath = uri.getEncodedPath();
        if (encodedPath == null || encodedPath.isEmpty()) encodedPath = "/";
        String query = uri.getEncodedQuery();
        String suffix = query != null && !query.isEmpty() ? "?" + query : "";
        return scheme + "://" + (auth != null ? auth : "") + encodedPath + suffix;
    }

    private static String dashProxyUrl(String base, Uri uri) {
        String canonical = canonicalDashUpstreamUrl(uri);
        int sep = canonical.indexOf("://");
        return base + "/d/" + canonical.substring(0, sep) + "/" + canonical.substring(sep + 3);
    }

    private static String authorityOf(Uri uri) {
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return null;
        int port = uri.getPort();
        return port > 0 ? host + ":" + port : host;
    }

    private static String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder(128);
        int b;
        boolean any = false;
        while ((b = in.read()) != -1) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') sb.append((char) b);
            if (sb.length() > 16 * 1024) throw new IOException("header line too long");
        }
        return any ? sb.toString() : null;
    }

    private static String overrideContentType(Map<String, String> overrides, String fallback) {
        if (overrides == null || overrides.isEmpty()) return fallback;
        for (Map.Entry<String, String> e : overrides.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase("content-type")) {
                String clean = sanitizeHeaderValue(e.getValue());
                if (!clean.isEmpty()) return clean;
            }
        }
        return fallback;
    }

    private static void appendResponseHeaderOverrides(StringBuilder out, Map<String, String> overrides) {
        if (overrides == null || overrides.isEmpty()) return;
        for (Map.Entry<String, String> e : overrides.entrySet()) {
            String key = sanitizeHeaderValue(e.getKey());
            String value = sanitizeHeaderValue(e.getValue());
            if (key.isEmpty() || value.isEmpty()) continue;
            String lower = key.toLowerCase(Locale.ROOT);
            if (lower.equals("content-type")
                    || lower.equals("content-length")
                    || lower.equals("content-range")
                    || lower.equals("transfer-encoding")
                    || lower.equals("connection")
                    || lower.equals("accept-ranges")
                    || lower.equals("cache-control")) {
                continue;
            }
            out.append(key).append(": ").append(value).append("\r\n");
        }
    }

    private static String sanitizeHeaderValue(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c != '\r' && c != '\n' && c != '\0') sb.append(c);
        }
        return sb.toString().trim();
    }

    private static void status416(OutputStream out, long total) {
        String contentRange = total >= 0 ? "Content-Range: bytes */" + total + "\r\n" : "Content-Range: bytes */*\r\n";
        try {
            out.write(("HTTP/1.1 416 Range Not Satisfiable\r\n"
                    + contentRange
                    + "Content-Length: 0\r\n"
                    + "Connection: close\r\n\r\n")
                    .getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
        } catch (IOException ignored) {
            // Client already disconnected
        }
    }

    private static void status(OutputStream out, int code, String reason) throws IOException {
        out.write(("HTTP/1.1 " + code + " " + reason + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }
}
