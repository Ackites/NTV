package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.net.wifi.WifiManager;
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
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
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
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;

/**
 * The casting proxy: a local HTTP/1.1 service on the phone from which the TV fetches playlists, relayed media,
 * and normalized UTF-8 `.srt` external subtitles.
 *
 * <ul>
 *   <li>{@code GET /session/m.m3u8?u=url} (or {@code /m?u=url}): fetches the original playlist (checking the download cache first),
 *       preserves its post-redirect URI ({@code exo_redir} / HTTP 30x) as the rewrite base, rewrites it in Rust via a single packed
 *       {@code byte[]} JNI transfer, emits {@code CaptionInfo.sec} when an external subtitle is active, and caches rewritten VOD
 *       playlists ({@code #EXT-X-ENDLIST}) so TV {@code HEAD}+{@code GET} and seeks are instant;
 *   <li>{@code GET /session/s.<ext>?u=url} (or {@code /s?u=url}): relays a segment or single file with RFC 9110 Range clamping, exact
 *       {@code Content-Range} complete length, {@code 416 Range Not Satisfiable}, container MIME &amp; DLNA headers (including
 *       {@code Content-Disposition} filename inspection and {@code CaptionInfo.sec}), HTTP/1.1 keep-alive, {@code TCP_NODELAY},
 *       256 KiB socket send buffers and 128 KiB relay buffers;
 *   <li>{@code GET|HEAD /session/sub/{index}.srt}: fetches the indexed external subtitle via {@link Smb#or} honoring
 *       {@code isolateHeaders}/{@code headers}, normalizes encoding/format to UTF-8 {@code .srt} via Rust JNI
 *       ({@link #nativePrepareSubtitle}), caches the converted bytes per session (16 MiB cap so expiring cloud-drive links never break
 *       long casts), and serves with {@code GET}/{@code HEAD}/{@code Range} and {@code transferMode.dlna.org: Background};
 *   <li>Only URLs the proxy itself handed out are allowed (session allow list); every other URL gets a 403.
 * </ul>
 */
public final class CastProxy {
    private static final String TAG = "ntv.cast";
    private static final int RELAY_BUFFER = 128 * 1024;
    private static final int SEND_BUFFER = 256 * 1024;
    /** The size limit of a playlist (bytes). */
    private static final int MAX_PLAYLIST = 8 * 1024 * 1024;
    /** Strict upper bound (16 MiB) on fetched or converted subtitle payloads (matches Rust `MAX_DECOMPRESSED_SUB_BYTES`). */
    static final int MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;
    /** Total in-memory UTF-8 `.srt` cache cap per casting session (16 MiB). */
    static final long MAX_SUBTITLE_CACHE_BYTES = 16L * 1024 * 1024;
    /** A session allows at most this many URLs (stops runaway live playlists). */
    private static final int MAX_ALLOWED = 50_000;
    private static final int MAX_CACHED_PLAYLISTS = 16;
    private static final int MAX_CACHED_LENGTHS = 256;
    private static final String DLNA_TRANSFER_MODE = "transferMode.dlna.org: Streaming\r\n";
    private static final String DLNA_TRANSFER_MODE_BACKGROUND = "transferMode.dlna.org: Background\r\n";
    private static final String DLNA_CONTENT_FEATURES =
            "contentFeatures.dlna.org: DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000\r\n";

    private static final SecureRandom RANDOM = new SecureRandom();

    /** Abstraction over Android/Media3/JNI calls so {@link CastProxy} can be tested end-to-end on desktop JVM. */
    interface Backend {
        DataSource openMedia(Session session, String url);

        long cachedContentLength(Session session, String key);

        DataSource openSubtitle(Map<String, String> headers);

        byte[] rewritePlaylist(String effectiveUrl, byte[] original, String base, boolean relay);

        byte[] prepareSubtitle(String format, String url, String contentType, byte[] raw);
    }

    private static final Backend ANDROID_BACKEND = new Backend() {
        @Override
        public DataSource openMedia(Session session, String url) {
            return Http.cachedReadOnly(NtvInit.context(), session.mediaFor(url)).createDataSource();
        }

        @Override
        public long cachedContentLength(Session session, String key) {
            return ContentMetadata.getContentLength(Downloads.cache(NtvInit.context()).getContentMetadata(key));
        }

        @Override
        public DataSource openSubtitle(Map<String, String> headers) {
            return Smb.or(headers, Http.http(headers)).createDataSource();
        }

        @Override
        public byte[] rewritePlaylist(String effectiveUrl, byte[] original, String base, boolean relay) {
            return nativeRewrite(effectiveUrl, original, base, relay);
        }

        @Override
        public byte[] prepareSubtitle(String format, String url, String contentType, byte[] raw) {
            return nativePrepareSubtitle(format, url, contentType, raw);
        }
    };

    private static final Object LOCK = new Object();
    private static ServerSocket server;
    private static ExecutorService pool;
    private static WifiManager.MulticastLock multicastLock;
    /** The current session: the id, this episode, whether segments are relayed and the allowed URLs. */
    private static volatile Session session;

