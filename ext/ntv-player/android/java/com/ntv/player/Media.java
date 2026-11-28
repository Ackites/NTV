package com.ntv.player;

import java.util.Locale;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The episode to play, download or cast: the URL, the headers and the transfer settings (TSX's {@code PlayUrl}, passed in as JSON).
 *
 * <ul>
 *   <li>{@link #key}: the stable identity for caching and transferring (the episode URL; a cloud drive's signed direct link differs every time while the identity does not). The download cache goes by it,
 *       so a downloaded episode with a new direct link is still read locally;
 *   <li>{@link #connections}: how many connections fetch ranges at once (single files only, since HLS is a series of short requests anyway);
 * </ul>
 */
final class Media {
    final String url;
    final Map<String, String> headers;
    final String key;
    final int connections;
    final boolean renewable;
    /** When the URL expires (a millisecond timestamp); 0 when unknown. It is only stored to be handed back to TSX (early renewal of downloads is done by TSX's polling). */
    final long expiresAt;

    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt) {
        this.url = url;
        this.headers = headers;
        this.key = key == null || key.isEmpty() ? url : key;
        this.connections = Math.max(1, connections);
        this.renewable = renewable;
        this.expiresAt = Math.max(0, expiresAt);
    }

    static Media parse(String json) {
        if (json == null || json.isEmpty()) return null;
        try {
            return of(new JSONObject(json));
        } catch (JSONException e) {
            return null;
        }
    }

    static Media of(JSONObject o) {
        String url = o.optString("url", "").trim();
        if (url.isEmpty()) return null;
        return new Media(url, Http.headers(o.optJSONObject("headers")), o.optString("key", ""),
                o.optInt("connections", 1), o.optBoolean("renewable", false), o.optLong("expiresAt", 0));
    }

    JSONObject toJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("url", url);
            o.put("headers", new JSONObject(headers));
            o.put("key", key);
            o.put("connections", connections);
            o.put("renewable", renewable);
            if (expiresAt > 0) o.put("expiresAt", expiresAt);
        } catch (JSONException ignored) {
            // the keys are all non-null
        }
        return o;
    }

    boolean isHls() {
        return isHls(url);
    }

    static boolean isHls(String url) {
        return url.toLowerCase(Locale.ROOT).contains(".m3u8");
    }

    boolean transfers() {
        return !isHls() && (connections > 1 || renewable);
    }

    /** The same file with only a new URL or new headers (a renewal). */
    boolean renews(Media previous) {
        return previous != null && transfers() && previous.transfers() && key.equals(previous.key)
                && connections == previous.connections && (!url.equals(previous.url) || !headers.equals(previous.headers));
    }

    @Override
    public boolean equals(Object other) {
        if (!(other instanceof Media)) return false;
        Media m = (Media) other;
        return url.equals(m.url) && headers.equals(m.headers) && key.equals(m.key)
                && connections == m.connections && renewable == m.renewable;
    }

    @Override
    public int hashCode() {
        return url.hashCode() * 31 + key.hashCode();
    }
}
