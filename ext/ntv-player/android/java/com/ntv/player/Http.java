package com.ntv.player;

import android.content.Context;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import com.ntv.player.transfer.TransferConfig;
import com.ntv.player.transfer.TransferHub;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import okhttp3.ConnectionPool;
import okhttp3.ConnectionSpec;
import okhttp3.HttpUrl;
import okhttp3.Interceptor;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The data source shared by playback, downloads and the casting proxy: HTTP with headers (OkHttp) plus a read-only wrapper that checks the download cache first.
 *
 * <p>When a redirect hops to another origin (a different scheme, host or port than the URL this request started from) the credential headers ({@link #CREDENTIALS}) are dropped:
 * a cloud drive's token never follows a redirect to a CDN or another site (Media3's own DefaultHttpDataSource carries every header on every hop,
 * hence OkHttp with a network interceptor handling it per hop). Same-origin redirects keep them and redirects between http and https are followed as usual.
 *
 * <p>When a single file needs several connections or renewal ({@link Media#transfers}) the network layer becomes the concurrent range transfer ({@link TransferDataSource}).
 */
final class Http {
    /** The connection and read timeouts (ms). */
    private static final int TIMEOUT_MS = 15_000;

    /** The read timeout of the update download (ms): a long single response from a CDN, not a playback read that has to fail fast. */
    private static final int UPDATE_TIMEOUT_MS = 60_000;

    /** The headers dropped when hopping to another origin: credentials only valid for the site the request started at. */
    private static final String[] CREDENTIALS = {"Authorization", "Cookie", "Proxy-Authorization"};

    /** The system User-Agent is used when none is given (as the old HttpURLConnection did, so sites do not see okhttp). */
    private static final String SYSTEM_AGENT = System.getProperty("http.agent");

    /**
     * Every request of playback, downloads and the casting proxy shares one client (and one connection pool). Old resource sites have old TLS setups, so a failed handshake with modern suites falls back to compatible ones,
     * about as tolerant as the system HttpURLConnection; plain http is allowed by the app's usesCleartextTraffic.
     */
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .connectTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .connectionPool(new ConnectionPool(16, 2, TimeUnit.MINUTES))
            .connectionSpecs(Arrays.asList(ConnectionSpec.MODERN_TLS, ConnectionSpec.COMPATIBLE_TLS, ConnectionSpec.CLEARTEXT))
            .addNetworkInterceptor(Http::dropCredentialsAcrossOrigins)
            .build();

    /**
     * The memory budget: a quarter of the app's Java heap limit, between 32 and 64 MiB.
     * It goes by the heap rather than the device's memory: on ART the memory of {@code ByteBuffer.allocateDirect} is in the Java heap too (the non-moving space)
     * and counts against the same limit (256 MiB on most phones regardless of their memory). The player's own buffers take another quarter ({@link #playerBufferBytes}),
     * half together, leaving the rest for the UI, images and decoding. It used to be a 64th of the device's memory, 128 MiB on a 16 GB phone,
     * and with Media3's default 130 MB video buffer a 4K source bursting the buffer went past 256 MiB and the process crashed with an OutOfMemoryError.
     */
    private static final long MIN_BUDGET = 32L << 20;
    private static final long MAX_BUDGET = 64L << 20;

    /** The connection limit per site for range transfers and reconnects: each of the concurrent connections has to be kept. */
    private static final int TRANSFER_IDLE_CONNECTIONS = 16;

    private static TransferHub hub;

    /** The client of the app's own update download ({@link Updater}), built on the first one. */
    private static OkHttpClient updates;

    private Http() {}

    /**
     * The client the app's update download uses: the shared setup (connection pool, TLS fallback, dropping credentials across origins) with
     * a longer read timeout, since a release asset comes from GitHub's CDN over one long response and a phone on a slow link may pause
     * longer than playback would tolerate.
     */
    static synchronized OkHttpClient updates() {
        if (updates == null) {
            updates = CLIENT.newBuilder().readTimeout(UPDATE_TIMEOUT_MS, TimeUnit.MILLISECONDS).build();
        }
        return updates;
    }

    /**
     * The concurrent range transfer (one per process). Its client uses HTTP/1.1 only: HTTP/2 would merge several requests into one TCP connection,
     * which would waste the concurrency when a cloud drive throttles per connection; the rest (timeouts, TLS fallback, dropping credentials across origins) is the same as {@link #CLIENT}.
     */
    static synchronized TransferHub hub() {
        if (hub == null) {
            OkHttpClient client = CLIENT.newBuilder()
                    .protocols(Collections.singletonList(Protocol.HTTP_1_1))
                    .connectionPool(new ConnectionPool(TRANSFER_IDLE_CONNECTIONS, 1, TimeUnit.MINUTES))
                    .build();
            hub = new TransferHub(client, TransferConfig.forBudget(budget()));
        }
        return hub;
    }

    private static long budget() {
        return Math.max(MIN_BUDGET, Math.min(MAX_BUDGET, Runtime.getRuntime().maxMemory() / 4));
    }

    /**
     * The player buffer limit (bytes): a quarter of the Java heap limit. Media3 gives video 130 MB by default, which a 256 MiB heap cannot hold along with range transfers.
     * That buffers six or seven seconds of a 4K source (about 60 to 80 Mbps) and the range transfer prefetches a few seconds further, which a cloud drive's speed keeps up with.
     */
    static int playerBufferBytes() {
        return (int) Math.min(Integer.MAX_VALUE, Runtime.getRuntime().maxMemory() / 4);
    }

    /** The network data source of an episode: SMB goes to {@link Smb}, one needing range transfers to {@link TransferDataSource} (a site without range support falls back to plain reads) and the rest to plain HTTP. */
    static DataSource.Factory network(Media media) {
        // A file in an SMB share: the protocol is in Rust and the credentials are the episode's Authorization (see Smb)
        if (Smb.isSmb(media.url)) return Smb.factory(media.headers);
        HttpDataSource.Factory plain = http(media.headers);
        if (!media.transfers()) return plain;
        // As with plain HTTP: the system User-Agent when none is given
        Map<String, String> headers = new HashMap<>(media.headers);
        if (!containsIgnoreCase(headers, "User-Agent") && SYSTEM_AGENT != null) headers.put("User-Agent", SYSTEM_AGENT);
        return () -> new TransferDataSource(hub(), headers, media.connections, media.renewable, plain);
    }

    /** An HTTP data source with headers (the User-Agent set separately and the rest as defaults for every request). */
    static HttpDataSource.Factory http(Map<String, String> headers) {
        Map<String, String> props = new HashMap<>(headers);
        String userAgent = removeIgnoreCase(props, "User-Agent");
        return new OkHttpDataSource.Factory(CLIENT)
                .setUserAgent(userAgent != null ? userAgent : SYSTEM_AGENT)
                .setDefaultRequestProperties(props);
    }

    /** Checks the download cache first (a downloaded one is read locally) and goes online only otherwise; it only reads and never writes, so online playback takes no space. */
    static CacheDataSource.Factory cachedReadOnly(Context context, Media media) {
        return new CacheDataSource.Factory()
                .setCache(Downloads.cache(context))
                .setUpstreamDataSourceFactory(network(media))
                .setCacheWriteDataSinkFactory(null);
    }

    /**
     * The network interceptor: every request really sent (redirects included) goes through here. Credential headers are dropped when the hop is not the same origin as the request the call started with;
     * a later hop back to that origin does not bring them back (better to send too little).
     */
    private static Response dropCredentialsAcrossOrigins(Interceptor.Chain chain) throws IOException {
        Request request = chain.request();
        if (sameOrigin(chain.call().request().url(), request.url())) return chain.proceed(request);
        Request.Builder stripped = request.newBuilder();
        for (String name : CREDENTIALS) stripped.removeHeader(name);
        return chain.proceed(stripped.build());
    }

    /** Same origin: the scheme, host and port all match. */
    private static boolean sameOrigin(HttpUrl a, HttpUrl b) {
        return a.scheme().equals(b.scheme()) && a.host().equals(b.host()) && a.port() == b.port();
    }

    /** A JSON object → headers (empty values dropped); empty for null or something that is not an object. */
    static Map<String, String> headers(JSONObject object) {
        Map<String, String> result = new HashMap<>();
        if (object == null) return result;
        for (Iterator<String> keys = object.keys(); keys.hasNext(); ) {
            String key = keys.next();
            String value = object.optString(key, "");
            if (!key.isEmpty() && !value.isEmpty()) result.put(key, value);
        }
        return result;
    }

    private static boolean containsIgnoreCase(Map<String, String> map, String key) {
        for (String k : map.keySet()) if (k.equalsIgnoreCase(key)) return true;
        return false;
    }

    static String removeIgnoreCase(Map<String, String> map, String key) {
        for (Iterator<Map.Entry<String, String>> it = map.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, String> entry = it.next();
            if (entry.getKey().equalsIgnoreCase(key)) {
                it.remove();
                return entry.getValue();
            }
        }
        return null;
    }

    /** Writes a non-null key into {@code object}, swallowing checked {@link JSONException} for known-safe inputs. */
    static JSONObject put(JSONObject object, String key, Object value) {
        try {
            object.put(key, value);
        } catch (JSONException ignored) {
            // Keys are non-null and numbers are finite
        }
        return object;
    }

    /** Walks the cause chain and returns the first throwable matching {@code type}, or null. */
    static <T extends Throwable> T findCause(Throwable error, Class<T> type) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (type.isInstance(t)) return type.cast(t);
        }
        return null;
    }

    /** Reads all bytes from {@code input} (Java 8/Android API < 33 equivalent of {@code InputStream.readAllBytes}). */
    static byte[] readAll(InputStream input) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(32 * 1024);
        byte[] buf = new byte[16 * 1024];
        for (int n; (n = input.read(buf)) != -1; ) out.write(buf, 0, n);
        return out.toByteArray();
    }

    /** Reads {@code source} until EOF or exceeding {@code max} bytes, optionally prepending {@code prefix[0..prefixLen)}. */
    static byte[] readAll(DataSource source, byte[] prefix, int prefixLen, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(32 * 1024);
        if (prefix != null && prefixLen > 0) out.write(prefix, 0, prefixLen);
        byte[] buf = new byte[16 * 1024];
        while (out.size() <= max) {
            int n = source.read(buf, 0, buf.length);
            if (n == C.RESULT_END_OF_INPUT) break;
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    /** Encodes bytes as lowercase hexadecimal. */
    static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
        return sb.toString();
    }
}
