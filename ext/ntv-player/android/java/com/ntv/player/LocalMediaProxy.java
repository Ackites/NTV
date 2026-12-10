package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.util.Log;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.cache.ContentMetadata;
import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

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
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Pattern DASH_BASE_URL =
            Pattern.compile("(<BaseURL\\b[^>]*>)\\s*(https?://[^<\\s]+)\\s*(</BaseURL>)", Pattern.CASE_INSENSITIVE);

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

    private static final class Session {
        final String id;
        final Context context;
        final Media media;
        final Set<String> allowed = ConcurrentHashMap.newKeySet();
        final Set<String> allowedHosts = ConcurrentHashMap.newKeySet();
        final Set<String> manifestUrls = ConcurrentHashMap.newKeySet();
        final Map<String, byte[]> playlists = new ConcurrentHashMap<>();
        volatile String lastErrorJson;

        Session(String id, Context context, Media media) {
            this.id = id;
            this.context = context.getApplicationContext();
            this.media = media;
        }

        Media mediaFor(String url) {
            return url.equals(media.url) ? media : new Media(url, media.headers, null, 1, false, 0);
        }
    }

    private LocalMediaProxy() {}

    /** Opens a loopback proxy session for an HLS or DASH {@link Media} episode. */
    static Handle open(Context context, Media media) throws IOException {
        int port = ensureStarted();
        byte[] bytes = new byte[12];
        RANDOM.nextBytes(bytes);
        String id = Http.hex(bytes);
        Session session = new Session(id, context, media);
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
        SESSIONS.remove(sessionId);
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
                if (s == null) {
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
                            : serveBytes(out, s, target, range, head, !clientClose, "video/mp2t");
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
            DataSource source = Http.cachedReadOnly(s.context, s.mediaFor(url)).createDataSource();
            try {
                source.open(new DataSpec(Uri.parse(url)));
                Uri opened = source.getUri();
                String effectiveUrl = opened != null ? opened.toString() : url;
                byte[] original = Http.readAll(source, null, 0, MAX_MANIFEST);
                if (original.length > MAX_MANIFEST) throw new IOException("playlist too large");
                byte[] packed = CastProxy.rewritePlaylist(effectiveUrl, original, base, /* relay= */ true);
                body = unpackRewritten(packed, original, s);
                if (AdFilter.hasEndlist(body) && s.playlists.size() < MAX_CACHED_PLAYLISTS) {
                    s.playlists.put(url, body);
                }
            } catch (Throwable t) {
                s.lastErrorJson = StreamBridge.classifyError(t);
                Log.w(TAG, "fetching HLS playlist failed: " + url, t);
                status(out, 502, "Bad Gateway");
                return false;
            } finally {
                try {
                    source.close();
                } catch (IOException ignored) {
                    // Already closed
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
        return serveBytes(out, s, upstreamUrl, range, head, keepAlive, "application/octet-stream");
    }

    private static boolean serveDashManifest(
            OutputStream out, Session s, String url, String base, boolean head, boolean keepAlive) throws IOException {
        DataSource source = Http.cachedReadOnly(s.context, s.mediaFor(url)).createDataSource();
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
            if (!head) out.write(body);
            out.flush();
            return keepAlive;
        } catch (Throwable t) {
            s.lastErrorJson = StreamBridge.classifyError(t);
            Log.w(TAG, "fetching DASH manifest failed: " + url, t);
            status(out, 502, "Bad Gateway");
            return false;
        } finally {
            try {
                source.close();
            } catch (IOException ignored) {
                // Already closed
            }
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

    private static boolean serveBytes(
            OutputStream out, Session s, String url, String rangeHeader, boolean head, boolean allowKeepAlive,
            String fallbackMime) throws IOException {
        DataSource source = Http.cachedReadOnly(s.context, s.mediaFor(url)).createDataSource();
        try {
            ByteRange range = ByteRange.parse(rangeHeader);
            long total = ContentMetadata.getContentLength(Downloads.cache(s.context).getContentMetadata(url));
            if (range != null && range.suffix > 0) {
                if (total == C.LENGTH_UNSET) {
                    total = source.open(new DataSpec(Uri.parse(url)));
                    source.close();
                }
                if (total <= 0) {
                    status(out, 416, "Range Not Satisfiable");
                    return false;
                }
                range = range.in(total);
            }
            long size;
            if (range == null) {
                size = source.open(new DataSpec(Uri.parse(url)));
                if (size != C.LENGTH_UNSET) total = size;
            } else {
                if (total >= 0 && range.first >= total) {
                    status(out, 416, "Range Not Satisfiable");
                    return false;
                }
                long reqLen = range.last < 0 ? C.LENGTH_UNSET : (range.last - range.first + 1);
                if (total >= 0 && reqLen != C.LENGTH_UNSET) {
                    reqLen = Math.min(reqLen, total - range.first);
                }
                long opened = source.open(new DataSpec.Builder()
                        .setUri(Uri.parse(url))
                        .setPosition(range.first)
                        .setLength(reqLen)
                        .build());
                size = opened != C.LENGTH_UNSET ? opened : reqLen;
            }
            boolean keepAlive = allowKeepAlive && size != C.LENGTH_UNSET;
            StringBuilder h = new StringBuilder(256);
            h.append(range != null ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            h.append("Content-Type: ").append(overrideContentType(s.media.responseHeaders, fallbackMime)).append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
            if (size != C.LENGTH_UNSET) {
                h.append("Content-Length: ").append(size).append("\r\n");
                if (range != null) {
                    h.append("Content-Range: bytes ").append(range.first).append('-')
                            .append(range.first + size - 1).append('/')
                            .append(total != C.LENGTH_UNSET ? Long.toString(total) : "*").append("\r\n");
                }
            }
            appendResponseHeaderOverrides(h, s.media.responseHeaders);
            h.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
            out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (!head) {
                byte[] buf = new byte[RELAY_BUFFER];
                long sent = 0;
                while (size == C.LENGTH_UNSET || sent < size) {
                    int max = size == C.LENGTH_UNSET ? buf.length : (int) Math.min(buf.length, size - sent);
                    int n = source.read(buf, 0, max);
                    if (n == C.RESULT_END_OF_INPUT) break;
                    out.write(buf, 0, n);
                    sent += n;
                }
                if (keepAlive && sent != size) keepAlive = false;
            }
            out.flush();
            return keepAlive;
        } catch (Throwable t) {
            s.lastErrorJson = StreamBridge.classifyError(t);
            Log.w(TAG, "proxying segment failed: " + url, t);
            status(out, 502, "Bad Gateway");
            return false;
        } finally {
            try {
                source.close();
            } catch (IOException ignored) {
                // Already closed
            }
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

    private static void status(OutputStream out, int code, String reason) throws IOException {
        out.write(("HTTP/1.1 " + code + " " + reason + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }
}
