package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.util.Log;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.HttpDataSource;
import com.ntv.player.disc.DiscDataSource;
import com.ntv.player.disc.DiscException;
import com.ntv.player.disc.DiscLayout;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Custom {@code ntv://} stream bridge called from Rust {@code mpv/stream.rs} ({@code mpv_stream_cb_add_ro}).
 *
 * <p>Wraps Media3's {@link DataSource} plumbing ({@link Http#cachedReadOnly} -> {@link TransferDataSource} /
 * {@link SmbDataSource} / OkHttp + {@link DiscDataSource}) so single files, multi-connection cloud-drive transfers,
 * live URL renewals, SMB2/3 shares, offline {@code SimpleCache} downloads, and Blu-ray / DVD ISO discs stream
 * directly into {@code libmpv} without loopback HTTP overhead.
 *
 * <p>Also fetches external subtitles with strict header isolation when requested, and asynchronously computes
 * the standard OpenSubtitles 64-bit media hash (first 64 KiB + last 64 KiB + byte length) on seekable single-file
 * streams.
 */
final class StreamBridge {
    private static final String TAG = "ntv.stream";
    /** Small forward skips up to 64 KiB drain from the open connection instead of tearing down and reopening HTTP/SMB. */
    private static final long DRAIN_SEEK_LIMIT = 64 * 1024;
    private static final int SCRATCH_SIZE = 64 * 1024;
    /** OpenSubtitles hash chunk size (64 KiB) and minimum eligible file length (128 KiB). */
    static final int OPENSUBTITLES_CHUNK_SIZE = 65_536;
    static final long OPENSUBTITLES_MIN_SIZE = 131_072L;

