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
import org.json.JSONObject;

/**
 * The casting proxy: a local HTTP/1.1 service on the phone from which the TV fetches playlists and relayed segments.
 *
 * <ul>
 *   <li>{@code GET /session/m.m3u8?u=url} (or {@code /m?u=url}): fetches the original playlist (checking the download cache first),
 *       preserves its post-redirect URI ({@code exo_redir} / HTTP 30x) as the rewrite base, rewrites it in Rust via a single packed
 *       {@code byte[]} JNI transfer, and caches rewritten VOD playlists ({@code #EXT-X-ENDLIST}) so TV {@code HEAD}+{@code GET} and seeks are instant;
 *   <li>{@code GET /session/s.<ext>?u=url} (or {@code /s?u=url}): relays a segment or single file with RFC 9110 Range clamping, exact
 *       {@code Content-Range} complete length, {@code 416 Range Not Satisfiable}, container MIME &amp; DLNA headers, HTTP/1.1 keep-alive,
 *       {@code TCP_NODELAY}, 256 KiB socket send buffers and 128 KiB relay buffers;
 *   <li>Only URLs the proxy itself handed out are allowed (session allow list); every other URL gets a 403.
 * </ul>
 */
public final class CastProxy {
    private static final String TAG = "ntv.cast";
    private static final int RELAY_BUFFER = 128 * 1024;
    private static final int SEND_BUFFER = 256 * 1024;
    /** The size limit of a playlist (bytes). */
    private static final int MAX_PLAYLIST = 8 * 1024 * 1024;
    /** A session allows at most this many URLs (stops runaway live playlists). */
    private static final int MAX_ALLOWED = 50_000;
    private static final int MAX_CACHED_PLAYLISTS = 16;
    private static final int MAX_CACHED_LENGTHS = 256;
    private static final String DLNA_TRANSFER_MODE = "transferMode.dlna.org: Streaming\r\n";
    private static final String DLNA_CONTENT_FEATURES =
            "contentFeatures.dlna.org: DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000\r\n";

    private static final SecureRandom RANDOM = new SecureRandom();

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

    private static final class Session {
        final String id;
        final Media media;
        final boolean relay;
        /** Allowed "route url" entries handed out in playlists (read/written concurrently by workers). */
        final Set<String> allowed = ConcurrentHashMap.newKeySet();
        /** Cached rewritten VOD playlists keyed by `base + '\n' + url`. */
        final Map<String, byte[]> playlists = new ConcurrentHashMap<>();
        /** Cached total byte lengths keyed by cache key (avoids repeated offset-0 opens on Range probes). */
        final Map<String, Long> lengths = new ConcurrentHashMap<>();

        Session(String id, Media media, boolean relay, String first) {
            this.id = id;
            this.media = media;
            this.relay = relay;
            allowed.add(first);
        }