    private static final class FetchedPlaylist {
        final byte[] body;
        final String effectiveUrl;

        FetchedPlaylist(byte[] body, String effectiveUrl) {
            this.body = body;
            this.effectiveUrl = effectiveUrl;
        }
    }

    static final class Session {
        final String id;
        final Media media;
        final boolean relay;
        final Backend backend;
        /** Active external subtitle index into {@code media.subtitles}, or {@code -1} when disabled. */
        volatile int activeSubtitle;
        /** Allowed "route url" entries handed out in playlists (read/written concurrently by workers). */
        final Set<String> allowed = ConcurrentHashMap.newKeySet();
        /** Cached rewritten VOD playlists keyed by `base + '\n' + url`. */
        final Map<String, byte[]> playlists = new ConcurrentHashMap<>();
        /** Cached total byte lengths keyed by cache key (avoids repeated offset-0 opens on Range probes). */
        final Map<String, Long> lengths = new ConcurrentHashMap<>();
        /** Cached normalized UTF-8 `.srt` bytes per subtitle index (bounded by {@link #MAX_SUBTITLE_CACHE_BYTES}). */
        final Map<Integer, byte[]> subtitles = new ConcurrentHashMap<>();
        final Map<Integer, Object> subtitleLocks = new ConcurrentHashMap<>();
        final AtomicLong subtitleCacheBytes = new AtomicLong();

        Session(String id, Media media, boolean relay, String first, int activeSubtitle, Backend backend) {
            this.id = id;
            this.media = media;
            this.relay = relay;
            this.backend = backend;
            this.activeSubtitle = (activeSubtitle >= 0 && activeSubtitle < media.subtitles.size()) ? activeSubtitle : -1;
            allowed.add(first);
        }

        /** What is used to fetch `url`: this episode itself follows its transfer settings while playlist segments/keys only carry headers. */
        Media mediaFor(String url) {
            return url.equals(media.url) ? media : new Media(url, media.headers, null, 1, false, 0);
        }

        /** Proxied `.srt` URL for the active external subtitle, or {@code null} when off/invalid. */
        String activeSubtitleUrl(String base) {
            int idx = activeSubtitle;
            if (idx < 0 || idx >= media.subtitles.size()) return null;
            return base + "/sub/" + idx + ".srt";
        }
    }

    private CastProxy() {}

    /** Holds the Wi-Fi multicast lock while discovering devices. */
    public static void multicast(boolean on) {
        synchronized (LOCK) {
            if (on) {
                if (multicastLock == null) {
                    WifiManager wifi = (WifiManager) NtvInit.context().getSystemService(Context.WIFI_SERVICE);
                    if (wifi == null) return;
                    multicastLock = wifi.createMulticastLock("ntv.cast");
                    multicastLock.setReferenceCounted(false);
                }
                multicastLock.acquire();
            } else if (multicastLock != null && multicastLock.isHeld()) {
                multicastLock.release();
            }
        }
    }

    /**
     * Opens a session: {@code {"ip","media":{...},"relay","route","activeSubtitle"?}}, media being this episode ({@link Media})
     * and route with its URL the first URL handed to the TV; it returns the session prefix {@code http://ip:port/session},
     * starting the service first when needed.
     */
    public static String open(String json) throws Exception {
        JSONObject args = new JSONObject(json);
        Media media = Media.of(args.getJSONObject("media"));
        if (media == null) throw new IllegalArgumentException("casting needs an address");
        String first = args.getString("route") + " " + media.url;
        int activeSubtitle = args.optInt("activeSubtitle", -1);
        return openSession(args.getString("ip"), media, args.optBoolean("relay"), first, activeSubtitle, ANDROID_BACKEND);
    }

    /** Desktop JVM test entrypoint that runs the real HTTP/1.1 proxy against a mock {@link Backend}. */
    static String openForTest(Media media, boolean relay, String route, int activeSubtitle, Backend backend)
            throws IOException {
        return openSession("127.0.0.1", media, relay, route + " " + media.url, activeSubtitle, backend);
    }

    private static String openSession(
            String ip, Media media, boolean relay, String first, int activeSubtitle, Backend backend)
            throws IOException {
        synchronized (LOCK) {
            if (server == null || server.isClosed()) start();
            byte[] random = new byte[12];
            RANDOM.nextBytes(random);
            String id = Http.hex(random);
            session = new Session(id, media, relay, first, activeSubtitle, backend);
            return "http://" + ip + ":" + server.getLocalPort() + "/" + id;
        }
    }

    /** Updates the active external subtitle index on the current session ({@code -1} disables {@code CaptionInfo.sec}). */
    public static void setActiveSubtitle(int index) {
        Session s = session;
        if (s != null) {
            s.activeSubtitle = (index >= 0 && index < s.media.subtitles.size()) ? index : -1;
        }
    }

