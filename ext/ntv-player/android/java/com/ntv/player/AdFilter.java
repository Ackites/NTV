package com.ntv.player;

import android.net.Uri;
import android.util.Log;
import java.nio.charset.StandardCharsets;

/**
 * HLS ad-segment stripping helper backed by Rust ({@code ads.rs}), shared by offline downloads
 * ({@link AdFreeDataSource}), DLNA casting ({@link CastProxy}), and local playback ({@link LocalMediaProxy}).
 */
final class AdFilter {
    private static final String TAG = "ntv.player";
    private static final byte[] ENDLIST = "#EXT-X-ENDLIST".getBytes(StandardCharsets.US_ASCII);

    private AdFilter() {}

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
