package com.ntv.player;

import androidx.media3.common.MimeTypes;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The episode to play, download or cast: the URL, the headers and the transfer settings (TSX's {@code PlayUrl}, passed in as JSON).
 *
 * <ul>
 *   <li>{@link #key}: the stable identity for caching and transferring (the episode URL; a cloud drive's signed direct link differs every time while the identity does not). The download cache goes by it,
 *       so a downloaded episode with a new direct link is still read locally;
 *   <li>{@link #connections}: how many connections fetch ranges at once (single files only, since HLS is a series of short requests anyway);
 *   <li>{@link #renewable}: the URL was resolved by a plugin and can be resolved again after expiry (on expiry the app is first awaited to renew instead of erroring at once);
 *   <li>{@link #subtitles}: external subtitles (normalized by the plugin), listed with the ones inside the source during playback ({@link MediaSources}).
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
    final List<Subtitle> subtitles;

    /** An episode without external subtitles (used by casting and the downloader). */
    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt) {
        this(url, headers, key, connections, renewable, expiresAt, Collections.emptyList());
    }

    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt,
            List<Subtitle> subtitles) {
        this.url = url;
        this.headers = headers;
        this.key = key == null || key.isEmpty() ? url : key;
        this.connections = Math.max(1, connections);
        this.renewable = renewable;
        this.expiresAt = Math.max(0, expiresAt);
        this.subtitles = Collections.unmodifiableList(new ArrayList<>(subtitles));
    }

    /** {"url","headers":{},"key","connections","renewable","expiresAt","subtitles":[]}; null without a URL. */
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
                Subtitle.list(o.optJSONArray("subtitles")));
    }

    /** The same episode with a new URL and headers (a renewal) and everything else unchanged. */
    Media renewed(String url, Map<String, String> headers, long expiresAt) {
        return new Media(url, headers, key, connections, renewable, expiresAt, subtitles);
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
            if (!subtitles.isEmpty()) {
                JSONArray list = new JSONArray();
                for (Subtitle s : subtitles) list.put(s.toJson());
                o.put("subtitles", list);
            }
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

    /** A DASH manifest (decided by the URL, the same as Rust's PlayMedia::is_dash). */
    boolean isDash() {
        return url.toLowerCase(Locale.ROOT).contains(".mpd");
    }

    /** It uses the concurrent range transfer: a single file (not an HLS or DASH playlist of short requests) needing several connections or renewal. */
    boolean transfers() {
        return !isHls() && !isDash() && (connections > 1 || renewable);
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
                && connections == m.connections && renewable == m.renewable && subtitles.equals(m.subtitles);
    }

    @Override
    public int hashCode() {
        return url.hashCode() * 31 + key.hashCode();
    }

    /** One external subtitle: the URL, the name, the language (BCP 47) and the format (srt / ass / vtt, already recognized when the plugin normalized it). */
    static final class Subtitle {
        final String url;
        final String name;
        final String language;
        final String format;

        private Subtitle(String url, String name, String language, String format) {
            this.url = url;
            this.name = name;
            this.language = language;
            this.format = format;
        }

        /** Reads a list of subtitles, skipping ones with a bad URL or format (TSX hands over normalized data and this only guards against broken input). */
        static List<Subtitle> list(JSONArray array) {
            List<Subtitle> result = new ArrayList<>();
            if (array == null) return result;
            for (int i = 0; i < array.length(); i++) {
                JSONObject o = array.optJSONObject(i);
                if (o == null) continue;
                String url = o.optString("url", "").trim();
                String format = o.optString("format", "");
                if (url.isEmpty() || mimeOf(format) == null) continue;
                result.add(new Subtitle(url, text(o, "name"), text(o, "language"), format));
            }
            return result;
        }

        /** The MIME type handed to Media3; ASS and SSA go to libass through ass-media's parser. */
        String mimeType() {
            return mimeOf(format);
        }

        private static String mimeOf(String format) {
            switch (format) {
                case "srt": return MimeTypes.APPLICATION_SUBRIP;
                case "ass": return MimeTypes.TEXT_SSA;
                case "vtt": return MimeTypes.TEXT_VTT;
                default: return null;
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
            try {
                o.put("url", url);
                if (name != null) o.put("name", name);
                if (language != null) o.put("language", language);
                o.put("format", format);
            } catch (JSONException ignored) {
                // the keys are all non-null
            }
            return o;
        }

        @Override
        public boolean equals(Object other) {
            if (!(other instanceof Subtitle)) return false;
            Subtitle s = (Subtitle) other;
            return url.equals(s.url) && Objects.equals(name, s.name) && Objects.equals(language, s.language) && format.equals(s.format);
        }

        @Override
        public int hashCode() {
            return url.hashCode();
        }
    }
}
