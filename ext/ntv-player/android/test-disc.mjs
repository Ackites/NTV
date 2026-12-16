// Runs the disc format, streaming, and LocalMediaProxy tests on a desktop JVM without Android SDK: M2TS conversion,
// UDF 1.02/2.50, ISO-9660 fallback, Blu-ray MPLS parsing, DiscLayout selection, DiscDataSource multi-extent streaming,
// LocalMediaProxy HTTP/1.1 Range / keep-alive / retry / VOD ahead-prefetch (compiled against tiny in-memory Media3/Android
// stubs), plus Texts and ByteRange. See docs/testing.md.
//
// Usage: node ext/ntv-player/android/test-disc.mjs. Needs JDK 11 or newer (JAVA_HOME or javac / java on the PATH).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { javac, jdk } from "../../../tools/lib/java.mjs";
import { main } from "../../../tools/lib/run.mjs";
import { android } from "./aar.mjs";

/** Writes minimal compile-time stubs for android.* & androidx.media3.* so DiscDataSource and LocalMediaProxy run on desktop JVM. */
function writeMedia3Stubs(root) {
  const stubs = {
    "android/content/Context.java": `package android.content;
import java.io.File;
public class Context {
    public static final String WIFI_SERVICE = "wifi";
    public static final String AUDIO_SERVICE = "audio";
    public Context getApplicationContext() { return this; }
    public Object getSystemService(String name) { return null; }
    public File getCacheDir() { return new File(System.getProperty("java.io.tmpdir")); }
    public File getFilesDir() { return new File(System.getProperty("java.io.tmpdir")); }
    public Intent registerReceiver(BroadcastReceiver receiver, IntentFilter filter) { return null; }
    public void unregisterReceiver(BroadcastReceiver receiver) {}
}
`,
    "android/content/Intent.java": `package android.content;
public class Intent {
    public String getAction() { return null; }
    public int getIntExtra(String name, int defaultValue) { return defaultValue; }
    public int[] getIntArrayExtra(String name) { return null; }
}
`,
    "android/content/IntentFilter.java": `package android.content;
public class IntentFilter {
    public IntentFilter(String action) {}
}
`,
    "android/content/BroadcastReceiver.java": `package android.content;
public abstract class BroadcastReceiver {
    public abstract void onReceive(Context context, Intent intent);
}
`,
    "android/os/Handler.java": `package android.os;
public class Handler {}
`,
    "android/media/AudioAttributes.java": `package android.media;
public final class AudioAttributes {
    public static final int USAGE_MEDIA = 1;
    public static final int CONTENT_TYPE_MOVIE = 3;
    public static final class Builder {
        public Builder setUsage(int usage) { return this; }
        public Builder setContentType(int contentType) { return this; }
        public AudioAttributes build() { return new AudioAttributes(); }
    }
}
`,
    "android/media/AudioFormat.java": `package android.media;
public final class AudioFormat {
    public static final int ENCODING_PCM_16BIT = 2;
    public static final int ENCODING_AC3 = 5;
    public static final int ENCODING_E_AC3 = 6;
    public static final int ENCODING_DTS = 7;
    public static final int ENCODING_DTS_HD = 8;
    public static final int ENCODING_IEC61937 = 13;
    public static final int ENCODING_DOLBY_TRUEHD = 14;
    public static final int ENCODING_E_AC3_JOC = 18;
    public static final int ENCODING_DTS_UHD_P1 = 27;
    public static final int ENCODING_DTS_HD_MA = 29;
}
`,
    "android/media/AudioProfile.java": `package android.media;
public class AudioProfile {
    public static final int AUDIO_ENCAPSULATION_TYPE_IEC61937 = 1;
    public int getFormat() { return 0; }
    public int getEncapsulationType() { return 0; }
}
`,
    "android/media/AudioDeviceInfo.java": `package android.media;
import java.util.Collections;
import java.util.List;
public final class AudioDeviceInfo {
    public static final int TYPE_BUILTIN_SPEAKER = 2;
    public static final int TYPE_WIRED_HEADSET = 3;
    public static final int TYPE_WIRED_HEADPHONES = 4;
    public static final int TYPE_LINE_DIGITAL = 6;
    public static final int TYPE_BLUETOOTH_A2DP = 8;
    public static final int TYPE_HDMI = 9;
    public static final int TYPE_HDMI_ARC = 10;
    public static final int TYPE_USB_HEADSET = 22;
    public static final int TYPE_HDMI_EARC = 29;
    public int getType() { return 0; }
    public int[] getEncodings() { return new int[0]; }
    public List<AudioProfile> getAudioProfiles() { return Collections.emptyList(); }
}
`,
    "android/media/AudioDeviceCallback.java": `package android.media;
public abstract class AudioDeviceCallback {
    public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {}
    public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {}
}
`,
    "android/media/AudioManager.java": `package android.media;
import android.os.Handler;
import java.util.Collections;
import java.util.List;
public class AudioManager {
    public static final int GET_DEVICES_OUTPUTS = 2;
    public static final String ACTION_HDMI_AUDIO_PLUG = "android.media.action.HDMI_AUDIO_PLUG";
    public static final String EXTRA_AUDIO_PLUG_STATE = "android.media.extra.AUDIO_PLUG_STATE";
    public static final String EXTRA_ENCODINGS = "android.media.extra.ENCODINGS";
    public AudioDeviceInfo[] getDevices(int flags) { return new AudioDeviceInfo[0]; }
    public List<AudioDeviceInfo> getAudioDevicesForAttributes(AudioAttributes attrs) { return Collections.emptyList(); }
    public List<AudioProfile> getDirectProfilesForAttributes(AudioAttributes attrs) { return Collections.emptyList(); }
    public void registerAudioDeviceCallback(AudioDeviceCallback callback, Handler handler) {}
    public void unregisterAudioDeviceCallback(AudioDeviceCallback callback) {}
}
`,
    "android/net/wifi/WifiManager.java": `package android.net.wifi;
public class WifiManager {
    public MulticastLock createMulticastLock(String tag) { return new MulticastLock(); }
    public static class MulticastLock {
        private boolean held;
        public void setReferenceCounted(boolean refCounted) {}
        public void acquire() { held = true; }
        public void release() { held = false; }
        public boolean isHeld() { return held; }
    }
}
`,
    "org/json/JSONObject.java": `package org.json;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
public class JSONObject {
    private final Map<String, Object> map = new LinkedHashMap<>();
    public JSONObject() {}
    public JSONObject(String json) throws JSONException {
        if (json == null || !json.trim().startsWith("{")) throw new JSONException("not an object");
    }
    public JSONObject put(String name, Object value) throws JSONException {
        map.put(name, value);
        return this;
    }
    public Iterator<String> keys() { return map.keySet().iterator(); }
    public JSONObject getJSONObject(String name) { return new JSONObject(); }
    public String getString(String name) {
        Object v = map.get(name);
        return v == null ? "" : String.valueOf(v);
    }
    public String optString(String name, String fallback) {
        Object v = map.get(name);
        return v == null ? fallback : String.valueOf(v);
    }
    public boolean optBoolean(String name) { return Boolean.TRUE.equals(map.get(name)); }
    public int optInt(String name, int fallback) {
        Object v = map.get(name);
        return v instanceof Number ? ((Number) v).intValue() : fallback;
    }
    @Override public String toString() { return map.toString(); }
}
`,
    "org/json/JSONException.java": `package org.json;
public class JSONException extends Exception {
    public JSONException(String message) { super(message); }
}
`,
    "android/os/Build.java": `package android.os;
public final class Build {
    public static final class VERSION {
        public static final int SDK_INT = 34;
    }
    public static final class VERSION_CODES {
        public static final int O_MR1 = 27;
    }
}
`,
    "android/util/Base64.java": `package android.util;
public final class Base64 {
    public static final int DEFAULT = 0;
    public static byte[] decode(String str, int flags) {
        return java.util.Base64.getMimeDecoder().decode(str);
    }
}
`,
    "android/graphics/Color.java": `package android.graphics;
public final class Color {
    public static final int BLACK = 0xFF000000;
}
`,
    "android/graphics/Matrix.java": `package android.graphics;
public class Matrix {
    public void setScale(float sx, float sy) {}
    public void postScale(float sx, float sy) {}
    public void setRotate(float degrees) {}
}
`,
    "android/graphics/Bitmap.java": `package android.graphics;
import java.io.OutputStream;
public final class Bitmap {
    public enum Config { ARGB_8888 }
    public enum CompressFormat { JPEG }
    private final int width;
    private final int height;
    public Bitmap(int w, int h) { this.width = w; this.height = h; }
    public int getWidth() { return width; }
    public int getHeight() { return height; }
    public boolean hasAlpha() { return false; }
    public void recycle() {}
    public boolean compress(CompressFormat format, int quality, OutputStream out) { return true; }
    public static Bitmap createBitmap(int w, int h, Config config) { return new Bitmap(w, h); }
    public static Bitmap createBitmap(Bitmap src, int x, int y, int w, int h, Matrix m, boolean filter) { return src; }
    public static Bitmap createScaledBitmap(Bitmap src, int dstW, int dstH, boolean filter) { return new Bitmap(dstW, dstH); }
}
`,
    "android/graphics/Canvas.java": `package android.graphics;
public class Canvas {
    public Canvas(Bitmap bitmap) {}
    public void drawColor(int color) {}
    public void drawBitmap(Bitmap bitmap, float left, float top, Object paint) {}
}
`,
    "android/graphics/BitmapFactory.java": `package android.graphics;
public final class BitmapFactory {
    public static final class Options {
        public boolean inJustDecodeBounds;
        public int inSampleSize = 1;
        public int outWidth;
        public int outHeight;
    }
    public static Bitmap decodeByteArray(byte[] data, int offset, int length, Options opts) { return null; }
    public static Bitmap decodeFile(String pathName, Options opts) { return null; }
}
`,
    "android/media/MediaDataSource.java": `package android.media;
import java.io.Closeable;
import java.io.IOException;
public abstract class MediaDataSource implements Closeable {
    public abstract int readAt(long position, byte[] buffer, int offset, int size) throws IOException;
    public abstract long getSize() throws IOException;
}
`,
    "android/media/MediaMetadataRetriever.java": `package android.media;
import android.graphics.Bitmap;
public class MediaMetadataRetriever {
    public static final int METADATA_KEY_DURATION = 9;
    public static final int OPTION_CLOSEST_SYNC = 2;
    public void setDataSource(MediaDataSource dataSource) {}
    public String extractMetadata(int keyCode) { return null; }
    public byte[] getEmbeddedPicture() { return null; }
    public Bitmap getFrameAtTime(long timeUs, int option) { return null; }
    public Bitmap getScaledFrameAtTime(long timeUs, int option, int dstWidth, int dstHeight) { return null; }
    public void release() {}
}
`,
    "androidx/exifinterface/media/ExifInterface.java": `package androidx.exifinterface.media;
import java.io.IOException;
import java.io.InputStream;
public class ExifInterface {
    public static final String TAG_ORIENTATION = "Orientation";
    public static final int ORIENTATION_NORMAL = 1;
    public static final int ORIENTATION_FLIP_HORIZONTAL = 2;
    public static final int ORIENTATION_ROTATE_180 = 3;
    public static final int ORIENTATION_FLIP_VERTICAL = 4;
    public static final int ORIENTATION_TRANSPOSE = 5;
    public static final int ORIENTATION_ROTATE_90 = 6;
    public static final int ORIENTATION_TRANSVERSE = 7;
    public static final int ORIENTATION_ROTATE_270 = 8;
    public ExifInterface(InputStream in) throws IOException {}
    public ExifInterface(String filename) throws IOException {}
    public int getAttributeInt(String tag, int defaultValue) { return defaultValue; }
}
`,
    "android/util/Log.java": `package android.util;
public final class Log {
    public static int w(String tag, String msg) { return 0; }
    public static int w(String tag, String msg, Throwable tr) { return 0; }
    public static int d(String tag, String msg) { return 0; }
    public static int i(String tag, String msg) { return 0; }
}
`,
    "android/net/Uri.java": `package android.net;
import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
public final class Uri {
    public final String value;
    private final URI parsed;
    public Uri(String value) {
        this.value = value;
        URI u = null;
        try { u = URI.create(value); } catch (IllegalArgumentException ignored) {}
        this.parsed = u;
    }
    public static Uri parse(String s) { return new Uri(s); }
    public static String encode(String s) {
        if (s == null) return null;
        byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            int c = b & 0xFF;
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                    || c == '-' || c == '_' || c == '.' || c == '~') {
                sb.append((char) c);
            } else {
                sb.append('%')
                        .append(Character.toUpperCase(Character.forDigit((c >> 4) & 0xF, 16)))
                        .append(Character.toUpperCase(Character.forDigit(c & 0xF, 16)));
            }
        }
        return sb.toString();
    }
    public String getScheme() { return parsed != null ? parsed.getScheme() : null; }
    public String getHost() { return parsed != null ? parsed.getHost() : null; }
    public int getPort() { return parsed != null ? parsed.getPort() : -1; }
    public String getEncodedPath() { return parsed != null ? parsed.getRawPath() : null; }
    public String getPath() {
        String p = getEncodedPath();
        return p != null ? decodePercent(p) : null;
    }
    public String getEncodedQuery() { return parsed != null ? parsed.getRawQuery() : null; }
    public List<String> getPathSegments() {
        String path = getEncodedPath();
        if (path == null || path.isEmpty()) return Collections.emptyList();
        List<String> out = new ArrayList<>();
        for (String part : path.split("/")) {
            if (!part.isEmpty()) out.add(decodePercent(part));
        }
        return out;
    }
    public String getQueryParameter(String key) {
        String q = getEncodedQuery();
        if (q == null || q.isEmpty() || key == null) return null;
        for (String pair : q.split("&")) {
            int eq = pair.indexOf('=');
            String k = eq >= 0 ? decodePercent(pair.substring(0, eq)) : decodePercent(pair);
            if (key.equals(k)) return eq >= 0 ? decodePercent(pair.substring(eq + 1)) : "";
        }
        return null;
    }
    private static String decodePercent(String s) {
        ByteArrayOutputStream baos = new ByteArrayOutputStream(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '%' && i + 2 < s.length()) {
                int hi = Character.digit(s.charAt(i + 1), 16);
                int lo = Character.digit(s.charAt(i + 2), 16);
                if (hi >= 0 && lo >= 0) {
                    baos.write((hi << 4) | lo);
                    i += 2;
                    continue;
                }
            }
            byte[] utf = String.valueOf(c).getBytes(StandardCharsets.UTF_8);
            baos.write(utf, 0, utf.length);
        }
        return new String(baos.toByteArray(), StandardCharsets.UTF_8);
    }
    @Override public String toString() { return value; }
}
`,
    "androidx/media3/common/C.java": `package androidx.media3.common;
public final class C {
    public static final int LENGTH_UNSET = -1;
    public static final int RESULT_END_OF_INPUT = -1;
}
`,
    "androidx/media3/common/PlaybackException.java": `package androidx.media3.common;
public class PlaybackException extends Exception {
    public static final int ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE = 2008;
}
`,
    "androidx/media3/datasource/TransferListener.java": `package androidx.media3.datasource;
public interface TransferListener {}
`,
    "androidx/media3/datasource/DataSpec.java": `package androidx.media3.datasource;
import android.net.Uri;
import androidx.media3.common.C;
public final class DataSpec {
    public final Uri uri;
    public final long position;
    public final long length;
    public DataSpec(Uri uri) {
        this(uri, 0, C.LENGTH_UNSET);
    }
    public DataSpec(Uri uri, long position, long length) {
        this.uri = uri;
        this.position = position;
        this.length = length;
    }
    public Builder buildUpon() { return new Builder(uri, position, length); }
    public static final class Builder {
        private Uri uri;
        private long position;
        private long length = C.LENGTH_UNSET;
        public Builder() {}
        Builder(Uri uri, long position, long length) {
            this.uri = uri;
            this.position = position;
            this.length = length;
        }
        public Builder setUri(Uri uri) { this.uri = uri; return this; }
        public Builder setPosition(long position) { this.position = position; return this; }
        public Builder setLength(long length) { this.length = length; return this; }
        public Builder setKey(String key) { return this; }
        public DataSpec build() { return new DataSpec(uri, position, length); }
    }
}
`,
    "androidx/media3/datasource/DataSource.java": `package androidx.media3.datasource;
import android.net.Uri;
import java.io.IOException;
import java.util.Collections;
import java.util.List;
import java.util.Map;
public interface DataSource {
    interface Factory { DataSource createDataSource(); }
    void addTransferListener(TransferListener listener);
    long open(DataSpec dataSpec) throws IOException;
    int read(byte[] buffer, int offset, int length) throws IOException;
    Uri getUri();
    default Map<String, List<String>> getResponseHeaders() { return Collections.emptyMap(); }
    void close() throws IOException;
}
`,
    "androidx/media3/datasource/DataSourceException.java": `package androidx.media3.datasource;
import java.io.IOException;
public class DataSourceException extends IOException {
    public final int reason;
    public DataSourceException(int reason) { this.reason = reason; }
    public DataSourceException(String message, int reason) { super(message); this.reason = reason; }
    public DataSourceException(Throwable cause, int reason) { super(cause); this.reason = reason; }
}
`,
    "androidx/media3/datasource/HttpDataSource.java": `package androidx.media3.datasource;
import java.io.IOException;
import java.util.List;
import java.util.Map;
public interface HttpDataSource extends DataSource {
    class HttpDataSourceException extends DataSourceException {
        public HttpDataSourceException(String message, int reason) { super(message, reason); }
        public HttpDataSourceException(IOException cause, int reason) { super(cause, reason); }
    }
    class CleartextNotPermittedException extends HttpDataSourceException {
        public CleartextNotPermittedException(IOException cause) { super(cause, 2007); }
    }
    class InvalidResponseCodeException extends HttpDataSourceException {
        public final int responseCode;
        public final Map<String, List<String>> headerFields;
        public InvalidResponseCodeException(int responseCode, Map<String, List<String>> headerFields) {
            super("Response code: " + responseCode, 2004);
            this.responseCode = responseCode;
            this.headerFields = headerFields;
        }
    }
}
`,
    "androidx/media3/datasource/cache/ContentMetadata.java": `package androidx.media3.datasource.cache;
import androidx.media3.common.C;
public interface ContentMetadata {
    static long getContentLength(ContentMetadata meta) { return C.LENGTH_UNSET; }
}
`,
    "com/ntv/player/Media.java": `package com.ntv.player;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.json.JSONObject;
final class Media {
    final String url;
    final Map<String, String> headers;
    final String key;
    final List<Subtitle> subtitles;
    final String streamHint;
    final boolean live;
    final Map<String, String> responseHeaders;
    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt) {
        this(url, headers, key, connections, renewable, expiresAt, Collections.emptyList(), "auto", false, Collections.emptyMap());
    }
    Media(String url, Map<String, String> headers, String key, int connections, boolean renewable, long expiresAt,
            List<Subtitle> subtitles, String streamHint, boolean live, Map<String, String> responseHeaders) {
        this.url = url;
        this.headers = headers == null ? Collections.emptyMap() : headers;
        this.key = key == null || key.isEmpty() ? url : key;
        this.subtitles = subtitles == null ? Collections.emptyList() : subtitles;
        this.streamHint = streamHint == null ? "auto" : streamHint;
        this.live = live;
        this.responseHeaders = responseHeaders == null ? Collections.emptyMap() : responseHeaders;
    }
    static Media of(JSONObject o) { return null; }
    boolean isHls() {
        return "hls".equals(streamHint) || (url != null && url.toLowerCase(Locale.ROOT).contains(".m3u8"));
    }
    boolean isDash() {
        return "dash".equals(streamHint) || (url != null && url.toLowerCase(Locale.ROOT).contains(".mpd"));
    }
    boolean isLive() { return live; }
    static final class Subtitle {
        final String url;
        final String name;
        final String language;
        final String format;
        final Map<String, String> headers;
        final boolean isolateHeaders;
        Subtitle(String url, String name, String language, String format, Map<String, String> headers, boolean isolateHeaders) {
            this.url = url;
            this.name = name;
            this.language = language;
            this.format = format;
            this.headers = headers == null || headers.isEmpty() ? Collections.emptyMap() : new HashMap<>(headers);
            this.isolateHeaders = isolateHeaders || !this.headers.isEmpty();
        }
    }
}
`,
    "com/ntv/player/Http.java": `package com.ntv.player;
import android.content.Context;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Collections;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;
final class Http {
    static DataSource.Factory cachedReadOnly(Context context, Media media) {
        throw new UnsupportedOperationException("Android backend not available on desktop JVM");
    }
    static DataSource.Factory http(Map<String, String> headers) {
        throw new UnsupportedOperationException("Android backend not available on desktop JVM");
    }
    static Map<String, String> headers(JSONObject object) { return Collections.emptyMap(); }
    static JSONObject put(JSONObject object, String key, Object value) {
        try { object.put(key, value); } catch (JSONException ignored) {}
        return object;
    }
    static <T extends Throwable> T findCause(Throwable error, Class<T> type) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (type.isInstance(t)) return type.cast(t);
        }
        return null;
    }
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
    static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
        return sb.toString();
    }
}
`,
    "com/ntv/player/NtvInit.java": `package com.ntv.player;
import android.content.Context;
final class NtvInit {
    static Context context() { return new Context(); }
}
`,
    "com/ntv/player/Smb.java": `package com.ntv.player;
import androidx.media3.datasource.DataSource;
import java.util.Map;
final class Smb {
    static DataSource.Factory or(Map<String, String> headers, DataSource.Factory other) { return other; }
}
`,
    "com/ntv/player/Downloads.java": `package com.ntv.player;
import android.content.Context;
import androidx.media3.datasource.cache.ContentMetadata;
final class Downloads {
    interface CacheStub { ContentMetadata getContentMetadata(String key); }
    static CacheStub cache(Context context) { return key -> null; }
}
`,
    "com/ntv/player/StreamBridge.java": `package com.ntv.player;
final class StreamBridge {
    static String classifyError(Throwable t) { return "{\\"message\\":\\"" + t.getClass().getSimpleName() + "\\"}"; }
}
`,
  };
  const files = [];
  for (const [rel, content] of Object.entries(stubs)) {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    files.push(file);
  }
  return files;
}

