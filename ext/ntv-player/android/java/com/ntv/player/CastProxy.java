package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.util.Log;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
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
import java.util.ArrayDeque;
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
 *   <li>{@code GET /session/m?u=url}: fetches the original playlist (checking the download cache first), rewrites it in Rust via a single packed
 *       {@code byte[]} JNI transfer, and caches rewritten VOD playlists ({@code #EXT-X-ENDLIST}) so TV {@code HEAD}+{@code GET} and seeks are instant;
 *   <li>{@code GET /session/s?u=url}: relays a segment or single file with Range support, HTTP/1.1 keep-alive, {@code TCP_NODELAY},
 *       256 KiB socket send buffers and pooled 128 KiB relay buffers;
 *   <li>Only URLs the proxy itself handed out are allowed (session allow list); every other URL gets a 403.
 * </ul>
 */
public final class CastProxy {
    private static final String TAG = "ntv.cast";
    private static final int RELAY_BUFFER = 128 * 1024;
    private static final int MAX_POOLED_BUFFERS = 8;
    private static final int SEND_BUFFER = 256 * 1024;
    /** The size limit of a playlist (bytes). */
    private static final int MAX_PLAYLIST = 8 * 1024 * 1024;
    /** A session allows at most this many URLs: four hours of two-second segments is only seven thousand odd, so this only stops a runaway live playlist. */
    private static final int MAX_ALLOWED = 50_000;
    private static final int MAX_CACHED_PLAYLISTS = 16;

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final ArrayDeque<byte[]> BUFFER_POOL = new ArrayDeque<>();

    private static final Object LOCK = new Object();
    private static ServerSocket server;
    private static ExecutorService pool;
    private static WifiManager.MulticastLock multicastLock;
    /** The current session: the id, this episode, whether segments are relayed and the allowed URLs. */
    private static volatile Session session;

    private static final class Session {
        final String id;
        final Media media;
        final boolean relay;
        /** The allowed URLs written as "path original URL" ({@code m https://...}), which is what the TV fetches from the playlist. Worker threads read and write it concurrently. */
        private final Set<String> allowed = ConcurrentHashMap.newKeySet();
        /** Cached rewritten VOD playlists keyed by `base + '\n' + url` so TV HEAD+GET and re-fetches skip upstream fetch + JNI. */
        private final Map<String, byte[]> playlists = new ConcurrentHashMap<>();
        /** Cached total byte lengths for relayed URLs, avoiding repeated offset-0 opens on suffix-range (`bytes=-N`) probes. */
        private final Map<String, Long> lengths = new ConcurrentHashMap<>();

        Session(String id, Media media, boolean relay, String first) {
            this.id = id;
            this.media = media;
            this.relay = relay;
            allowed.add(first);
        }

        boolean allows(String route, String url) {
            return allowed.contains(route + " " + url);
        }

        /** Allows the proxy URLs written into a rewritten playlist ("path original URL"). */
        void allow(String entry) {
            if (allowed.size() < MAX_ALLOWED) allowed.add(entry);
        }

        byte[] cachedPlaylist(String key) {
            return playlists.get(key);
        }

        void cachePlaylist(String key, byte[] body) {
            if (playlists.size() < MAX_CACHED_PLAYLISTS) playlists.put(key, body);
        }

        long cachedLength(String url) {
            Long len = lengths.get(url);
            return len == null ? C.LENGTH_UNSET : len;
        }

        void recordLength(String url, long total) {
            if (total > 0 && lengths.size() < 64) lengths.put(url, total);
        }

        /** What is used to fetch `url`: this episode itself follows its transfer settings while a playlist's segments and keys only carry the headers. */
        Media mediaFor(String url) {
            return url.equals(media.url) ? media : new Media(url, media.headers, null, 1, false, 0);
        }
    }

    private CastProxy() {}

    private static byte[] acquireBuffer() {
        synchronized (BUFFER_POOL) {
            byte[] buf = BUFFER_POOL.pollFirst();
            return buf != null ? buf : new byte[RELAY_BUFFER];
        }
    }

    private static void releaseBuffer(byte[] buf) {
        synchronized (BUFFER_POOL) {
            if (BUFFER_POOL.size() < MAX_POOLED_BUFFERS) BUFFER_POOL.addFirst(buf);
        }
    }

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
            char[] hex = new char[24];
            final char[] digits = "0123456789abcdef".toCharArray();
            for (int i = 0; i < random.length; i++) {
                int v = random[i] & 0xFF;
                hex[i * 2] = digits[v >>> 4];
                hex[i * 2 + 1] = digits[v & 0x0F];
            }
            String id = new String(hex);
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
        synchronized (BUFFER_POOL) {
            BUFFER_POOL.clear();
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
                boolean head = parts[0].equals("HEAD");
                Uri request = Uri.parse("http://x" + parts[1]);
                List<String> path = request.getPathSegments();
                Session s = session;
                String target = request.getQueryParameter("u");
                if (s == null || path.size() != 2 || !path.get(0).equals(s.id) || target == null) {
                    status(out, 404, "Not Found");
                    return;
                }
                String route = path.get(1);
                if (!route.equals("m") && !route.equals("s")) {
                    status(out, 404, "Not Found");
                    return;
                }
                if (!s.allows(route, target)) {
                    Log.w(TAG, "refused an address the proxy did not hand out: " + route + " " + target);
                    status(out, 403, "Forbidden");
                    return;
                }
                String base = "http://" + (host != null ? host : c.getLocalAddress().getHostAddress() + ":" + c.getLocalPort()) + "/" + s.id;
                boolean keepAlive;
                if (route.equals("m")) keepAlive = playlist(out, s, target, base, head, !clientClose);
                else keepAlive = relay(out, s, target, range, head, !clientClose);
                if (!keepAlive) return;
            }
        } catch (IOException e) {
            // The TV dropping out midway is common (a seek, a stop, keep-alive timeout)
        } catch (RuntimeException e) {
            Log.w(TAG, "the casting proxy failed", e);
        }
    }

    /** Reads one CRLF/LF-terminated ASCII header line directly from the buffered stream (without creating a Reader). */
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
        byte[] body = s.cachedPlaylist(cacheKey);
        if (body == null) {
            try {
                byte[] original = readAll(s, url);
                byte[] packed = nativeRewrite(url, original, base, s.relay);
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
                                if (i > start) s.allow(new String(packed, start, i - start, StandardCharsets.UTF_8));
                                start = i + 1;
                            }
                        }
                    } else {
                        body = original;
                    }
                } else {
                    body = original;
                }
                if (AdFilter.hasEndlist(body)) s.cachePlaylist(cacheKey, body);
            } catch (IOException e) {
                Log.w(TAG, "fetching the playlist failed: " + url, e);
                status(out, 502, "Bad Gateway");
                return false;
            }
        }
        String headers = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: application/vnd.apple.mpegurl\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Cache-Control: no-cache\r\n"
                + "Connection: " + (keepAlive ? "keep-alive" : "close") + "\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.ISO_8859_1));
        if (!head) out.write(body);
        out.flush();
        return keepAlive;
    }

    /**
     * Relaying a segment or a whole file, serving one byte range of a {@code Range} header ({@link ByteRange}).
     * Uses HTTP/1.1 keep-alive whenever Content-Length is known and streams through a pooled 128 KiB buffer.
     */
    private static boolean relay(OutputStream out, Session s, String url, String header, boolean head, boolean allowKeepAlive)
            throws IOException {
        Media media = s.mediaFor(url);
        DataSource source = Http.cachedReadOnly(NtvInit.context(), media).createDataSource();
        try {
            ByteRange range = ByteRange.parse(header);
            long total = s.cachedLength(url);
            long size;
            try {
                if (range != null && range.suffix > 0) {
                    if (total == C.LENGTH_UNSET) {
                        total = source.open(spec(media, url, 0, C.LENGTH_UNSET));
                        source.close();
                        s.recordLength(url, total);
                    }
                    range = range.in(total);
                }
                size = source.open(range == null ? spec(media, url, 0, C.LENGTH_UNSET) : spec(media, url, range.first, range.length()));
                if (range == null && size != C.LENGTH_UNSET) {
                    total = size;
                    s.recordLength(url, size);
                }
            } catch (IOException e) {
                Log.w(TAG, "fetching a segment failed: " + url, e);
                status(out, 502, "Bad Gateway");
                return false;
            }
            boolean keepAlive = allowKeepAlive && size != C.LENGTH_UNSET;
            StringBuilder h = new StringBuilder(256);
            h.append(range != null ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            h.append("Content-Type: ").append(contentType(url, source.getResponseHeaders())).append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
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
                byte[] buffer = acquireBuffer();
                try {
                    long sent = 0;
                    for (int n; (n = source.read(buffer, 0, buffer.length)) != C.RESULT_END_OF_INPUT; ) {
                        out.write(buffer, 0, n);
                        sent += n;
                    }
                    // If upstream ended early before declared Content-Length, drop keep-alive so the TV sees EOF cleanly
                    if (keepAlive && sent != size) keepAlive = false;
                } finally {
                    releaseBuffer(buffer);
                }
            }
            out.flush();
            return keepAlive;
        } finally {
            source.close();
        }
    }

    /** What to open of {@code url}: {@code length} bytes from {@code position} ({@link C#LENGTH_UNSET}: to the end). */
    private static DataSpec spec(Media media, String url, long position, long length) {
        DataSpec.Builder spec = new DataSpec.Builder().setUri(Uri.parse(url)).setPosition(position).setLength(length);
        // A single file is fetched by its stable identity (both the download cache and the transfer engine go by it)
        if (!media.isHls() && media.key != null) spec.setKey(media.key);
        return spec.build();
    }

    private static byte[] readAll(Session s, String url) throws IOException {
        DataSource source = Http.cachedReadOnly(NtvInit.context(), s.mediaFor(url)).createDataSource();
        try {
            source.open(new DataSpec(Uri.parse(url)));
            ByteArrayOutputStream body = new ByteArrayOutputStream(32 * 1024);
            byte[] buffer = new byte[16 * 1024];
            for (int n; (n = source.read(buffer, 0, buffer.length)) != C.RESULT_END_OF_INPUT; ) {
                body.write(buffer, 0, n);
                if (body.size() > MAX_PLAYLIST) throw new IOException("the playlist is too large");
            }
            return body.toByteArray();
        } finally {
            source.close();
        }
    }

    /** The upstream's Content-Type is used when given, otherwise guessed from the extension. */
    private static String contentType(String url, Map<String, List<String>> headers) {
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase("content-type") && !e.getValue().isEmpty()) {
                return e.getValue().get(0);
            }
        }
        String path = Uri.parse(url).getPath();
        path = path == null ? "" : path.toLowerCase(Locale.ROOT);
        if (path.endsWith(".ts")) return "video/mp2t";
        if (path.endsWith(".mp4") || path.endsWith(".m4s")) return "video/mp4";
        return "application/octet-stream";
    }

    private static void status(OutputStream out, int code, String reason) throws IOException {
        out.write(("HTTP/1.1 " + code + " " + reason + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }

    /**
     * Implemented in Rust (ntv-player's android.rs → cast::rewrite): rewrites raw UTF-8 playlist bytes for the TV.
     * Returns `[u32 BE playlist_len][playlist UTF-8][route + ' ' + target1]\0[...]` in one JNI array; null on failure.
     */
    private static native byte[] nativeRewrite(String url, byte[] bytes, String base, boolean relay);
}