    /** Ends the session and stops the service. */
    public static void close() {
        synchronized (LOCK) {
            session = null;
            try {
                if (server != null) server.close();
            } catch (IOException ignored) {
                // Already closed
            }
            server = null;
            if (pool != null) pool.shutdownNow();
            pool = null;
        }
    }

    private static void start() throws IOException {
        ServerSocket socket = new ServerSocket();
        socket.setReuseAddress(true);
        socket.bind(new InetSocketAddress(0));
        server = socket;
        ExecutorService workers = Executors.newCachedThreadPool();
        pool = workers;
        Thread accept = new Thread(() -> {
            while (!socket.isClosed()) {
                try {
                    Socket client = socket.accept();
                    workers.execute(() -> serve(client));
                } catch (IOException e) {
                    break; // The service is closed
                } catch (RuntimeException e) {
                    Log.w(TAG, "the casting proxy cannot accept new connections", e);
                    break;
                }
            }
        }, "ntv-cast-proxy");
        accept.setDaemon(true);
        accept.start();
    }

    // ---------------------------------------------------------------- Handling requests

    /** Serves one or more HTTP/1.1 requests on a single TCP connection (keep-alive when Content-Length is known). */
    private static void serve(Socket client) {
        try (Socket c = client) {
            c.setSoTimeout(30_000);
            c.setTcpNoDelay(true);
            try {
                c.setSendBufferSize(SEND_BUFFER);
            } catch (IOException ignored) {
                // Best-effort socket buffer tuning
            }
            BufferedInputStream in = new BufferedInputStream(c.getInputStream(), 8 * 1024);
            OutputStream out = c.getOutputStream();
            while (true) {
                String requestLine = readLine(in);
                if (requestLine == null) return;
                if (requestLine.isEmpty()) continue;
                String[] parts = requestLine.split(" ");
                String host = null;
                String range = null;
                boolean clientClose = parts.length < 3 || !"HTTP/1.1".equalsIgnoreCase(parts[2]);
                for (String line; (line = readLine(in)) != null && !line.isEmpty(); ) {
                    int colon = line.indexOf(':');
                    if (colon <= 0) continue;
                    String name = line.substring(0, colon).trim();
                    String value = line.substring(colon + 1).trim();
                    if (name.equalsIgnoreCase("host")) host = value;
                    else if (name.equalsIgnoreCase("range")) range = value;
                    else if (name.equalsIgnoreCase("connection") && value.toLowerCase(Locale.ROOT).contains("close")) {
                        clientClose = true;
                    }
                }
                if (parts.length < 2) {
                    status(out, 400, "Bad Request");
                    return;
                }
                String method = parts[0];
                if ("OPTIONS".equals(method)) {
                    out.write(("HTTP/1.1 200 OK\r\nAllow: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Origin: *\r\n"
                            + "Content-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
                    out.flush();
                    return;
                }
                boolean head = "HEAD".equals(method);
                if (!head && !"GET".equals(method)) {
                    status(out, 405, "Method Not Allowed");
                    return;
                }
                Uri request = parseRequestTarget(parts[1]);
                List<String> path = request.getPathSegments();
                Session s = session;
                if (s == null || path.size() < 2 || !path.get(0).equals(s.id)) {
                    status(out, 404, "Not Found");
                    return;
                }
                String authority = authorityFor(host, c);
                String base = "http://" + authority + "/" + s.id;

                // External subtitle route: /{sid}/sub/{index}.srt
                if (path.size() == 3 && "sub".equals(path.get(1))) {
                    int index = parseSubtitleIndex(path.get(2), s.media.subtitles.size());
                    if (index < 0) {
                        status(out, 404, "Not Found");
                        return;
                    }
                    boolean keepAlive = subtitle(out, s, index, range, head, !clientClose);
                    if (!keepAlive) return;
                    continue;
                }

                String target = request.getQueryParameter("u");
                if (path.size() != 2 || target == null) {
                    status(out, 404, "Not Found");
                    return;
                }
                String segment = path.get(1);
                String route = canonicalRoute(segment);
                if (route == null) {
                    status(out, 404, "Not Found");
                    return;
                }
                if (!s.allowed.contains(route + " " + target)) {
                    Log.w(TAG, "refused an address the proxy did not hand out: " + route + " " + target);
                    status(out, 403, "Forbidden");
                    return;
                }
                boolean keepAlive = route.equals("m")
                        ? playlist(out, s, target, base, head, !clientClose)
                        : relay(out, s, target, segment, base, range, head, !clientClose);
                if (!keepAlive) return;
            }
        } catch (IOException e) {
            // The TV dropping out midway is common (a seek, a stop, keep-alive timeout)
        } catch (RuntimeException e) {
            Log.w(TAG, "the casting proxy failed", e);
        }
    }

    /** Builds {@code host:port} from the client's {@code Host} header, appending the local port if a TV omitted it. */
    private static String authorityFor(String host, Socket c) {
        int port = c.getLocalPort();
        if (host == null || host.isEmpty()) {
            return c.getLocalAddress().getHostAddress() + ":" + port;
        }
        // IPv6 literals look like `[::1]:port` or `[::1]`; IPv4/hostnames look like `host:port` or `host`.
        boolean hasPort = host.startsWith("[") ? host.contains("]:") : host.indexOf(':') >= 0;
        return hasPort ? host : host + ":" + port;
    }

    /** Parses `<index>.srt` into a valid index in `[0, count)`, or `-1` if malformed or out of bounds. */
    private static int parseSubtitleIndex(String file, int count) {
        if (file == null || count <= 0) return -1;
        String lower = file.toLowerCase(Locale.ROOT);
        if (!lower.endsWith(".srt")) return -1;
        String stem = lower.substring(0, lower.length() - 4);
        if (stem.isEmpty() || stem.length() > 6) return -1;
        for (int i = 0; i < stem.length(); i++) {
            char c = stem.charAt(i);
            if (c < '0' || c > '9') return -1;
        }
        int idx = Integer.parseInt(stem);
        return idx < count ? idx : -1;
    }

    /** Parses both origin-form ({@code /sid/m.m3u8?u=...}) and HTTP/1.1 absolute-form ({@code http://ip:port/sid/m.m3u8?u=...}) targets. */
    private static Uri parseRequestTarget(String raw) {
        if (raw.regionMatches(true, 0, "http://", 0, 7) || raw.regionMatches(true, 0, "https://", 0, 8)) {
            return Uri.parse(raw);
        }
        return Uri.parse("http://x" + (raw.startsWith("/") ? raw : "/" + raw));
    }

    /** Maps a route segment ({@code m}, {@code m.m3u8}, {@code s}, {@code s.mkv}, {@code s.ts}, etc.) to canonical {@code "m"} or {@code "s"}. */
    private static String canonicalRoute(String segment) {
        if (segment.equals("m") || segment.startsWith("m.")) return "m";
        if (segment.equals("s") || segment.startsWith("s.")) return "s";
        return null;
    }

    /** Reads one CRLF/LF-terminated ASCII header line with a 16 KiB cap to guard against unbounded LAN inputs. */
    private static String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder(128);
        int b;
        boolean any = false;
        while ((b = in.read()) != -1) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') sb.append((char) b);
            if (sb.length() > 16 * 1024) throw new IOException("request header line too long");
        }
        return any ? sb.toString() : null;
    }

