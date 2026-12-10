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
import java.io.InterruptedIOException;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.ByteBuffer;
import java.util.Collections;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;

/**
 * Custom {@code ntv://} stream bridge called from Rust {@code mpv/stream.rs} ({@code mpv_stream_cb_add_ro}).
 *
 * <p>Wraps Media3's {@link DataSource} plumbing ({@link Http#cachedReadOnly} → {@link TransferDataSource} /
 * {@link SmbDataSource} / OkHttp + {@link DiscDataSource}) so single files, multi-connection cloud-drive transfers,
 * live URL renewals, SMB2/3 shares, offline {@code SimpleCache} downloads, and Blu-ray / DVD ISO discs stream
 * directly into {@code libmpv} without loopback HTTP overhead.
 */
final class StreamBridge {
    private static final String TAG = "ntv.stream";
    /** Small forward skips up to 64 KiB drain from the open connection instead of tearing down and reopening HTTP/SMB. */
    private static final long DRAIN_SEEK_LIMIT = 64 * 1024;
    private static final int SCRATCH_SIZE = 64 * 1024;

    private static final AtomicLong NEXT_ID = new AtomicLong(1);
    private static final Map<Long, StreamEntry> ENTRIES = new ConcurrentHashMap<>();
    private static final Map<Long, OpenStream> OPEN = new ConcurrentHashMap<>();

    private static final class StreamEntry {
        final Media media;
        final DiscDataSource.Factory factory;
        volatile String lastErrorJson;

        StreamEntry(Context context, Media media) {
            this.media = media;
            this.factory = new DiscDataSource.Factory(Http.cachedReadOnly(context, media), media.url, media.key);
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
        long id = NEXT_ID.getAndIncrement();
        ENTRIES.put(id, new StreamEntry(context.getApplicationContext(), media));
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
        if (streamId > 0) ENTRIES.remove(streamId);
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
     * Fetches an external subtitle over HTTP/HTTPS (with episode headers &amp; cross-origin credential stripping)
     * or SMB2/3, capped at {@code maxBytes}. Returns null on failure.
     */
    static byte[] fetchSubtitle(long streamId, String url, int maxBytes) {
        if (url == null || url.isEmpty() || maxBytes <= 0) return null;
        StreamEntry entry = ENTRIES.get(streamId);
        Map<String, String> headers = entry != null ? entry.media.headers : Collections.emptyMap();
        DataSource source = Smb.or(headers, Http.http(headers)).createDataSource();
        try {
            source.open(new DataSpec(Uri.parse(url)));
            byte[] data = Http.readAll(source, null, 0, maxBytes);
            return data.length <= maxBytes ? data : null;
        } catch (Throwable t) {
            Log.w(TAG, "fetching subtitle failed: " + url + " (" + t.getMessage() + ")");
            return null;
        } finally {
            closeQuietly(source);
        }
    }

    // ---------------------------------------------------------------- Helpers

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
