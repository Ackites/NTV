package com.ntv.player;

import android.content.Context;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import org.json.JSONObject;

final class Http {
    /** The connection and read timeouts (ms). */
    private static final int TIMEOUT_MS = 15_000;

    private Http() {}

    /** An HTTP data source with headers (the User-Agent set separately and the rest as defaults for every request). */
    static DefaultHttpDataSource.Factory http(Map<String, String> headers) {
        Map<String, String> props = new HashMap<>(headers);
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(TIMEOUT_MS)
                .setReadTimeoutMs(TIMEOUT_MS);
        String userAgent = removeIgnoreCase(props, "User-Agent");
        if (userAgent != null) http.setUserAgent(userAgent);
        http.setDefaultRequestProperties(props);
        return http;
    }

    /** Checks the download cache first (a downloaded one is read locally) and goes online only otherwise; it only reads and never writes, so online playback takes no space. */
    static CacheDataSource.Factory cachedReadOnly(Context context, Map<String, String> headers) {
        return new CacheDataSource.Factory()
                .setCache(Downloads.cache(context))
                .setUpstreamDataSourceFactory(http(headers))
                .setCacheWriteDataSinkFactory(null);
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