    /** Serves an external subtitle as normalized UTF-8 `.srt` with per-session caching, `GET`/`HEAD`/`Range`, and DLNA headers. */
    private static boolean subtitle(
            OutputStream out, Session s, int index, String rangeHeader, boolean head, boolean allowKeepAlive)
            throws IOException {
        byte[] body;
        try {
            body = loadSubtitle(s, index);
        } catch (IOException e) {
            Log.w(TAG, "fetching cast subtitle #" + index + " failed: " + e.getMessage());
            status(out, 502, "Bad Gateway");
            return false;
        }
        if (body == null || body.length == 0) {
            status(out, 404, "Not Found");
            return false;
        }
        long total = body.length;
        ByteRange range = ByteRange.parse(rangeHeader);
        long first = 0;
        long len = total;
        if (range != null) {
            if (range.suffix > 0) range = range.in(total);
            if (range.first >= total) {
                status416(out, total);
                return false;
            }
            long last = range.last < 0 ? total - 1 : Math.min(range.last, total - 1);
            first = range.first;
            len = last - first + 1;
            if (len <= 0) {
                status416(out, total);
                return false;
            }
        }
        StringBuilder h = new StringBuilder(256);
        h.append(range != null ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
        h.append("Content-Type: text/srt; charset=utf-8\r\n");
        h.append("Accept-Ranges: bytes\r\n");
        h.append(DLNA_TRANSFER_MODE_BACKGROUND);
        h.append("Content-Length: ").append(len).append("\r\n");
        if (range != null) {
            h.append("Content-Range: bytes ")
                    .append(first).append('-').append(first + len - 1).append('/').append(total).append("\r\n");
        }
        h.append("Access-Control-Allow-Origin: *\r\n");
        h.append("Connection: ").append(allowKeepAlive ? "keep-alive" : "close").append("\r\n\r\n");
        out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!head) {
            out.write(body, (int) first, (int) len);
        }
        out.flush();
        return allowKeepAlive;
    }