        /** What is used to fetch `url`: this episode itself follows its transfer settings while playlist segments/keys only carry headers. */
        Media mediaFor(String url) {
            return url.equals(media.url) ? media : new Media(url, media.headers, null, 1, false, 0);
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
     * Opens a session: {@code {"ip","media":{...},"relay","route"}}, media being this episode ({@link Media}) and route with its URL the first URL handed to the TV;
     * it returns the session prefix {@code http://ip:port/session}, starting the service first when needed.
     */
    public static String open(String json) throws Exception {
        JSONObject args = new JSONObject(json);
        Media media = Media.of(args.getJSONObject("media"));
        if (media == null) throw new IllegalArgumentException("casting needs an address");
        String first = args.getString("route") + " " + media.url;
        synchronized (LOCK) {
            if (server == null || server.isClosed()) start();
            byte[] random = new byte[12];
            RANDOM.nextBytes(random);
            String id = Http.hex(random);
            session = new Session(id, media, args.optBoolean("relay"), first);
            return "http://" + args.getString("ip") + ":" + server.getLocalPort() + "/" + id;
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
                String target = request.getQueryParameter("u");
                if (s == null || path.size() != 2 || !path.get(0).equals(s.id) || target == null) {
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
                String base = "http://" + (host != null ? host : c.getLocalAddress().getHostAddress() + ":" + c.getLocalPort()) + "/" + s.id;
                boolean keepAlive = route.equals("m")
                        ? playlist(out, s, target, base, head, !clientClose)
                        : relay(out, s, target, segment, range, head, !clientClose);
                if (!keepAlive) return;
            }
        } catch (IOException e) {
            // The TV dropping out midway is common (a seek, a stop, keep-alive timeout)
        } catch (RuntimeException e) {
            Log.w(TAG, "the casting proxy failed", e);
        }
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
                byte[] packed = nativeRewrite(fetched.effectiveUrl, original, base, s.relay);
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
        String headers = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: application/vnd.apple.mpegurl\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + DLNA_TRANSFER_MODE
                + "Access-Control-Allow-Origin: *\r\n"
                + "Cache-Control: no-cache\r\n"
                + "Connection: " + (keepAlive ? "keep-alive" : "close") + "\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.ISO_8859_1));
        if (!head) out.write(body);
        out.flush();
        return keepAlive;
    }

    /** Relays a segment or file, serving one RFC 9110 byte range ({@link ByteRange}) with HTTP/1.1 keep-alive when length is known. */
    private static boolean relay(OutputStream out, Session s, String url, String segment, String header, boolean head, boolean allowKeepAlive)
            throws IOException {
        Media media = s.mediaFor(url);
        Context context = NtvInit.context();
        String key = cacheKey(media, url);
        DataSource source = Http.cachedReadOnly(context, media).createDataSource();
        try {
            ByteRange range = ByteRange.parse(header);
            Long cached = s.lengths.get(key);
            long total = cached == null ? C.LENGTH_UNSET : cached;
            if (total == C.LENGTH_UNSET) {
                long metaLen = ContentMetadata.getContentLength(Downloads.cache(context).getContentMetadata(key));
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
            StringBuilder h = new StringBuilder(320);
            h.append(range != null ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            h.append("Content-Type: ").append(contentType(url, media.key, s.media.isHls(), segment, source.getResponseHeaders())).append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
            h.append(DLNA_TRANSFER_MODE);
            h.append(DLNA_CONTENT_FEATURES);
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
        DataSource source = Http.cachedReadOnly(NtvInit.context(), s.mediaFor(url)).createDataSource();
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
     * Resolves a container-accurate {@code Content-Type}: prefers a specific upstream header, then inspects both
     * {@code url} and {@code key} extensions (required on {@code SimpleCache} hits where upstream headers are empty),
     * defaulting disguised/extensionless HLS segments to {@code video/mp2t} and extensionless single files to {@code video/mp4}.
     */
    private static String contentType(
            String url, String key, boolean hlsSession, String segment, Map<String, List<String>> headers) {
        if ("s.key".equals(segment)) return "application/octet-stream";
        String fromHeader = headerContentType(headers);
        if (fromHeader != null) {
            String lower = fromHeader.toLowerCase(Locale.ROOT);
            boolean generic = lower.startsWith("application/octet-stream");
            boolean disguisedHls = hlsSession && (lower.startsWith("image/") || lower.startsWith("text/html"));
            if (!generic && !disguisedHls) return fromHeader;
        }
        String fromUrl = mimeFromPath(url);
        if (fromUrl != null) return fromUrl;
        String fromKey = mimeFromPath(key);
        if (fromKey != null) return fromKey;
        return hlsSession ? "video/mp2t" : "video/mp4";
    }

    private static String headerContentType(Map<String, List<String>> headers) {
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase("content-type") && !e.getValue().isEmpty()) {
                String value = e.getValue().get(0);
                if (value != null && !value.trim().isEmpty()) return value.trim();
            }
        }
        return null;
    }

    private static String mimeFromPath(String input) {
        if (input == null || input.isEmpty()) return null;
        String path = Uri.parse(input).getPath();
        if (path == null || path.isEmpty()) return null;
        int slash = path.lastIndexOf('/');
        String name = slash >= 0 ? path.substring(slash + 1) : path;
        int dot = name.lastIndexOf('.');
        if (dot < 0 || dot == name.length() - 1) return null;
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
            case "vtt":
                return "text/vtt";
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
}
