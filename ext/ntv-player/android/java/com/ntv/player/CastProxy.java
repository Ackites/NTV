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
 * </ul>
 *
 * {@link #open}, {@link #close} and {@link #multicast} over JNI (from any thread).
 */
public final class CastProxy {
    private static final String TAG = "ntv.cast";
    private static final int BUFFER = 64 * 1024;
    /** The size limit of a playlist (bytes). */
    private static final int MAX_PLAYLIST = 8 * 1024 * 1024;

    private static final Object LOCK = new Object();
    private static ServerSocket server;
    private static ExecutorService pool;
    private static WifiManager.MulticastLock multicastLock;
    private static volatile Session session;

    private static final class Session {
        final String id;
        final Map<String, String> headers;
        final boolean relay;

        Session(String id, Map<String, String> headers, boolean relay) {
            this.id = id;
            this.headers = headers;
            this.relay = relay;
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

    public static String open(String json) throws Exception {
        JSONObject args = new JSONObject(json);
        synchronized (LOCK) {
            if (server == null || server.isClosed()) start();
            byte[] random = new byte[12];
            new SecureRandom().nextBytes(random);
            StringBuilder id = new StringBuilder();
            for (byte b : random) id.append(String.format(Locale.ROOT, "%02x", b));
            session = new Session(id.toString(), Http.headers(args.optJSONObject("headers")), args.optBoolean("relay"));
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
                    Log.w(TAG, "投屏代理收不了新连接", e);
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
            String base = "http://" + (host != null ? host : c.getLocalAddress().getHostAddress() + ":" + c.getLocalPort()) + "/" + s.id;
            if (path.get(1).equals("m")) playlist(out, s, target, base, head);
            else if (path.get(1).equals("s")) relay(out, s, target, range, head);
            else status(out, 404, "Not Found");
        } catch (IOException e) {
            // The TV dropping out midway is common (a seek, a stop)
        } catch (RuntimeException e) {
            Log.w(TAG, "投屏代理出错", e);
        }
    }

    private static void playlist(OutputStream out, Session s, String url, String base, boolean head) throws IOException {
        byte[] body;
        try {
            byte[] original = readAll(s, url);
            String text = new String(original, StandardCharsets.UTF_8);
            String rewritten = nativeRewrite(url, text, base, s.relay);
            body = (rewritten != null ? rewritten : text).getBytes(StandardCharsets.UTF_8);
        } catch (IOException e) {
            Log.w(TAG, "取播放列表失败：" + url, e);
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

    /** Relaying a segment or a whole file, supporting {@code Range: bytes=start-end} (the end optional). */
    private static void relay(OutputStream out, Session s, String url, String range, boolean head) throws IOException {
        long start = 0;
        long length = C.LENGTH_UNSET;
        if (range != null && range.startsWith("bytes=")) {
            String[] r = range.substring(6).split("-", 2);
            try {
                start = Long.parseLong(r[0].trim());
                if (r.length > 1 && !r[1].trim().isEmpty()) length = Long.parseLong(r[1].trim()) - start + 1;
            } catch (NumberFormatException ignored) {
                start = 0;
            }
        }
        DataSource source = Http.cachedReadOnly(NtvInit.context(), s.headers).createDataSource();
        try {
            long size;
            try {
                size = source.open(new DataSpec.Builder().setUri(Uri.parse(url)).setPosition(start).setLength(length).build());
            } catch (IOException e) {
                Log.w(TAG, "取分片失败：" + url, e);
                status(out, 502, "Bad Gateway");
                return;
            }
            boolean partial = range != null;
            StringBuilder h = new StringBuilder(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            h.append("Content-Type: ").append(contentType(url, source.getResponseHeaders())).append("\r\n");
            h.append("Accept-Ranges: bytes\r\n");
            if (size != C.LENGTH_UNSET) {
                h.append("Content-Length: ").append(size).append("\r\n");
                if (partial) h.append("Content-Range: bytes ").append(start).append('-').append(start + size - 1).append("/*\r\n");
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

    private static byte[] readAll(Session s, String url) throws IOException {
        DataSource source = Http.cachedReadOnly(NtvInit.context(), s.headers).createDataSource();
        try {
            source.open(new DataSpec(Uri.parse(url)));
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            for (int n; (n = source.read(buffer, 0, buffer.length)) != C.RESULT_END_OF_INPUT; ) {
                body.write(buffer, 0, n);
                if (body.size() > MAX_PLAYLIST) throw new IOException("播放列表太大");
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

    private static native String nativeRewrite(String url, String text, String base, boolean relay);
}
