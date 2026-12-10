package com.ntv.player;

import android.net.Uri;
import android.util.Log;
import androidx.annotation.Nullable;
import androidx.media3.exoplayer.hls.playlist.DefaultHlsPlaylistParserFactory;
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist;
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist;
import androidx.media3.exoplayer.hls.playlist.HlsPlaylist;
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory;
import androidx.media3.exoplayer.upstream.ParsingLoadable;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;

/**
 * HLS playlist parser factory that removes spliced ad segments in Rust ({@code ads.rs}) via raw UTF-8 {@code byte[]}
 * before handing the playlist to Media3's default parser.
 */
final class AdFilter implements HlsPlaylistParserFactory {
    private static final String TAG = "ntv.player";
    private static final byte[] ENDLIST = "#EXT-X-ENDLIST".getBytes(StandardCharsets.US_ASCII);
    private final HlsPlaylistParserFactory delegate = new DefaultHlsPlaylistParserFactory();

    @Override
    public ParsingLoadable.Parser<HlsPlaylist> createPlaylistParser() {
        return wrap(delegate.createPlaylistParser());
    }

    @Override
    public ParsingLoadable.Parser<HlsPlaylist> createPlaylistParser(
            HlsMultivariantPlaylist multivariantPlaylist, @Nullable HlsMediaPlaylist previousMediaPlaylist) {
        return wrap(delegate.createPlaylistParser(multivariantPlaylist, previousMediaPlaylist));
    }

    private static ParsingLoadable.Parser<HlsPlaylist> wrap(ParsingLoadable.Parser<HlsPlaylist> parser) {
        return (uri, input) -> parser.parse(uri, new ByteArrayInputStream(strip(uri, Http.readAll(input))));
    }

    /** Returns playlist bytes without ads, or the original bytes when nothing is removed. */
    static byte[] strip(Uri uri, byte[] bytes) {
        if (!hasEndlist(bytes)) return bytes;
        try {
            byte[] stripped = nativeStrip(uri.toString(), bytes);
            return stripped == null ? bytes : stripped;
        } catch (Throwable t) {
            Log.w(TAG, "stripping ads failed, playing as is", t);
            return bytes;
        }
    }

    /** Checks raw bytes for `#EXT-X-ENDLIST` (VOD marker), scanning the tail 256 bytes first with zero allocation. */
    static boolean hasEndlist(byte[] bytes) {
        int len = bytes.length;
        int tail = Math.max(0, len - 256);
        return containsBytes(bytes, tail, len) || (tail > 0 && containsBytes(bytes, 0, Math.min(len, tail + ENDLIST.length - 1)));
    }

    private static boolean containsBytes(byte[] bytes, int from, int to) {
        int limit = to - ENDLIST.length;
        outer:
        for (int i = from; i <= limit; i++) {
            for (int j = 0; j < ENDLIST.length; j++) if (bytes[i + j] != ENDLIST[j]) continue outer;
            return true;
        }
        return false;
    }

    /** Implemented in Rust (ntv-player's android.rs): returns the playlist UTF-8 bytes without ads, or null when nothing is removed. */
    private static native byte[] nativeStrip(String uri, byte[] bytes);
}
