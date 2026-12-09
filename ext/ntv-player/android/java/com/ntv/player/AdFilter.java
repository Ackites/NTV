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
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * The HLS playlist parser factory: before the default parser sees it, the ad segments a resource site spliced in are removed.
 *
 * <p>The recognition rules are in Rust (ntv-player's ads.rs); this reads out the raw UTF-8 bytes, checks for
 * {@code #EXT-X-ENDLIST} directly in bytes (tail-first), filters over JNI as raw {@code byte[]} (eliminating
 * four UTF-8 &lt;-&gt; UTF-16 transcodes) and hands the result to the default parser.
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
        return (uri, input) -> parser.parse(uri, new ByteArrayInputStream(filter(uri, readAll(input))));
    }

    /** The playlist bytes without ads, returned unchanged when there is nothing to remove (the downloader's {@link AdFreeDataSource} uses it too). */
    static byte[] strip(Uri uri, byte[] bytes) {
        return filter(uri, bytes);
    }

    private static byte[] filter(Uri uri, byte[] bytes) {
        if (!hasEndlist(bytes)) return bytes;
        try {
            byte[] stripped = nativeStrip(uri.toString(), bytes);
            return stripped == null ? bytes : stripped;
        } catch (Throwable t) {
            Log.w(TAG, "stripping ads failed, playing as is", t);
            return bytes;
        }
    }

    /** Checks the last 256 bytes first (where VOD playlists place `#EXT-X-ENDLIST`) before scanning from byte 0. */
    static boolean hasEndlist(byte[] bytes) {
        int len = bytes.length;
        if (len < ENDLIST.length) return false;
        int tail = Math.max(0, len - 256);
        if (indexOf(bytes, ENDLIST, tail, len) >= 0) return true;
        return tail > 0 && indexOf(bytes, ENDLIST, 0, Math.min(len, tail + ENDLIST.length - 1)) >= 0;
    }

    private static int indexOf(byte[] haystack, byte[] needle, int from, int to) {
        int limit = to - needle.length;
        byte first = needle[0];
        outer:
        for (int i = from; i <= limit; i++) {
            if (haystack[i] != first) continue;
            for (int j = 1; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) continue outer;
            }
            return i;
        }
        return -1;
    }

    /** Reads the whole input stream (InputStream.readAllBytes only exists from Android 13 on). */
    private static byte[] readAll(InputStream input) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(32 * 1024);
        byte[] buffer = new byte[16 * 1024];
        for (int n; (n = input.read(buffer)) != -1; ) out.write(buffer, 0, n);
        return out.toByteArray();
    }

    /** Implemented in Rust (ntv-player's android.rs): returns the playlist UTF-8 bytes without ads, or null when nothing is removed. */
    private static native byte[] nativeStrip(String uri, byte[] bytes);
}
