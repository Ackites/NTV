package com.ntv.player;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The episode to play, download or cast: the URL, the headers, transport hints, live flag, and transfer settings
 * (TSX's {@code PlayMedia}, passed in as JSON).
 *
 * <ul>
 *   <li>{@link #key}: the stable identity for caching and transferring (the episode URL; a cloud drive's signed direct link differs every time while the identity does not). The download cache goes by it,
 *       so a downloaded episode with a new direct link is still read locally;
 *   <li>{@link #connections}: how many connections fetch ranges at once (single files only, since HLS is a series of short requests anyway);
 *   <li>{@link #renewable}: the URL was resolved by a plugin and can be resolved again after expiry (on expiry the app is first awaited to renew instead of erroring at once);
 *   <li>{@link #subtitles}: external subtitles (with optional per-subtitle headers and isolation), loaded lazily on selection by {@code libmpv};
 *   <li>{@link #streamHint}: transport hint ({@code "auto"}, {@code "hls"}, {@code "dash"}, {@code "progressive"}, or {@code "direct"});
 *   <li>{@link #live}: marks live broadcasts so transfer/range heuristics and VOD seek assumptions stay disabled.
 * </ul>
 */
final class Media {
    static final String HINT_AUTO = "auto";
    static final String HINT_HLS = "hls";
    static final String HINT_DASH = "dash";
    static final String HINT_PROGRESSIVE = "progressive";
    static final String HINT_DIRECT = "direct";

    private static final String[] DIRECT_SCHEMES = {
        "rtmp://", "rtmps://", "rtsp://", "rtsps://", "ftp://", "ftps://",
    };

    final String url;
    final Map<String, String> headers;
    final String key;
    final int connections;
    final boolean renewable;
    /** When the URL expires (a millisecond timestamp); 0 when unknown. It is only stored to be handed back to TSX (early renewal of downloads is done by TSX's polling). */
    final long expiresAt;
    final List<Subtitle> subtitles;
    final String streamHint;
    final boolean live;
    final Map<String, String> responseHeaders;

    /** An episode without external subtitles (used by casting and the downloader). */
    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt) {
        this(url, headers, key, connections, renewable, expiresAt, Collections.emptyList(), HINT_AUTO, false,
                Collections.emptyMap());
    }

    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt,
            List<Subtitle> subtitles) {
        this(url, headers, key, connections, renewable, expiresAt, subtitles, HINT_AUTO, false, Collections.emptyMap());
    }

    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt,
            List<Subtitle> subtitles, String streamHint, boolean live, Map<String, String> responseHeaders) {
        this.url = url;
        this.headers = headers == null ? Collections.emptyMap() : Collections.unmodifiableMap(new HashMap<>(headers));
        this.key = key == null || key.isEmpty() ? url : key;
        this.connections = Math.max(1, connections);
        this.renewable = renewable;
        this.expiresAt = Math.max(0, expiresAt);
        this.subtitles = Collections.unmodifiableList(new ArrayList<>(subtitles));
        this.streamHint = normalizeStreamHint(streamHint);
        this.live = live;
        this.responseHeaders = responseHeaders == null || responseHeaders.isEmpty()
                ? Collections.emptyMap()
                : Collections.unmodifiableMap(new HashMap<>(responseHeaders));
    }

    /** {"url","headers":{},"key","connections","renewable","expiresAt","subtitles":[],"streamHint","live","responseHeaders":{}}; null without a URL. */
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
                o.optInt("connections", 1), o.optBoolean("renewable", false), o.optLong("expiresAt", 0),
                Subtitle.list(o.optJSONArray("subtitles")),
                o.optString("streamHint", HINT_AUTO),
                o.optBoolean("live", false),
                Http.headers(o.optJSONObject("responseHeaders")));
    }

    /** The same episode with a new URL and headers (a renewal) and everything else unchanged. */
    Media renewed(String url, Map<String, String> headers, long expiresAt) {
        return new Media(url, headers, key, connections, renewable, expiresAt, subtitles, streamHint, live,
                responseHeaders);
    }

    /** Returns a copy with an explicit resolved transport hint (after extensionless probing). */
    Media withStreamHint(String resolvedHint) {
        return new Media(url, headers, key, connections, renewable, expiresAt, subtitles, resolvedHint, live,
                responseHeaders);
    }

    JSONObject toJson() {
        JSONObject o = new JSONObject();
        Http.put(o, "url", url);
        Http.put(o, "headers", new JSONObject(headers));
        Http.put(o, "key", key);
        Http.put(o, "connections", connections);
        Http.put(o, "renewable", renewable);
        if (expiresAt > 0) Http.put(o, "expiresAt", expiresAt);
        if (!subtitles.isEmpty()) {
            JSONArray list = new JSONArray();
            for (Subtitle s : subtitles) list.put(s.toJson());
            Http.put(o, "subtitles", list);
        }
        if (!HINT_AUTO.equals(streamHint)) Http.put(o, "streamHint", streamHint);
        if (live) Http.put(o, "live", true);
        if (!responseHeaders.isEmpty()) Http.put(o, "responseHeaders", new JSONObject(responseHeaders));
        return o;
    }

    String headersJson() {
        return headers.isEmpty() ? "" : new JSONObject(headers).toString();
    }

    boolean isDirectProtocol() {
        return HINT_DIRECT.equals(streamHint) || isDirectProtocol(url);
    }

    static boolean isDirectProtocol(String url) {
        if (url == null) return false;
        String lower = url.trim().toLowerCase(Locale.ROOT);
        for (String scheme : DIRECT_SCHEMES) {
            if (lower.startsWith(scheme)) return true;
        }
        return false;
    }

    boolean isHttp() {
        String lower = url.toLowerCase(Locale.ROOT);
        return lower.startsWith("http://") || lower.startsWith("https://");
    }

    boolean isLive() {
        return live;
    }

    boolean isDiscImage() {
        return endsWithIso(url) || endsWithIso(key);
    }

    boolean isHls() {
        if (HINT_HLS.equals(streamHint)) return true;
        if (HINT_DASH.equals(streamHint) || HINT_PROGRESSIVE.equals(streamHint) || HINT_DIRECT.equals(streamHint)) {
            return false;
        }
        return isHls(url);
    }

    static boolean isHls(String url) {
        return url != null && url.toLowerCase(Locale.ROOT).contains(".m3u8");
    }

    /** A DASH manifest (honoring streamHint, falling back to URL matching like Rust's PlayMedia::is_dash). */
    boolean isDash() {
        if (HINT_DASH.equals(streamHint)) return true;
        if (HINT_HLS.equals(streamHint) || HINT_PROGRESSIVE.equals(streamHint) || HINT_DIRECT.equals(streamHint)) {
            return false;
        }
        return isDash(url);
    }

    static boolean isDash(String url) {
        return url != null && url.toLowerCase(Locale.ROOT).contains(".mpd");
    }

    /**
     * Whether this HTTP(S) URL should undergo a lightweight Content-Type / 512-byte head probe
     * to distinguish extensionless HLS/DASH playlists from progressive streams.
     */
    boolean needsTransportProbe() {
        return HINT_AUTO.equals(streamHint)
                && isHttp()
                && !isHls()
                && !isDash()
                && !isDirectProtocol()
                && !hasKnownContainerExtension(url);
    }

    /** It uses the concurrent range transfer: a single non-live file needing several connections or renewal. */
    boolean transfers() {
        return !isHls() && !isDash() && !isDirectProtocol() && !live && (connections > 1 || renewable);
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
                && connections == m.connections && renewable == m.renewable && subtitles.equals(m.subtitles)
                && streamHint.equals(m.streamHint) && live == m.live && responseHeaders.equals(m.responseHeaders);
    }

    @Override
    public int hashCode() {
        return url.hashCode() * 31 + key.hashCode();
    }

    /** Serializes this episode's external subtitles list to JSON for Rust {@code libmpv}. */
    String subtitlesJson() {
        return subtitlesJson(subtitles);
    }

    static String subtitlesJson(List<Subtitle> list) {
        if (list == null || list.isEmpty()) return "[]";
        JSONArray array = new JSONArray();
        for (Subtitle s : list) array.put(s.toJson());
        return array.toString();
    }

    private static String normalizeStreamHint(String raw) {
        if (raw == null) return HINT_AUTO;
        switch (raw.trim().toLowerCase(Locale.ROOT)) {
            case HINT_HLS:
                return HINT_HLS;
            case HINT_DASH:
                return HINT_DASH;
            case HINT_PROGRESSIVE:
                return HINT_PROGRESSIVE;
            case HINT_DIRECT:
                return HINT_DIRECT;
            default:
                return HINT_AUTO;
        }
    }

    private static boolean endsWithIso(String raw) {
        if (raw == null) return false;
        String path = raw.split("[?#]", 2)[0];
        return path.length() >= 4 && path.regionMatches(true, path.length() - 4, ".iso", 0, 4);
    }

    private static boolean hasKnownContainerExtension(String raw) {
        if (raw == null) return false;
        String path = raw.split("[?#]", 2)[0];
        int slash = path.lastIndexOf('/');
        String name = slash >= 0 ? path.substring(slash + 1) : path;
        int dot = name.lastIndexOf('.');
        if (dot <= 0 || dot == name.length() - 1) return false;
        switch (name.substring(dot + 1).toLowerCase(Locale.ROOT)) {
            case "mp4":
            case "m4v":
            case "mkv":
            case "webm":
            case "mov":
            case "avi":
            case "flv":
            case "f4v":
            case "wmv":
            case "asf":
            case "ts":
            case "m2ts":
            case "mts":
            case "mpg":
            case "mpeg":
            case "vob":
            case "3gp":
            case "ogv":
            case "iso":
            case "mp3":
            case "m4a":
            case "aac":
            case "flac":
                return true;
            default:
                return false;
        }
    }

    /** One external subtitle: URL, display name, language (BCP 47 / ISO 639-2), format, and optional isolated headers. */
    static final class Subtitle {
        final String url;
        final String name;
        final String language;
        final String format;
        final Map<String, String> headers;
        final boolean isolateHeaders;

        private Subtitle(String url, String name, String language, String format,
                Map<String, String> headers, boolean isolateHeaders) {
            this.url = url;
            this.name = name;
            this.language = language;
            this.format = format;
            this.headers = headers == null || headers.isEmpty()
                    ? Collections.emptyMap()
                    : Collections.unmodifiableMap(new HashMap<>(headers));
            this.isolateHeaders = isolateHeaders || !this.headers.isEmpty();
        }

        /** Reads a list of subtitles, skipping ones with a bad URL or unsupported format. */
        static List<Subtitle> list(JSONArray array) {
            List<Subtitle> result = new ArrayList<>();
            if (array == null) return result;
            for (int i = 0; i < array.length(); i++) {
                JSONObject o = array.optJSONObject(i);
                if (o == null) continue;
                String url = o.optString("url", "").trim();
                String rawFormat = o.optString("format", "").trim().toLowerCase(Locale.ROOT);
                String format = rawFormat.isEmpty() ? "auto" : rawFormat;
                if (url.isEmpty() || !isSupportedFormat(format)) continue;
                Map<String, String> subHeaders = Http.headers(o.optJSONObject("headers"));
                boolean isolate = o.optBoolean("isolateHeaders", false) || !subHeaders.isEmpty();
                result.add(new Subtitle(url, text(o, "name"), text(o, "language"), format, subHeaders, isolate));
            }
            return result;
        }

        private static boolean isSupportedFormat(String format) {
            switch (format) {
                case "auto":
                case "srt":
                case "ass":
                case "ssa":
                case "vtt":
                case "sup":
                case "sub":
                case "idx":
                case "smi":
                case "ttml":
                case "lrc":
                    return true;
                default:
                    return false;
            }
        }

        /** An optional text field: null when absent or null. */
        private static String text(JSONObject o, String key) {
            if (o.isNull(key)) return null;
            String value = o.optString(key, "").trim();
            return value.isEmpty() ? null : value;
        }

        JSONObject toJson() {
            JSONObject o = new JSONObject();
            Http.put(o, "url", url);
            if (name != null) Http.put(o, "name", name);
            if (language != null) Http.put(o, "language", language);
            Http.put(o, "format", format);
            if (!headers.isEmpty()) Http.put(o, "headers", new JSONObject(headers));
            if (isolateHeaders) Http.put(o, "isolateHeaders", true);
            return o;
        }

        @Override
        public boolean equals(Object other) {
            if (!(other instanceof Subtitle)) return false;
            Subtitle s = (Subtitle) other;
            return url.equals(s.url) && Objects.equals(name, s.name) && Objects.equals(language, s.language)
                    && format.equals(s.format) && headers.equals(s.headers) && isolateHeaders == s.isolateHeaders;
        }

        @Override
        public int hashCode() {
            return url.hashCode();
        }
    }
}