    /** Fetches, normalizes to UTF-8 `.srt`, and caches subtitle `index` (coalescing concurrent TV HEAD/GET requests). */
    private static byte[] loadSubtitle(Session s, int index) throws IOException {
        byte[] cached = s.subtitles.get(index);
        if (cached != null) return cached;
        Object lock = s.subtitleLocks.computeIfAbsent(index, k -> new Object());
        synchronized (lock) {
            cached = s.subtitles.get(index);
            if (cached != null) return cached;
            Media.Subtitle sub = s.media.subtitles.get(index);
            // Mirror StreamBridge.fetchSubtitle: never leak video credentials onto isolated or custom-header subtitles.
            Map<String, String> headers = (sub.isolateHeaders || !sub.headers.isEmpty())
                    ? sub.headers
                    : s.media.headers;
            DataSource source = s.backend.openSubtitle(headers);
            byte[] raw;
            String contentType;
            try {
                source.open(new DataSpec(Uri.parse(sub.url)));
                contentType = headerContentType(source.getResponseHeaders());
                raw = Http.readAll(source, null, 0, MAX_SUBTITLE_BYTES);
            } finally {
                try {
                    source.close();
                } catch (IOException ignored) {
                    // Best-effort close
                }
            }
            if (raw.length > MAX_SUBTITLE_BYTES) {
                throw new IOException("subtitle exceeds " + MAX_SUBTITLE_BYTES + " bytes");
            }
            byte[] srt = s.backend.prepareSubtitle(sub.format, sub.url, contentType, raw);
            if (srt == null || srt.length == 0 || srt.length > MAX_SUBTITLE_BYTES) {
                return null;
            }
            synchronized (s.subtitles) {
                if (s.subtitleCacheBytes.get() + srt.length > MAX_SUBTITLE_CACHE_BYTES) {
                    s.subtitles.clear();
                    s.subtitleCacheBytes.set(0);
                }
                s.subtitles.put(index, srt);
                s.subtitleCacheBytes.addAndGet(srt.length);
            }
            return srt;
        }
    }

    /** A playlist: fetched whole and handed out rewritten (cached for VOD playlists), with proxy URLs added to the allow list. */
    private static boolean playlist(OutputStream out, Session s, String url, String base, boolean head, boolean keepAlive)
            throws IOException {
        String cacheKey = base + "\n" + url;
        byte[] body = s.playlists.get(cacheKey);
        if (body == null) {
            try {
                FetchedPlaylist fetched = readAll(s, url);
                byte[] original = fetched.body;
                // Resolve relative sub-playlists and segments against the post-redirect URI (restored from SimpleCache's exo_redir on cache hits).
                byte[] packed = s.backend.rewritePlaylist(fetched.effectiveUrl, original, base, s.relay);
                if (packed != null && packed.length >= 4) {
                    int playlistLen = ((packed[0] & 0xFF) << 24)
                            | ((packed[1] & 0xFF) << 16)
                            | ((packed[2] & 0xFF) << 8)
                            | (packed[3] & 0xFF);
                    if (playlistLen >= 0 && 4 + playlistLen <= packed.length) {
                        body = new byte[playlistLen];
                        System.arraycopy(packed, 4, body, 0, playlistLen);
                        // Parse NUL-delimited allow-list entries without per-entry JNI calls
                        int start = 4 + playlistLen;
                        for (int i = start; i < packed.length; i++) {
                            if (packed[i] == 0) {
                                if (i > start && s.allowed.size() < MAX_ALLOWED) {
                                    s.allowed.add(new String(packed, start, i - start, StandardCharsets.UTF_8));
                                }
                                start = i + 1;
                            }
                        }
                    } else {
                        body = original;
                    }
                } else {
                    body = original;
                }
                if (AdFilter.hasEndlist(body) && s.playlists.size() < MAX_CACHED_PLAYLISTS) s.playlists.put(cacheKey, body);
            } catch (IOException e) {
                Log.w(TAG, "fetching the playlist failed: " + url, e);
                status(out, 502, "Bad Gateway");
                return false;
            }
        }
        String subUrl = s.activeSubtitleUrl(base);
        StringBuilder headers = new StringBuilder(280);
        headers.append("HTTP/1.1 200 OK\r\n");
        headers.append("Content-Type: application/vnd.apple.mpegurl\r\n");
        headers.append("Content-Length: ").append(body.length).append("\r\n");
        headers.append(DLNA_TRANSFER_MODE);
        if (subUrl != null) {
            headers.append("CaptionInfo.sec: ").append(subUrl).append("\r\n");
        }
        headers.append("Access-Control-Allow-Origin: *\r\n");
        headers.append("Cache-Control: no-cache\r\n");
        headers.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
        out.write(headers.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!head) out.write(body);
        out.flush();
        return keepAlive;
    }