    private static final AtomicLong NEXT_ID = new AtomicLong(1);
    private static final Map<Long, StreamEntry> ENTRIES = new ConcurrentHashMap<>();
    private static final Map<Long, OpenStream> OPEN = new ConcurrentHashMap<>();
    private static final ExecutorService HASH_EXECUTOR = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "ntv-video-hash");
        t.setDaemon(true);
        return t;
    });

    interface VideoHashListener {
        void onVideoHash(String hash, long size);
    }

    private static final class StreamEntry {
        final Media media;
        final DiscDataSource.Factory factory;
        final VideoHashListener hashListener;
        final AtomicBoolean hashStarted = new AtomicBoolean(false);
        volatile boolean cancelled;
        volatile String lastErrorJson;

        StreamEntry(Context context, Media media, VideoHashListener hashListener) {
            this.media = media;
            this.factory = new DiscDataSource.Factory(Http.cachedReadOnly(context, media), media.url, media.key);
            this.hashListener = hashListener;
        }
    }

    private static final class OpenStream {
        final StreamEntry entry;
        final DataSource source;
        final byte[] scratch = new byte[SCRATCH_SIZE];
        long position;
        volatile boolean cancelled;
        volatile Thread activeThread;

        OpenStream(StreamEntry entry, DataSource source) {
            this.entry = entry;
            this.source = source;
        }
    }

    private StreamBridge() {}

    /** Registers a media episode for {@code ntv://} streaming and external subtitle fetching, returning its stream ID. */
    static long register(Context context, Media media) {
        return register(context, media, null);
    }

    /** Registers a media episode with an optional asynchronous OpenSubtitles {@link VideoHashListener}. */
    static long register(Context context, Media media, VideoHashListener hashListener) {
        long id = NEXT_ID.getAndIncrement();
        ENTRIES.put(id, new StreamEntry(context.getApplicationContext(), media, hashListener));
        return id;
    }

    /** Builds the {@code ntv://<id>/<hint>} URI passed to {@code libmpv}. */
    static String playbackUrl(long streamId, Media media) {
        String ext = extensionHint(media.key);
        if (ext == null) ext = extensionHint(media.url);
        // Let FFmpeg probe disc images purely from magic bytes (MPEG-TS for Blu-ray vs MPEG-PS for DVD).
        if (ext == null || ext.equals("iso")) return "ntv://" + streamId + "/stream";
        return "ntv://" + streamId + "/stream." + ext;
    }

    /** Removes a registered episode entry once playback stops or switches episodes. */
    static void unregister(long streamId) {
        if (streamId > 0) {
            StreamEntry removed = ENTRIES.remove(streamId);
            if (removed != null) removed.cancelled = true;
        }
    }

    // ---------------------------------------------------------------- JNI callbacks (called from Rust mpv/stream.rs)

    /** Opens a fresh {@link DataSource} at offset 0 and returns {@code long[]{openHandle, totalLength}}, or null on error. */
    static long[] open(long streamId) {
        StreamEntry entry = ENTRIES.get(streamId);
        if (entry == null) return null;
        DataSource source = entry.factory.createDataSource();
        try {
            long len = source.open(spec(entry.media, 0));
            long handle = NEXT_ID.getAndIncrement();
            OPEN.put(handle, new OpenStream(entry, source));
            maybeScheduleVideoHash(entry, len, source.getResponseHeaders());
            return new long[] {handle, len == C.LENGTH_UNSET ? -1L : len};
        } catch (Throwable t) {
            entry.lastErrorJson = classifyError(t);
            Log.w(TAG, "opening ntv://" + streamId + " failed: " + t.getMessage());
            closeQuietly(source);
            return null;
        }
    }

    /** Reads up to {@code len} bytes into a JNI direct {@link ByteBuffer}, returning bytes read, 0 on EOF, or -1 on error. */
    static int read(long openHandle, ByteBuffer dst, int len) {
        OpenStream stream = OPEN.get(openHandle);
        if (stream == null || stream.cancelled || len <= 0) return -1;
        stream.activeThread = Thread.currentThread();
        try {
            int want = Math.min(len, Math.min(dst.remaining(), stream.scratch.length));
            if (want <= 0) return 0;
            int n = stream.source.read(stream.scratch, 0, want);
            if (n == C.RESULT_END_OF_INPUT) return 0;
            if (n > 0) {
                dst.put(stream.scratch, 0, n);
                stream.position += n;
            }
            return n;
        } catch (Throwable t) {
            if (!stream.cancelled) {
                stream.entry.lastErrorJson = classifyError(t);
                Log.w(TAG, "reading ntv stream failed: " + t.getMessage());
            }
            return -1;
        } finally {
            stream.activeThread = null;
        }
    }

    /** Seeks to byte {@code offset} and returns the new offset, or -1 on error. */
    static long seek(long openHandle, long offset) {
        OpenStream stream = OPEN.get(openHandle);
        if (stream == null || stream.cancelled || offset < 0) return -1;
        if (offset == stream.position) return offset;
        stream.activeThread = Thread.currentThread();
        try {
            // Drain small forward jumps directly from the active connection to avoid reopening HTTP/SMB on probes.
            long delta = offset - stream.position;
            if (delta > 0 && delta <= DRAIN_SEEK_LIMIT) {
                long left = delta;
                while (left > 0 && !stream.cancelled) {
                    int n = stream.source.read(stream.scratch, 0, (int) Math.min(left, stream.scratch.length));
                    if (n <= 0) break;
                    stream.position += n;
                    left -= n;
                }
                if (left == 0) return stream.position;
            }
            closeQuietly(stream.source);
            if (stream.cancelled) return -1;
            stream.source.open(spec(stream.entry.media, offset));
            stream.position = offset;
            return offset;
        } catch (Throwable t) {
            if (!stream.cancelled) {
                stream.entry.lastErrorJson = classifyError(t);
                Log.w(TAG, "seeking ntv stream to " + offset + " failed: " + t.getMessage());
            }
            return -1;
        } finally {
            stream.activeThread = null;
        }
    }

    /** Marks the stream cancelled and interrupts any blocked network read so shutdown/seek never stalls. */
    static void cancel(long openHandle) {
        OpenStream stream = OPEN.get(openHandle);
        if (stream == null) return;
        stream.cancelled = true;
        Thread t = stream.activeThread;
        if (t != null) t.interrupt();
    }

    /** Closes and removes an open stream handle. */
    static void close(long openHandle) {
        OpenStream stream = OPEN.remove(openHandle);
        if (stream == null) return;
        stream.cancelled = true;
        closeQuietly(stream.source);
    }

    /** Atomically takes and clears the last classified error JSON recorded for {@code streamId}. */
    static String takeLastError(long streamId) {
        StreamEntry entry = ENTRIES.get(streamId);
        if (entry == null) return null;
        String err = entry.lastErrorJson;
        entry.lastErrorJson = null;
        return err;
    }

    /**
     * Returns Blu-ray MPLS PID -&gt; ISO 639-2 track language metadata as JSON ({@code {"4352":"eng"}})
     * once probed, {@code ""} when probed with no MPLS languages, or {@code null} before probing completes.
     */
    static String trackLanguages(long streamId) {
        StreamEntry entry = ENTRIES.get(streamId);
        if (entry == null) return null;
        DiscLayout layout = entry.factory.probe().layout();
        if (layout == null) return null;
        if (layout.trackLanguages.isEmpty()) return "";
        JSONObject obj = new JSONObject();
        for (Map.Entry<Integer, String> e : layout.trackLanguages.entrySet()) {
            Http.put(obj, Integer.toString(e.getKey()), e.getValue());
        }
        return obj.toString();
    }

    /**
     * Fetches an external subtitle over HTTP/HTTPS or SMB2/3, capped at {@code maxBytes}, returning a packed
     * binary envelope {@code [u32 BE contentTypeLen][contentType UTF-8][raw bytes]} or null on failure.
     *
     * <p>When {@code isolateHeaders} is true or {@code headersJson} contains subtitle-specific headers, the video's
     * request headers ({@code Cookie}, {@code Authorization}, {@code Referer}, custom headers) are NEVER forwarded.
     */
    static byte[] fetchSubtitle(long streamId, String url, String headersJson, boolean isolateHeaders, int maxBytes) {
        if (url == null || url.isEmpty() || maxBytes <= 0) return null;
        Map<String, String> ownHeaders = parseHeadersJson(headersJson);
        Map<String, String> headers;
        if (isolateHeaders || !ownHeaders.isEmpty()) {
            headers = ownHeaders;
        } else {
            StreamEntry entry = ENTRIES.get(streamId);
            headers = entry != null ? entry.media.headers : Collections.emptyMap();
        }
        DataSource source = Smb.or(headers, Http.http(headers)).createDataSource();
        try {
            source.open(new DataSpec(Uri.parse(url)));
            String contentType = firstHeader(source.getResponseHeaders(), "content-type");
            byte[] data = Http.readAll(source, null, 0, maxBytes);
            if (data.length > maxBytes) return null;
            return packSubtitleResponse(contentType, data);
        } catch (Throwable t) {
            Log.w(TAG, "fetching subtitle failed: " + url + " (" + t.getMessage() + ")");
            return null;
        } finally {
            closeQuietly(source);
        }
    }

    // ---------------------------------------------------------------- OpenSubtitles 64-bit videoHash

    private static void maybeScheduleVideoHash(StreamEntry entry, long fileSize, Map<String, List<String>> headers) {
        if (entry.hashListener == null || entry.cancelled) return;
        if (fileSize < OPENSUBTITLES_MIN_SIZE) return;
        if (entry.media.isHls() || entry.media.isDash() || entry.media.isLive()
                || entry.media.isDirectProtocol() || entry.media.isDiscImage()) {
            return;
        }
        if (entry.factory.probe().isDisc()) return;
        if (isRangeForbidden(headers)) return;
        if (!entry.hashStarted.compareAndSet(false, true)) return;

        boolean knownSeekable = Smb.isSmb(entry.media.url)
                || isLoopbackUrl(entry.media.url)
                || headers == null
                || headers.isEmpty()
                || hasByteRangeHeader(headers);

        HASH_EXECUTOR.execute(() -> {
            try {
                if (entry.cancelled) return;
                byte[] head = readChunkViaDataSource(entry, 0L, OPENSUBTITLES_CHUNK_SIZE);
                if (head == null || entry.cancelled) return;
                long tailOffset = fileSize - OPENSUBTITLES_CHUNK_SIZE;
                byte[] tail = knownSeekable
                        ? readChunkViaDataSource(entry, tailOffset, OPENSUBTITLES_CHUNK_SIZE)
                        : readStrictHttpRangeChunk(entry.media, tailOffset, OPENSUBTITLES_CHUNK_SIZE);
                if (tail == null || entry.cancelled) return;
                String hash = computeOpenSubtitlesHash(fileSize, head, tail);
                if (hash != null && !entry.cancelled) {
                    entry.hashListener.onVideoHash(hash, fileSize);
                }
            } catch (Throwable t) {
                Log.d(TAG, "async videoHash skipped: " + t.getMessage());
            }
        });
    }

    private static byte[] readChunkViaDataSource(StreamEntry entry, long position, int length) throws IOException {
        DataSource ds = entry.factory.createDataSource();
        try {
            DataSpec.Builder b = new DataSpec.Builder()
                    .setUri(Uri.parse(entry.media.url))
                    .setPosition(position)
                    .setLength(length);
            if (!entry.media.isHls() && !entry.media.isDash() && entry.media.key != null) b.setKey(entry.media.key);
            ds.open(b.build());
            byte[] buf = new byte[length];
            int total = 0;
            while (total < length) {
                if (entry.cancelled) return null;
                int n = ds.read(buf, total, length - total);
                if (n == C.RESULT_END_OF_INPUT) return null;
                total += n;
            }
            return buf;
        } finally {
            closeQuietly(ds);
        }
    }

    /**
     * Reads a tail chunk over HTTP(S) only if the server honors {@code 206 Partial Content}, preventing
     * accidental full-file downloads on non-seekable HTTP endpoints that omit {@code Accept-Ranges}.
     */
    private static byte[] readStrictHttpRangeChunk(Media media, long position, int length) throws IOException {
        OkHttpClient client = Http.updates().newBuilder()
                .readTimeout(10, TimeUnit.SECONDS)
                .build();
        Request.Builder req = new Request.Builder()
                .url(media.url)
                .header("Range", "bytes=" + position + "-" + (position + length - 1));
        for (Map.Entry<String, String> e : media.headers.entrySet()) {
            if (!e.getKey().equalsIgnoreCase("Range")) req.header(e.getKey(), e.getValue());
        }
        try (Response resp = client.newCall(req.build()).execute()) {
            if (resp.code() != 206) return null;
            ResponseBody body = resp.body();
            if (body == null) return null;
            InputStream in = body.byteStream();
            byte[] buf = new byte[length];
            int total = 0;
            while (total < length) {
                int n = in.read(buf, total, length - total);
                if (n < 0) return null;
                total += n;
            }
            return buf;
        }
    }

    /** Computes the standard OpenSubtitles 64-bit hash (16-char zero-padded lowercase hex). */
    static String computeOpenSubtitlesHash(long fileSize, byte[] head, byte[] tail) {
        if (fileSize < OPENSUBTITLES_MIN_SIZE
                || head == null || head.length != OPENSUBTITLES_CHUNK_SIZE
                || tail == null || tail.length != OPENSUBTITLES_CHUNK_SIZE) {
            return null;
        }
        long hash = fileSize + sumLittleEndian64(head) + sumLittleEndian64(tail);
        return String.format(Locale.ROOT, "%016x", hash);
    }

    private static long sumLittleEndian64(byte[] buf) {
        long sum = 0L;
        for (int i = 0; i < buf.length; i += 8) {
            long word = ((long) buf[i] & 0xFFL)
                    | (((long) buf[i + 1] & 0xFFL) << 8)
                    | (((long) buf[i + 2] & 0xFFL) << 16)
                    | (((long) buf[i + 3] & 0xFFL) << 24)
                    | (((long) buf[i + 4] & 0xFFL) << 32)
                    | (((long) buf[i + 5] & 0xFFL) << 40)
                    | (((long) buf[i + 6] & 0xFFL) << 48)
                    | (((long) buf[i + 7] & 0xFFL) << 56);
            sum += word;
        }
        return sum;
    }

    private static boolean isRangeForbidden(Map<String, List<String>> headers) {
        String accept = firstHeader(headers, "accept-ranges");
        return accept != null && accept.toLowerCase(Locale.ROOT).contains("none");
    }

    private static boolean hasByteRangeHeader(Map<String, List<String>> headers) {
        String accept = firstHeader(headers, "accept-ranges");
        if (accept != null && accept.toLowerCase(Locale.ROOT).contains("bytes")) return true;
        return firstHeader(headers, "content-range") != null;
    }

    private static boolean isLoopbackUrl(String url) {
        if (url == null) return false;
        Uri uri = Uri.parse(url);
        String host = uri.getHost();
        return "127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host) || "::1".equals(host);
    }

    // ---------------------------------------------------------------- Helpers

    private static byte[] packSubtitleResponse(String contentType, byte[] data) {
        byte[] ct = contentType != null ? contentType.getBytes(StandardCharsets.UTF_8) : new byte[0];
        byte[] out = new byte[4 + ct.length + data.length];
        out[0] = (byte) ((ct.length >>> 24) & 0xFF);
        out[1] = (byte) ((ct.length >>> 16) & 0xFF);
        out[2] = (byte) ((ct.length >>> 8) & 0xFF);
        out[3] = (byte) (ct.length & 0xFF);
        System.arraycopy(ct, 0, out, 4, ct.length);
        System.arraycopy(data, 0, out, 4 + ct.length, data.length);
        return out;
    }

    private static Map<String, String> parseHeadersJson(String json) {
        if (json == null || json.isEmpty()) return Collections.emptyMap();
        try {
            return Http.headers(new JSONObject(json));
        } catch (JSONException ignored) {
            return Collections.emptyMap();
        }
    }

    static String firstHeader(Map<String, List<String>> headers, String target) {
        if (headers == null) return null;
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(target) && e.getValue() != null) {
                for (String value : e.getValue()) {
                    if (value != null && !value.trim().isEmpty()) return value.trim();
                }
            }
        }
        return null;
    }

    /** Classifies any I/O, HTTP, SMB, or disc exception into JSON matching {@code lib/playback-error.ts}. */
    static String classifyError(Throwable error) {
        JSONObject data = new JSONObject();
        String message = error.getMessage() != null ? error.getMessage() : error.getClass().getSimpleName();
        Http.put(data, "message", message);

        String smbReason = Smb.reasonOf(error);
        String discReason = DiscException.reasonOf(error);
        if (smbReason != null) {
            Http.put(data, "code", "ERROR_CODE_IO_UNSPECIFIED");
            Http.put(data, "reason", smbReason);
            return data.toString();
        }
        if (discReason != null) {
            Http.put(data, "code", "ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED");
            Http.put(data, "reason", discReason);
            return data.toString();
        }

        HttpDataSource.InvalidResponseCodeException http =
                Http.findCause(error, HttpDataSource.InvalidResponseCodeException.class);
        if (http != null && http.responseCode > 0) {
            Http.put(data, "code", "ERROR_CODE_IO_BAD_HTTP_STATUS");
            Http.put(data, "status", http.responseCode);
            return data.toString();
        }
        if (Http.findCause(error, SocketTimeoutException.class) != null) {
            Http.put(data, "code", "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT");
            return data.toString();
        }
        if (Http.findCause(error, UnknownHostException.class) != null
                || Http.findCause(error, ConnectException.class) != null) {
            Http.put(data, "code", "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED");
            return data.toString();
        }
        if (Http.findCause(error, InterruptedIOException.class) != null) {
            Http.put(data, "code", "ERROR_CODE_TIMEOUT");
            return data.toString();
        }
        Http.put(data, "code", "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED");
        return data.toString();
    }

    private static DataSpec spec(Media media, long position) {
        DataSpec.Builder b = new DataSpec.Builder()
                .setUri(Uri.parse(media.url))
                .setPosition(position)
                .setLength(C.LENGTH_UNSET);
        if (!media.isHls() && !media.isDash() && media.key != null) b.setKey(media.key);
        return b.build();
    }

    private static String extensionHint(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        String path = raw.split("[?#]", 2)[0];
        int slash = path.lastIndexOf('/');
        String name = slash >= 0 ? path.substring(slash + 1) : path;
        int dot = name.lastIndexOf('.');
        if (dot <= 0 || dot == name.length() - 1) return null;
        String ext = name.substring(dot + 1).toLowerCase(Locale.ROOT);
        if (ext.length() > 8) return null;
        for (int i = 0; i < ext.length(); i++) {
            char c = ext.charAt(i);
            if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))) return null;
        }
        return ext;
    }

    private static void closeQuietly(DataSource source) {
        try {
            source.close();
        } catch (IOException | RuntimeException ignored) {
            // Already closed or cancelled
        }
    }
}
