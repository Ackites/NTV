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
 * <p>The recognition rules are in Rust (ntv-player's ads.rs); this only reads out the text, filters it over JNI and hands it to the default parser.
 * It runs on ExoPlayer's loading thread, and anything going wrong with the filtering means playing the playlist as it is.
 */
final class AdFilter implements HlsPlaylistParserFactory {
    private static final String TAG = "ntv.player";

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
        String text = new String(bytes, StandardCharsets.UTF_8);
        if (!text.contains("#EXT-X-ENDLIST")) return bytes;
        try {
            String stripped = nativeStrip(uri.toString(), text);
            return stripped == null ? bytes : stripped.getBytes(StandardCharsets.UTF_8);
        } catch (Throwable t) {
            Log.w(TAG, "stripping ads failed, playing as is", t);
            return bytes;
        }
    }

    /** Reads the whole input stream (InputStream.readAllBytes only exists from Android 13 on). */
    private static byte[] readAll(InputStream input) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[16 * 1024];
        for (int n; (n = input.read(buffer)) != -1; ) out.write(buffer, 0, n);
        return out.toByteArray();
    }

    /** Implemented in Rust (ntv-player's android.rs): returns the playlist without ads, or null when there is nothing to remove. */
    private static native String nativeStrip(String uri, String text);
}