    /** Relays a segment or file, serving one RFC 9110 byte range ({@link ByteRange}) with HTTP/1.1 keep-alive when length is known. */
    private static boolean relay(
            OutputStream out, Session s, String url, String segment, String base, String header, boolean head, boolean allowKeepAlive)
            throws IOException {
        Media media = s.mediaFor(url);
        String key = cacheKey(media, url);
        DataSource source = s.backend.openMedia(s, url);
        try {
            ByteRange range = ByteRange.parse(header);
            Long cached = s.lengths.get(key);
            long total = cached == null ? C.LENGTH_UNSET : cached;
            if (total == C.LENGTH_UNSET) {
                long metaLen = s.backend.cachedContentLength(s, key);
                if (metaLen >= 0) {
                    total = metaLen;
                    rememberLength(s, key, total);
                }
            }
            long size;
            try {
                if (range != null && range.suffix > 0) {
                    if (total == C.LENGTH_UNSET) {
                        total = source.open(spec(media, url, 0, C.LENGTH_UNSET));
                        source.close();
                        if (total >= 0) rememberLength(s, key, total);
                    }
                    if (total == 0) {
                        status416(out, 0);
                        return false;
                    }
                    range = range.in(total);
                }
                if (range == null) {
                    size = source.open(spec(media, url, 0, C.LENGTH_UNSET));
                    if (size != C.LENGTH_UNSET) {
                        total = size;
                        rememberLength(s, key, total);
                    }
                } else if (total >= 0) {
                    // RFC 9110 §14.1.2: validate & clamp bounded ranges BEFORE opening CacheDataSource
                    // (CacheDataSource.open returns unclamped DataSpec.length when length != LENGTH_UNSET).
                    if (total == 0 || range.first >= total) {
                        status416(out, total);
                        return false;
                    }
                    long effectiveLast = range.last < 0 ? total - 1 : Math.min(range.last, total - 1);
                    long wantLen = effectiveLast - range.first + 1;
                    long openLen = range.last < 0 ? C.LENGTH_UNSET : wantLen;
                    long opened = source.open(spec(media, url, range.first, openLen));
                    size = (opened != C.LENGTH_UNSET && opened < wantLen) ? opened : wantLen;
                    if (size <= 0) {
                        status416(out, total);
                        return false;
                    }
                } else {
                    long opened = source.open(spec(media, url, range.first, range.length()));
                    long fromHeader = totalFromContentRange(source.getResponseHeaders());
                    if (fromHeader >= 0) {
                        total = fromHeader;
                        rememberLength(s, key, total);
                    } else if (range.last < 0 && opened != C.LENGTH_UNSET) {
                        total = range.first + opened;
                        rememberLength(s, key, total);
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
                        size = opened;
                    }
                    if (size == 0) {
                        status416(out, total);
                        return false;
                    }
                }
            } catch (IOException e) {
                if (isRangeNotSatisfiable(e)) {
                    long unsatisfiedTotal = totalFromRangeError(e, total);
                    status416(out, unsatisfiedTotal);
                    return false;
                }
                Log.w(TAG, "fetching a segment failed: " + url, e);
                status(out, 502, "Bad Gateway");
                return false;
            }
            boolean keepAlive = allowKeepAlive && size != C.LENGTH_UNSET;
            StringBuilder h = new StringBuilder(360);
            h.append(range != null ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            h.append("Content-Type: ")
                    .append(contentType(url, media.key, s.media.isHls(), segment, source.getResponseHeaders()))
                    .append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
            h.append(DLNA_TRANSFER_MODE);
            h.append(DLNA_CONTENT_FEATURES);
            if (url.equals(s.media.url) && !"s.key".equals(segment)) {
                String subUrl = s.activeSubtitleUrl(base);
                if (subUrl != null) {
                    h.append("CaptionInfo.sec: ").append(subUrl).append("\r\n");
                }
            }
            if (size != C.LENGTH_UNSET) {
                h.append("Content-Length: ").append(size).append("\r\n");
                if (range != null) {
                    h.append("Content-Range: bytes ").append(range.first).append('-').append(range.first + size - 1).append('/')
                            .append(total != C.LENGTH_UNSET ? Long.toString(total) : "*").append("\r\n");
                }
            }
            h.append("Access-Control-Allow-Origin: *\r\nConnection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
            out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (!head) {
                byte[] buffer = new byte[RELAY_BUFFER];
                long sent = 0;
                while (size == C.LENGTH_UNSET || sent < size) {
                    int maxRead = size == C.LENGTH_UNSET
                            ? buffer.length
                            : (int) Math.min(buffer.length, size - sent);
                    int n = source.read(buffer, 0, maxRead);
                    if (n == C.RESULT_END_OF_INPUT) break;
                    out.write(buffer, 0, n);
                    sent += n;
                }
                // Drop keep-alive if upstream ended early before declared Content-Length so the TV sees EOF cleanly
                if (keepAlive && sent != size) keepAlive = false;
            }
            out.flush();
            return keepAlive;
        } finally {
            source.close();
        }
    }

    private static String cacheKey(Media media, String url) {
        return (!media.isHls() && media.key != null) ? media.key : url;
    }

    private static void rememberLength(Session s, String key, long len) {
        if (len >= 0 && s.lengths.size() < MAX_CACHED_LENGTHS) s.lengths.put(key, len);
    }

    /** What to open of {@code url}: {@code length} bytes from {@code position} ({@link C#LENGTH_UNSET}: to the end). */
    private static DataSpec spec(Media media, String url, long position, long length) {
        DataSpec.Builder spec = new DataSpec.Builder().setUri(Uri.parse(url)).setPosition(position).setLength(length);
        // A single file is fetched by its stable identity (both the download cache and the transfer engine go by it)
        if (!media.isHls() && media.key != null) spec.setKey(media.key);
        return spec.build();
    }

    private static FetchedPlaylist readAll(Session s, String url) throws IOException {
        DataSource source = s.backend.openMedia(s, url);
        try {
            source.open(new DataSpec(Uri.parse(url)));
            Uri opened = source.getUri();
            String effectiveUrl = opened != null ? opened.toString() : url;
            byte[] body = Http.readAll(source, null, 0, MAX_PLAYLIST);
            if (body.length > MAX_PLAYLIST) throw new IOException("the playlist is too large");
            return new FetchedPlaylist(body, effectiveUrl);
        } finally {
            source.close();
        }
    }

    /** Extracts the complete entity length after {@code /} from an upstream {@code Content-Range} header, or {@link C#LENGTH_UNSET}. */
    private static long totalFromContentRange(Map<String, List<String>> headers) {
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() == null || !e.getKey().equalsIgnoreCase("content-range") || e.getValue().isEmpty()) continue;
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

    private static boolean isRangeNotSatisfiable(IOException error) {
        DataSourceException dse = Http.findCause(error, DataSourceException.class);
        if (dse != null && dse.reason == PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE) return true;
        HttpDataSource.InvalidResponseCodeException http = Http.findCause(error, HttpDataSource.InvalidResponseCodeException.class);
        return http != null && http.responseCode == 416;
    }

    private static long totalFromRangeError(IOException error, long fallback) {
        HttpDataSource.InvalidResponseCodeException http = Http.findCause(error, HttpDataSource.InvalidResponseCodeException.class);
        if (http != null && http.headerFields != null) {
            long fromHeader = totalFromContentRange(http.headerFields);
            if (fromHeader >= 0) return fromHeader;
        }
        return fallback;
    }

    /**
     * Resolves a container-accurate {@code Content-Type}: prefers a specific upstream header, then inspects upstream
     * {@code Content-Disposition} filename, then {@code url} path, {@code url} query parameters
     * ({@code response-content-disposition} / {@code filename}), and {@code key} extensions (required on
     * {@code SimpleCache} hits where upstream headers are empty), defaulting disguised/extensionless HLS segments to
     * {@code video/mp2t} and extensionless single files to {@code video/mp4}.
     */
    static String contentType(
            String url, String key, boolean hlsSession, String segment, Map<String, List<String>> headers) {
        if ("s.key".equals(segment)) return "application/octet-stream";
        String fromHeader = headerContentType(headers);
        if (fromHeader != null) {
            String lower = fromHeader.toLowerCase(Locale.ROOT);
            boolean generic = lower.startsWith("application/octet-stream");
            boolean disguisedHls = hlsSession && (lower.startsWith("image/") || lower.startsWith("text/html"));
            if (!generic && !disguisedHls) return fromHeader;
        }
        String fromDisposition = mimeFromContentDisposition(headers);
        if (fromDisposition != null) return fromDisposition;
        String fromUrl = mimeFromPath(url);
        if (fromUrl != null) return fromUrl;
        String fromQuery = mimeFromQuery(url);
        if (fromQuery != null) return fromQuery;
        String fromKey = mimeFromPath(key);
        if (fromKey != null) return fromKey;
        return hlsSession ? "video/mp2t" : "video/mp4";
    }

    private static String headerContentType(Map<String, List<String>> headers) {
        return firstHeader(headers, "content-type");
    }

    private static String firstHeader(Map<String, List<String>> headers, String target) {
        if (headers == null) return null;
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(target) && e.getValue() != null && !e.getValue().isEmpty()) {
                String value = e.getValue().get(0);
                if (value != null && !value.trim().isEmpty()) return value.trim();
            }
        }
        return null;
    }

