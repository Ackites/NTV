package com.ntv.player;

import android.content.Context;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import java.io.IOException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import okhttp3.ConnectionSpec;
import okhttp3.HttpUrl;
import okhttp3.Interceptor;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONObject;

/**
 * The data source shared by playback, downloads and the casting proxy: HTTP with headers (OkHttp) plus a read-only wrapper that checks the download cache first.
 *
 * <p>When a redirect hops to another origin (a different scheme, host or port than the URL this request started from) the credential headers ({@link #CREDENTIALS}) are dropped:
 * a cloud drive's token never follows a redirect to a CDN or another site (Media3's own DefaultHttpDataSource carries every header on every hop,
 * hence OkHttp with a network interceptor handling it per hop). Same-origin redirects keep them and redirects between http and https are followed as usual.
 */
final class Http {
    /** The connection and read timeouts (ms). */
    private static final int TIMEOUT_MS = 15_000;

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
            .connectionSpecs(Arrays.asList(ConnectionSpec.MODERN_TLS, ConnectionSpec.COMPATIBLE_TLS, ConnectionSpec.CLEARTEXT))
            .addNetworkInterceptor(Http::dropCredentialsAcrossOrigins)
            .build();

    private Http() {}

    /** An HTTP data source with headers (the User-Agent set separately and the rest as defaults for every request). */
    static HttpDataSource.Factory http(Map<String, String> headers) {
        Map<String, String> props = new HashMap<>(headers);
        String userAgent = removeIgnoreCase(props, "User-Agent");
        return new OkHttpDataSource.Factory(CLIENT)
                .setUserAgent(userAgent != null ? userAgent : SYSTEM_AGENT)
                .setDefaultRequestProperties(props);
    }

    /** Checks the download cache first (a downloaded one is read locally) and goes online only otherwise; it only reads and never writes, so online playback takes no space. */
    static CacheDataSource.Factory cachedReadOnly(Context context, Map<String, String> headers) {
        return new CacheDataSource.Factory()
                .setCache(Downloads.cache(context))
                .setUpstreamDataSourceFactory(http(headers))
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
}