main(() => {
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-disc-test-"));
  try {
    const stubsDir = path.join(work, "stubs");
    const classesDir = path.join(work, "classes");
    mkdirSync(classesDir, { recursive: true });
    const disc = path.join(android, "java", "com", "ntv", "player", "disc");
    const sources = [
      ...writeMedia3Stubs(stubsDir),
      ...["Bytes", "DiscException", "M2ts", "SectorCache", "Udf", "Iso9660", "Mpls", "DiscLayout", "DiscDataSource"].map((n) =>
        path.join(disc, `${n}.java`),
      ),
      // The disc code reads its texts through Texts (plain Java), tested here too
      path.join(android, "java", "com", "ntv", "player", "Texts.java"),
      path.join(android, "test", "com", "ntv", "player", "TestRunner.java"),
      path.join(android, "test", "com", "ntv", "player", "disc", "DiscTest.java"),
      path.join(android, "test", "com", "ntv", "player", "disc", "DiscDataSourceTest.java"),
      path.join(android, "test", "com", "ntv", "player", "TextsTest.java"),
      // Casting / local media proxy Range parsing, ad marker helper, loopback HTTP/1.1 proxies, and CoverExtractor
      path.join(android, "java", "com", "ntv", "player", "ByteRange.java"),
      path.join(android, "java", "com", "ntv", "player", "AdFilter.java"),
      path.join(android, "java", "com", "ntv", "player", "CastProxy.java"),
      path.join(android, "java", "com", "ntv", "player", "LocalMediaProxy.java"),
      path.join(android, "java", "com", "ntv", "player", "CoverExtractor.java"),
      path.join(android, "java", "com", "ntv", "player", "AudioPassthroughProbe.java"),
      path.join(android, "test", "com", "ntv", "player", "ByteRangeTest.java"),
      path.join(android, "test", "com", "ntv", "player", "CastProxyTest.java"),
      path.join(android, "test", "com", "ntv", "player", "LocalMediaProxyTest.java"),
      path.join(android, "test", "com", "ntv", "player", "CoverExtractorTest.java"),
      path.join(android, "test", "com", "ntv", "player", "AudioPassthroughProbeTest.java"),
    ];
    javac({ sources, out: classesDir, work });
    const fixtures = path.join(android, "..", "tests", "fixtures", "disc");
    const run = (mainClass, ...args) =>
      spawnSync(jdk("java"), ["-Dstdout.encoding=UTF-8", "-cp", classesDir, mainClass, ...args], { stdio: "inherit" }).status ?? 1;
    const discStatus = run("com.ntv.player.disc.DiscTest", fixtures);
    const dsStatus = run("com.ntv.player.disc.DiscDataSourceTest");
    const textsStatus = run("com.ntv.player.TextsTest");
    const rangeStatus = run("com.ntv.player.ByteRangeTest");
    const castStatus = run("com.ntv.player.CastProxyTest");
    const proxyStatus = run("com.ntv.player.LocalMediaProxyTest");
    const coverStatus = run("com.ntv.player.CoverExtractorTest");
    const passthroughStatus = run("com.ntv.player.AudioPassthroughProbeTest");
    process.exitCode = discStatus || dsStatus || textsStatus || rangeStatus || castStatus || proxyStatus || coverStatus || passthroughStatus;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
