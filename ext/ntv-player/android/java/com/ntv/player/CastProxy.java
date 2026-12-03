package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.util.Log;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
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
 * The casting proxy: a small HTTP service on the phone from which the TV fetches the playlist (and segments when needed).
 *
 * <ul>
 *   <li>{@code GET /session/m?u=url}: fetches the original playlist (with the headers, checking the download cache first) and hands it to the TV after Rust rewrites it ({@code cast::rewrite}: ad stripping,
 *       sub-playlists turned into proxy URLs and segments into absolute or proxy URLs);
 *   <li>{@code GET /session/s?u=url}: relays a segment (or an MP4) with Range support;
 *   <li>There is only one session at a time (one TV at a time); the session id is random so other devices cannot guess it;
 *   <li>Only URLs the proxy itself handed out are allowed: this episode's own, plus the sub-playlists written into the rewritten playlists and the relayed segments (the session's allow list);
 *       every other URL gets a 403. A device that learns the session URL (including one posing as the TV) cannot use the phone, with this episode's headers (cloud drive credentials and so on), to reach anywhere else.
 * </ul>
 *
 * The upstream is the same data source as the player's ({@link Http#cachedReadOnly}): a downloaded episode is read straight from the local cache and relaying this episode itself (a single file) follows its
 * {@link Media}, so the cache identity, the concurrent ranges and the renewal all match local playback (when the TV changes connections often, the blocks already fetched in the transfer engine are reused). Rust calls
 * {@link #open}, {@link #close} and {@link #multicast} over JNI (from any thread).
 */
public final class CastProxy {
    private static final String TAG = "ntv.cast";
    private static final int BUFFER = 64 * 1024;
    /** The size limit of a playlist (bytes). */
    private static final int MAX_PLAYLIST = 8 * 1024 * 1024;
    /** A session allows at most this many URLs: four hours of two-second segments is only seven thousand odd, so this only stops a runaway live playlist. */
    private static final int MAX_ALLOWED = 50_000;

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

        Session(String id, Media media, boolean relay, String first) {
            this.id = id;
            this.media = media;
            this.relay = relay;
            allowed.add(first);
        }

        boolean allows(String route, String url) {
            return allowed.contains(route + " " + url);
        }

        /** Allows the proxy URLs written into a rewritten playlist (the "path original URL" pairs {@link #nativeRewrite} hands back). */
        void allow(String entry) {
            if (allowed.size() < MAX_ALLOWED) allowed.add(entry);
        }

        /** What is used to fetch `url`: this episode itself follows its transfer settings while a playlist's segments and keys only carry the headers. */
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
            new SecureRandom().nextBytes(random);
            StringBuilder id = new StringBuilder();
            for (byte b : random) id.append(String.format(Locale.ROOT, "%02x", b));
            session = new Session(id.toString(), media, args.optBoolean("relay"), first);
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

    private static void serve(Socket client) {
        try (Socket c = client) {
            c.setSoTimeout(30_000);
            BufferedReader in = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.ISO_8859_1));
            String requestLine = in.readLine();
            if (requestLine == null) return;
            String[] parts = requestLine.split(" ");
            String host = null;
            String range = null;
            for (String line; (line = in.readLine()) != null && !line.isEmpty(); ) {
                int colon = line.indexOf(':');
                if (colon <= 0) continue;
                String name = line.substring(0, colon).trim();
                String value = line.substring(colon + 1).trim();
                if (name.equalsIgnoreCase("host")) host = value;
                else if (name.equalsIgnoreCase("range")) range = value;
            }
            OutputStream out = c.getOutputStream();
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
            if (route.equals("m")) playlist(out, s, target, base, head);
            else relay(out, s, target, range, head);
        } catch (IOException e) {
            // The TV dropping out midway is common (a seek, a stop)
        } catch (RuntimeException e) {
            Log.w(TAG, "the casting proxy failed", e);
        }
    }

    /** A playlist: fetched whole and handed out rewritten, with the proxy URLs written into it added to the session's allow list. */
    private static void playlist(OutputStream out, Session s, String url, String base, boolean head) throws IOException {
        byte[] body;
        try {
            byte[] original = readAll(s, url);
            String text = new String(original, StandardCharsets.UTF_8);
            String[] rewritten = nativeRewrite(url, text, base, s.relay);
            if (rewritten != null && rewritten.length > 0) {
                for (int i = 1; i < rewritten.length; i++) s.allow(rewritten[i]);
                text = rewritten[0];
            }
            body = text.getBytes(StandardCharsets.UTF_8);
        } catch (IOException e) {
            Log.w(TAG, "fetching the playlist failed: " + url, e);
            status(out, 502, "Bad Gateway");
            return;
        }
        String headers = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: application/vnd.apple.mpegurl\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Cache-Control: no-cache\r\n"
                + "Connection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.ISO_8859_1));
        if (!head) out.write(body);
        out.flush();
    }

    /**
     * Relaying a segment or a whole file, serving one byte range of a {@code Range} header ({@link ByteRange}). The last n bytes are placed
     * by the file's size, which opening it from the start gives (the answer's Content-Range names that size); a header the proxy does not
     * serve gets the whole file with 200.
     */
    private static void relay(OutputStream out, Session s, String url, String header, boolean head) throws IOException {
        Media media = s.mediaFor(url);
        DataSource source = Http.cachedReadOnly(NtvInit.context(), media).createDataSource();
        try {
            ByteRange range = ByteRange.parse(header);
            long total = C.LENGTH_UNSET;
            long size;
            try {
                if (range != null && range.suffix > 0) {
                    total = source.open(spec(media, url, 0, C.LENGTH_UNSET));
                    source.close();
                    range = range.in(total);
                }
                size = source.open(range == null ? spec(media, url, 0, C.LENGTH_UNSET) : spec(media, url, range.first, range.length()));
            } catch (IOException e) {
                Log.w(TAG, "fetching a segment failed: " + url, e);
                status(out, 502, "Bad Gateway");
                return;
            }
            StringBuilder h = new StringBuilder(range != null ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            h.append("Content-Type: ").append(contentType(url, source.getResponseHeaders())).append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
            if (size != C.LENGTH_UNSET) {
                h.append("Content-Length: ").append(size).append("\r\n");
                if (range != null) {
                    h.append("Content-Range: bytes ").append(range.first).append('-').append(range.first + size - 1).append('/')
                            .append(total != C.LENGTH_UNSET ? Long.toString(total) : "*").append("\r\n");
                }
            }
            h.append("Access-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n");
            out.write(h.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (!head) {
                byte[] buffer = new byte[BUFFER];
                for (int n; (n = source.read(buffer, 0, buffer.length)) != C.RESULT_END_OF_INPUT; ) out.write(buffer, 0, n);
            }
            out.flush();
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
            ByteArrayOutputStream body = new ByteArrayOutputStream();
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
     * Implemented in Rust (ntv-player's android.rs → cast::rewrite): rewrites the playlist for the TV. The first item is the rewritten playlist
     * and the rest are the proxy URLs written into it ("path original URL"); null on failure.
     */
    private static native String[] nativeRewrite(String url, String text, String base, boolean relay);
}
