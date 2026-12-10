package com.ntv.player;

import android.net.Uri;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Data source wrapper for offline downloads: detects HLS playlists (by extension, Content-Type, or {@code #EXTM3U}
 * magic on offset-0 opens) and strips ad segments through {@link AdFilter#strip}. Everything else passes through.
 */
final class AdFreeDataSource implements DataSource {
    private static final int MAX_PLAYLIST = 8 * 1024 * 1024;
    private static final byte[] MAGIC = "#EXTM3U".getBytes(StandardCharsets.US_ASCII);

    private final DataSource upstream;
    @Nullable private byte[] buffer;
    private int bufferPos;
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
        byte[] head = null;
        int got = 0;
        if (!looksLikePlaylist(spec.uri, upstream.getResponseHeaders())) {
            // Peek MAGIC + up to 3 UTF-8 BOM bytes; non-playlists replay these bytes then pass through.
            head = new byte[MAGIC.length + 3];
            while (got < head.length) {
                int r = upstream.read(head, got, head.length - got);
                if (r == C.RESULT_END_OF_INPUT) break;
                got += r;
            }
            if (!startsWithMagic(head, got)) return passBack(Arrays.copyOf(head, got), length);
        }
        byte[] all = Http.readAll(upstream, head, got, MAX_PLAYLIST);
        if (all.length > MAX_PLAYLIST) return passBack(all, length);
        buffer = AdFilter.strip(spec.uri, all);
        return buffer.length;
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

    private static boolean startsWithMagic(byte[] head, int len) {
        int start = len >= 3 && (head[0] & 0xff) == 0xEF && (head[1] & 0xff) == 0xBB && (head[2] & 0xff) == 0xBF ? 3 : 0;
        if (len - start < MAGIC.length) return false;
        for (int i = 0; i < MAGIC.length; i++) if (head[start + i] != MAGIC[i]) return false;
        return true;
    }
}