    private static String mimeFromContentDisposition(Map<String, List<String>> headers) {
        String disposition = firstHeader(headers, "content-disposition");
        if (disposition == null) return null;
        String filename = filenameFromDisposition(disposition);
        return filename != null ? mimeFromPath(filename) : null;
    }

    private static String mimeFromQuery(String url) {
        if (url == null || url.isEmpty()) return null;
        int q = url.indexOf('?');
        if (q < 0) return null;
        int hash = url.indexOf('#', q + 1);
        String query = hash >= 0 ? url.substring(q + 1, hash) : url.substring(q + 1);
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq <= 0) continue;
            String key = percentDecode(pair.substring(0, eq).replace('+', ' ')).toLowerCase(Locale.ROOT);
            String value = percentDecode(pair.substring(eq + 1).replace('+', ' '));
            if (key.equals("response-content-disposition") || key.equals("content-disposition")) {
                String name = filenameFromDisposition(value);
                String mime = mimeFromPath(name);
                if (mime != null) return mime;
            } else if (key.equals("filename") || key.equals("file") || key.equals("name")) {
                String mime = mimeFromPath(value);
                if (mime != null) return mime;
            }
        }
        return null;
    }

    private static String filenameFromDisposition(String value) {
        if (value == null || value.isEmpty()) return null;
        String fallback = null;
        for (String part : value.split(";")) {
            String trimmed = part.trim();
            int eq = trimmed.indexOf('=');
            if (eq <= 0) continue;
            String param = trimmed.substring(0, eq).trim().toLowerCase(Locale.ROOT);
            String rhs = trimmed.substring(eq + 1).trim();
            if (param.equals("filename*")) {
                String unquoted = stripQuotes(rhs);
                int sep = unquoted.indexOf("''");
                String encoded = sep >= 0 ? unquoted.substring(sep + 2) : unquoted;
                String decoded = percentDecode(encoded).trim();
                if (!decoded.isEmpty()) return decoded;
            } else if (param.equals("filename") && fallback == null) {
                String unquoted = stripQuotes(rhs).trim();
                if (!unquoted.isEmpty()) fallback = percentDecode(unquoted);
            }
        }
        return fallback;
    }

    private static String stripQuotes(String s) {
        if (s.length() >= 2 && ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'")))) {
            return s.substring(1, s.length() - 1);
        }
        return s;
    }

    private static String percentDecode(String s) {
        if (s == null || s.indexOf('%') < 0) return s == null ? "" : s;
        ByteArrayOutputStream out = new ByteArrayOutputStream(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '%' && i + 2 < s.length()) {
                int hi = Character.digit(s.charAt(i + 1), 16);
                int lo = Character.digit(s.charAt(i + 2), 16);
                if (hi >= 0 && lo >= 0) {
                    out.write((hi << 4) | lo);
                    i += 2;
                    continue;
                }
            }
            byte[] utf = String.valueOf(c).getBytes(StandardCharsets.UTF_8);
            out.write(utf, 0, utf.length);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    static String mimeFromPath(String input) {
        if (input == null || input.isEmpty()) return null;
        String path = input.trim().split("[?#]", 2)[0];
        if (path.isEmpty()) return null;
        int slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
        String name = slash >= 0 ? path.substring(slash + 1) : path;
        int dot = name.lastIndexOf('.');
        if (dot <= 0 || dot == name.length() - 1) return null;
        switch (name.substring(dot + 1).toLowerCase(Locale.ROOT)) {
            case "mp4":
            case "m4v":
            case "m4s":
                return "video/mp4";
            case "mkv":
                return "video/x-matroska";
            case "webm":
                return "video/webm";
            case "ts":
            case "m2ts":
            case "mts":
                return "video/mp2t";
            case "mov":
                return "video/quicktime";
            case "flv":
            case "f4v":
                return "video/x-flv";
            case "avi":
                return "video/x-msvideo";
            case "wmv":
                return "video/x-ms-wmv";
            case "asf":
                return "video/x-ms-asf";
            case "mpg":
            case "mpeg":
            case "vob":
                return "video/mpeg";
            case "3gp":
                return "video/3gpp";
            case "m3u8":
                return "application/vnd.apple.mpegurl";
            case "aac":
                return "audio/aac";
            case "m4a":
                return "audio/mp4";
            case "srt":
                return "text/srt";
            case "vtt":
                return "text/vtt";
            case "ass":
            case "ssa":
                return "text/x-ssa";
            case "smi":
            case "sami":
                return "application/x-sami";
            case "ttml":
            case "dfxp":
                return "application/ttml+xml";
            case "lrc":
                return "text/x-lrc";
            case "key":
                return "application/octet-stream";
            default:
                return null;
        }
    }

    private static void status416(OutputStream out, long total) throws IOException {
        String contentRange = total >= 0 ? "Content-Range: bytes */" + total + "\r\n" : "Content-Range: bytes */*\r\n";
        out.write(("HTTP/1.1 416 Range Not Satisfiable\r\n"
                + contentRange
                + "Content-Length: 0\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n")
                .getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    private static void status(OutputStream out, int code, String reason) throws IOException {
        out.write(("HTTP/1.1 " + code + " " + reason + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    /** Package-private wrapper so {@link LocalMediaProxy} shares the exact Rust HLS rewriter &amp; ad stripper. */
    static byte[] rewritePlaylist(String url, byte[] bytes, String base, boolean relay) {
        return nativeRewrite(url, bytes, base, relay);
    }

    /**
     * Implemented in Rust (ntv-player's android.rs → cast::rewrite): rewrites raw UTF-8 playlist bytes for the TV.
     * Returns `[u32 BE playlist_len][playlist UTF-8][route + ' ' + target1]\0[...]` in one JNI array; null on failure.
     */
    private static native byte[] nativeRewrite(String url, byte[] bytes, String base, boolean relay);

    /**
     * Implemented in Rust (ntv-player's android.rs → cast::subtitle): decompresses gzip, normalizes legacy CJK
     * encodings to UTF-8, and transcodes SRT/ASS/SSA/VTT/LRC/SMI/TTML into clean UTF-8 `.srt` bytes; null on failure/bitmap.
     */
    private static native byte[] nativePrepareSubtitle(String format, String url, String contentType, byte[] bytes);
}
