package com.ntv.player;

import android.net.Uri;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Ad stripping at the data source layer: if what is read is an HLS playlist it is read whole and handed out after {@link AdFilter#strip} removes the ad segments; everything else passes through.
 *
 * <p>Downloads use it: what goes into the cache is the ad-free playlist, the downloader never fetches ad segments and offline playback is clean too.
 * (Media3's downloader only accepts its own final playlist parser and cannot swap parsers the way playback can.)
 *
 * <p>Whether it is a playlist is decided by the response's Content-Type holding mpegurl, the URL ending in .m3u8, or the start being {@code #EXTM3U}.
 * Only reads from the beginning are handled; a read resumed from the middle (a non-zero position) passes through. A playlist larger than {@link #MAX_PLAYLIST} passes through too.
 */
final class AdFreeDataSource implements DataSource {
    /** The size limit of a playlist (bytes): larger ones are not treated as playlists. */
    private static final int MAX_PLAYLIST = 8 * 1024 * 1024;
    private static final byte[] MAGIC = "#EXTM3U".getBytes();

    private final DataSource upstream;
    /** The bytes read into memory but not handed out yet: the whole filtered playlist, or the head read while deciding. */
    @Nullable private byte[] buffer;
    private int bufferPos;
    /** Whether to go on reading upstream once the buffer is handed out (when the head showed it is not a playlist). */
    private boolean passthroughAfterBuffer;

    AdFreeDataSource(DataSource upstream) {
        this.upstream = upstream;
    }

    @Override
    public void addTransferListener(TransferListener listener) {
        upstream.addTransferListener(listener);
    }

    @Override
    public long open(DataSpec spec) throws IOException {
        buffer = null;
        bufferPos = 0;
        passthroughAfterBuffer = false;
        long length = upstream.open(spec);
        if (spec.position != 0) return length;
        boolean declared = looksLikePlaylist(spec.uri, upstream.getResponseHeaders());
        if (!declared) {
            // Nothing declared: a few bytes of the head are read to decide, and if it is not a playlist those bytes are handed out first and the rest passes through
            byte[] head = readUpTo(MAGIC.length);
            if (!startsWithMagic(head)) {
                buffer = head;
                passthroughAfterBuffer = true;
                return length;
            }
            byte[] all = concat(head, readAll(MAX_PLAYLIST));
            return all.length > MAX_PLAYLIST ? passBack(all, length) : serve(spec.uri, all);
        }
        byte[] all = readAll(MAX_PLAYLIST);
        return all.length > MAX_PLAYLIST ? passBack(all, length) : serve(spec.uri, all);
    }

    @Override
    public int read(byte[] target, int offset, int length) throws IOException {
        if (length == 0) return 0;
        if (buffer != null && bufferPos < buffer.length) {
            int n = Math.min(length, buffer.length - bufferPos);
            System.arraycopy(buffer, bufferPos, target, offset, n);
            bufferPos += n;
            return n;
        }
        if (buffer != null && !passthroughAfterBuffer) return C.RESULT_END_OF_INPUT;
        return upstream.read(target, offset, length);
    }

    @Nullable
    @Override
    public Uri getUri() {
        return upstream.getUri();
    }

    @Override
    public Map<String, List<String>> getResponseHeaders() {
        return upstream.getResponseHeaders();
    }

    @Override
    public void close() throws IOException {
        buffer = null;
        upstream.close();
    }

    /** Hands out the whole filtered playlist, its length being the filtered one. */
    private long serve(Uri uri, byte[] playlist) {
        buffer = AdFilter.strip(uri, playlist);
        bufferPos = 0;
        passthroughAfterBuffer = false;
        return buffer.length;
    }

    /** It is a playlist but too large: what was read is handed out first and the rest passes through (unfiltered). */
    private long passBack(byte[] read, long length) {
        buffer = read;
        passthroughAfterBuffer = true;
        return length;
    }

    private static boolean looksLikePlaylist(Uri uri, Map<String, List<String>> headers) {
        String path = uri.getPath();
        if (path != null && path.toLowerCase(Locale.ROOT).endsWith(".m3u8")) return true;
        for (Map.Entry<String, List<String>> e : headers.entrySet()) {
            if (e.getKey() == null || !"content-type".equalsIgnoreCase(e.getKey())) continue;
            for (String v : e.getValue()) {
                if (v != null && v.toLowerCase(Locale.ROOT).contains("mpegurl")) return true;
            }
        }
        return false;
    }

    private static boolean startsWithMagic(byte[] head) {
        // Skip the UTF-8 BOM
        int start = head.length >= 3 && (head[0] & 0xff) == 0xEF && (head[1] & 0xff) == 0xBB && (head[2] & 0xff) == 0xBF ? 3 : 0;
        if (head.length - start < MAGIC.length) return false;
        for (int i = 0; i < MAGIC.length; i++) if (head[start + i] != MAGIC[i]) return false;
        return true;
    }

    /** Reads n bytes (or up to the end). */
    private byte[] readUpTo(int n) throws IOException {
        byte[] out = new byte[n + 3];
        int got = 0;
        // Three more bytes for a possible BOM
        while (got < out.length) {
            int r = upstream.read(out, got, out.length - got);
            if (r == C.RESULT_END_OF_INPUT) break;
            got += r;
        }
        byte[] exact = new byte[got];
        System.arraycopy(out, 0, exact, 0, got);
        return exact;
    }

    /** Reads to the end, stopping beyond `max` and returning what was read (a length above `max` means it did not finish). */
    private byte[] readAll(int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] chunk = new byte[16 * 1024];
        while (out.size() <= max) {
            int r = upstream.read(chunk, 0, chunk.length);
            if (r == C.RESULT_END_OF_INPUT) break;
            out.write(chunk, 0, r);
        }
        return out.toByteArray();
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }
}
