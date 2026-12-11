package com.ntv.player;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.media.MediaDataSource;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.util.Base64;
import android.util.Log;
import androidx.exifinterface.media.ExifInterface;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSourceException;
import androidx.media3.datasource.DataSpec;
import com.ntv.player.disc.DiscDataSource;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Collections;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Android 4-layer cover extractor and image transcoder called over JNI by Rust's {@code Covers}
 * module and {@link NtvPlayerView#captureCover(String)}.
 *
 * <ul>
 *   <li><b>Layer 1 ({@link #fetchImage})</b>: fetches sidecar cover images over {@code http(s)://}
 *       (OkHttp with cross-origin credential stripping) or {@code smb://} ({@link SmbDataSource}),
 *       downscales via {@link BitmapFactory} {@code inSampleSize} to {@code <= 640px} JPEG q82, and
 *       writes atomically into {@code <cacheDir>/ntv-covers/<key>.jpg}.
 *   <li><b>Layers 2 &amp; 3 ({@link #extractVideo})</b>: wraps {@link Http#cachedReadOnly} +
 *       {@link SmbDataSource} + {@link DiscDataSource} in {@link DataSourceMediaDataSource} and
 *       feeds {@link MediaMetadataRetriever}: prefers instant {@code getEmbeddedPicture()} (Layer 2),
 *       otherwise extracts a scaled keyframe at 12% of duration (Layer 3), returning {@code durationMs}.
 *   <li><b>Layer 4a ({@link #saveCustom})</b> &amp; <b>Layer 4b ({@link #finalizeCapturedCover})</b>:
 *       validates, orients, and downscales custom gallery picks or {@code libmpv} frame captures to
 *       {@code <= 640px} JPEG q82 inside persistent {@code <filesDir>/ntv-covers/<key>.jpg}.
 * </ul>
 */
public final class CoverExtractor {
    private static final String TAG = "ntv.covers";
    static final String COVERS_SUBDIR = "ntv-covers";
    static final int MAX_KEY_LEN = 128;
    static final int MAX_COVER_EDGE = 640;
    static final int FRAME_MAX_WIDTH = 480;
    static final int FRAME_MAX_HEIGHT = 270;
    static final int JPEG_QUALITY = 82;
    /** Maximum remote image download or custom image input size before downscaling (16 MiB). */
    static final int MAX_IMAGE_INPUT_BYTES = 16 * 1024 * 1024;
    /** Maximum forward skip drained on the active DataSource before reopening at the target offset. */
    static final long DRAIN_SEEK_LIMIT = 32 * 1024;
    /** Monotonic counter for atomic temporary files and frame-capture scratch files. */
    private static final AtomicLong TEMP_SEQ = new AtomicLong(0);

    private CoverExtractor() {}

    /** Returns {@code {"cacheDir": "...", "customDir": "..."}} for Rust's two-tier {@code CoverStore}. */
    public static String dirs() {
        Context context = NtvInit.context();
        JSONObject out = new JSONObject();
        Http.put(out, "cacheDir", cacheDir(context).getAbsolutePath());
        Http.put(out, "customDir", customDir(context).getAbsolutePath());
        return out.toString();
    }

    /** Returns the Layer 1–3 automatic cover cache directory ({@code <cacheDir>/ntv-covers}). */
    static File cacheDir(Context context) {
        return new File(context.getCacheDir(), COVERS_SUBDIR);
    }

    /** Returns the persistent Layer 4 custom cover directory ({@code <filesDir>/ntv-covers}). */
    static File customDir(Context context) {
        return new File(context.getFilesDir(), COVERS_SUBDIR);
    }

    /** Allocates a unique hidden scratch path under {@code <cacheDir>/ntv-covers} for {@code libmpv} screenshot capture. */
    static File tempCaptureFile(Context context, String cleanKey) throws IOException {
        File dir = cacheDir(context);
        if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("Unable to create cover capture directory");
        }
        return new File(dir, ".tmp-cap-" + TEMP_SEQ.incrementAndGet() + "-" + cleanKey + ".jpg");
    }

    /**
     * Layer 1: downloads a remote sidecar cover image, downscales to {@code <= 640px} JPEG q82,
     * and writes atomically into the auto cache directory.
     */
    public static String fetchImage(String key, String url, String headersJson) {
        String cleanKey = sanitizeKey(key);
        if (cleanKey == null) return fetchError("Invalid cover key");
        String cleanUrl = validateRemoteUrl(url);
        if (cleanUrl == null) return fetchError("Unsupported cover URL");

        Map<String, String> headers = parseHeadersJson(headersJson);
        DataSource source = Smb.or(headers, Http.http(headers)).createDataSource();
        try {
            source.open(new DataSpec(Uri.parse(cleanUrl)));
            byte[] raw = Http.readAll(source, null, 0, MAX_IMAGE_INPUT_BYTES);
            if (raw.length == 0) return fetchError("Empty image response");
            if (raw.length > MAX_IMAGE_INPUT_BYTES) return fetchError("Image exceeds 16 MiB limit");
            if (!isSupportedImageHeader(raw, raw.length)) return fetchError("Unsupported image format");

            byte[] jpeg = decodeAndTranscodeToJpeg(raw, MAX_COVER_EDGE);
            if (jpeg == null || jpeg.length == 0) return fetchError("Failed to decode image");

            writeAtomically(cacheDir(NtvInit.context()), cleanKey + ".jpg", jpeg);
            JSONObject ok = new JSONObject();
            Http.put(ok, "ok", true);
            Http.put(ok, "bytes", jpeg.length);
            return ok.toString();
        } catch (Throwable t) {
            Log.d(TAG, "fetchImage failed for " + cleanKey + ": " + errorMessageOf(t));
            return fetchError(errorMessageOf(t));
        } finally {
            closeQuietly(source);
        }
    }

    /**
     * Layers 2 &amp; 3: probes a remote or cached video stream via {@link DataSourceMediaDataSource}
     * and {@link MediaMetadataRetriever}, extracting embedded artwork first or a 12%-offset scaled
     * keyframe thumbnail into the auto cache directory.
     */
    public static String extractVideo(String key, String url, String headersJson) {
        String cleanKey = sanitizeKey(key);
        if (cleanKey == null) return extractError("Invalid cover key");
        String cleanUrl = validateRemoteUrl(url);
        if (cleanUrl == null) return extractError("Unsupported video URL");

        Map<String, String> headers = parseHeadersJson(headersJson);
        Media media = new Media(cleanUrl, headers, cleanUrl, 1, false, 0L);
        if (media.isHls() || media.isDash()) {
            return extractError("Unsupported playlist container");
        }

        Context context = NtvInit.context();
        DiscDataSource.Factory factory =
                new DiscDataSource.Factory(Http.cachedReadOnly(context, media), media.url, media.key);
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        DataSourceMediaDataSource dataSource = new DataSourceMediaDataSource(factory, media);
        try {
            retriever.setDataSource(dataSource);
            Long durationMs = parseDurationMs(
                    retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION));

            // Layer 2: instant embedded cover picture (MP4 covr / MKV attachment), zero video decode.
            byte[] embedded = retriever.getEmbeddedPicture();
            if (embedded != null && embedded.length > 0 && embedded.length <= MAX_IMAGE_INPUT_BYTES
                    && isSupportedImageHeader(embedded, embedded.length)) {
                byte[] jpeg = decodeAndTranscodeToJpeg(embedded, MAX_COVER_EDGE);
                if (jpeg != null && jpeg.length > 0) {
                    writeAtomically(cacheDir(context), cleanKey + ".jpg", jpeg);
                    return extractOk("embedded", durationMs);
                }
            }

            // Layer 3: scaled sync keyframe at 12% of duration (falling back to time 0 if needed).
            long targetUs = computeFrameTimeUs(durationMs);
            Bitmap frame = extractScaledFrame(retriever, targetUs);
            if (frame == null && targetUs > 0L) {
                frame = extractScaledFrame(retriever, 0L);
            }
            if (frame == null) {
                return extractError("No decodable video frame");
            }
            try {
                byte[] jpeg = encodeBitmapToJpeg(frame, MAX_COVER_EDGE);
                if (jpeg == null || jpeg.length == 0) {
                    return extractError("Failed to encode video frame");
                }
                writeAtomically(cacheDir(context), cleanKey + ".jpg", jpeg);
                return extractOk("frame", durationMs);
            } finally {
                frame.recycle();
            }
        } catch (Throwable t) {
            Log.d(TAG, "extractVideo failed for " + cleanKey + ": " + errorMessageOf(t));
            return extractError(errorMessageOf(t));
        } finally {
            try {
                retriever.release();
            } catch (Throwable ignored) {
                // Best-effort MediaMetadataRetriever release
            }
            closeQuietly(dataSource);
        }
    }

    /**
     * Layer 4a: validates base64 image data, applies EXIF orientation, downscales to {@code <= 640px}
     * JPEG q82, and writes atomically into the persistent custom cover directory.
     */
    public static String saveCustom(String key, String imageBase64) {
        String cleanKey = sanitizeKey(key);
        if (cleanKey == null) return fetchError("Invalid cover key");
        if (imageBase64 == null || imageBase64.isEmpty()) return fetchError("Cover image is empty");

        String body = stripImageDataUriPrefix(imageBase64.trim());
        // Upper-bound guard on base64 length (~4/3x raw size plus whitespace margin) before decoding.
        if (body.length() > (MAX_IMAGE_INPUT_BYTES / 3) * 4 + 4096) {
            return fetchError("Image exceeds 16 MiB limit");
        }
        try {
            byte[] raw = Base64.decode(body, Base64.DEFAULT);
            if (raw == null || raw.length == 0) return fetchError("Cover image is empty");
            if (raw.length > MAX_IMAGE_INPUT_BYTES) return fetchError("Image exceeds 16 MiB limit");
            if (!isSupportedImageHeader(raw, raw.length)) return fetchError("Unsupported image format");

            byte[] jpeg = decodeAndTranscodeToJpeg(raw, MAX_COVER_EDGE);
            if (jpeg == null || jpeg.length == 0) return fetchError("Failed to decode image");

            writeAtomically(customDir(NtvInit.context()), cleanKey + ".jpg", jpeg);
            JSONObject ok = new JSONObject();
            Http.put(ok, "ok", true);
            Http.put(ok, "bytes", jpeg.length);
            return ok.toString();
        } catch (Throwable t) {
            return fetchError(errorMessageOf(t));
        }
    }

    /**
     * Layer 4b: downscales a temporary screenshot captured by {@code libmpv} to {@code <= 640px}
     * JPEG q82, saves it atomically into {@code <filesDir>/ntv-covers/<key>.jpg}, and ALWAYS
     * deletes {@code tmpPath} in {@code finally}.
     */
    public static String finalizeCapturedCover(String tmpPath, String key) {
        File tmpFile = tmpPath != null && !tmpPath.isEmpty() ? new File(tmpPath) : null;
        try {
            String cleanKey = sanitizeKey(key);
            if (cleanKey == null) return fetchError("Invalid cover key");
            if (tmpFile == null || !tmpFile.isFile() || tmpFile.length() <= 0) {
                return fetchError("Captured frame file is missing");
            }
            byte[] jpeg = decodeFileAndTranscodeToJpeg(tmpFile, MAX_COVER_EDGE);
            if (jpeg == null || jpeg.length == 0) {
                return fetchError("Failed to decode captured frame");
            }
            writeAtomically(customDir(NtvInit.context()), cleanKey + ".jpg", jpeg);
            JSONObject ok = new JSONObject();
            Http.put(ok, "ok", true);
            Http.put(ok, "bytes", jpeg.length);
            return ok.toString();
        } catch (Throwable t) {
            return fetchError(errorMessageOf(t));
        } finally {
            if (tmpFile != null && tmpFile.exists() && !tmpFile.delete()) {
                Log.w(TAG, "could not delete temporary cover capture: " + tmpFile.getName());
            }
        }
    }

    // ---------------------------------------------------------------- Pure Helpers (JVM-tested)

    /** Validates a cover key strictly against {@code [a-zA-Z0-9_-]{1,128}} (excluding Windows reserved names). */
    static String sanitizeKey(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_KEY_LEN) return null;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z')
                    || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9')
                    || c == '_'
                    || c == '-';
            if (!ok) return null;
        }
        if (isWindowsReserved(raw)) return null;
        return raw;
    }

    /** Validates that {@code raw} is a non-empty {@code http://}, {@code https://}, or {@code smb://} URL with host. */
    static String validateRemoteUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c < 0x20 || c == 0x7f) return null;
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (!lower.startsWith("http://") && !lower.startsWith("https://") && !lower.startsWith("smb://")) {
            return null;
        }
        Uri parsed = Uri.parse(trimmed);
        String host = parsed.getHost();
        return host != null && !host.isEmpty() ? trimmed : null;
    }

    /** Checks binary magic headers for JPEG, PNG, or WebP. */
    static boolean isSupportedImageHeader(byte[] data, int len) {
        if (data == null || len <= 0 || len > data.length) return false;
        if (len >= 3
                && (data[0] & 0xFF) == 0xFF
                && (data[1] & 0xFF) == 0xD8
                && (data[2] & 0xFF) == 0xFF) {
            return true;
        }
        if (len >= 8
                && (data[0] & 0xFF) == 0x89
                && data[1] == 'P'
                && data[2] == 'N'
                && data[3] == 'G'
                && data[4] == 0x0D
                && data[5] == 0x0A
                && data[6] == 0x1A
                && data[7] == 0x0A) {
            return true;
        }
        return len >= 12
                && data[0] == 'R' && data[1] == 'I' && data[2] == 'F' && data[3] == 'F'
                && data[8] == 'W' && data[9] == 'E' && data[10] == 'B' && data[11] == 'P';
    }

    /** Computes the largest power-of-two {@code inSampleSize >= 1} keeping the longest edge {@code >= maxEdge}. */
    static int computeInSampleSize(int width, int height, int maxEdge) {
        if (width <= 0 || height <= 0 || maxEdge <= 0) return 1;
        int longest = Math.max(width, height);
        int sample = 1;
        while ((longest / (sample * 2)) >= maxEdge) {
            sample *= 2;
        }
        return sample;
    }

    /** Computes aspect-preserving target dimensions fitting inside {@code maxWidth x maxHeight} without upscaling. */
    static int[] fitDimensions(int width, int height, int maxWidth, int maxHeight) {
        if (width <= 0 || height <= 0) return new int[] {1, 1};
        if (width <= maxWidth && height <= maxHeight) return new int[] {width, height};
        double scale = Math.min((double) maxWidth / width, (double) maxHeight / height);
        int w = Math.max(1, (int) Math.round(width * scale));
        int h = Math.max(1, (int) Math.round(height * scale));
        return new int[] {w, h};
    }

    /** Parses a positive millisecond duration string from {@code METADATA_KEY_DURATION}, or null if invalid. */
    static Long parseDurationMs(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        try {
            long ms = Long.parseLong(trimmed);
            return ms > 0L ? ms : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    /** Computes the Layer 3 frame seek timestamp in microseconds ({@code durationUs * 0.12}, or 0 when unknown). */
    static long computeFrameTimeUs(Long durationMs) {
        if (durationMs == null || durationMs <= 0L) return 0L;
        return Math.round(durationMs * 1000.0 * 0.12);
    }

    /** Writes {@code bytes} atomically to {@code <dir>/<filename>} via sibling temp file + fsync + rename. */
    static File writeAtomically(File dir, String filename, byte[] bytes) throws IOException {
        if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("Unable to create cover directory");
        }
        File canonicalDir = dir.getCanonicalFile();
        File target = new File(canonicalDir, filename);
        File canonicalTarget = target.getCanonicalFile();
        if (!canonicalDir.equals(canonicalTarget.getParentFile())) {
            throw new SecurityException("Cover path escapes target directory");
        }
        File temp = new File(canonicalDir, ".tmp-" + TEMP_SEQ.incrementAndGet() + "-" + filename);
        boolean renamed = false;
        try {
            try (FileOutputStream out = new FileOutputStream(temp)) {
                out.write(bytes);
                out.getFD().sync();
            }
            if (!temp.renameTo(canonicalTarget)) {
                if (canonicalTarget.exists() && !canonicalTarget.delete()) {
                    Log.w(TAG, "could not remove existing cover target before rename");
                }
                if (!temp.renameTo(canonicalTarget)) {
                    try (FileOutputStream out = new FileOutputStream(canonicalTarget)) {
                        out.write(bytes);
                        out.getFD().sync();
                    }
                }
            }
            renamed = true;
            return canonicalTarget;
        } finally {
            if ((!renamed || temp.exists()) && temp.exists() && !temp.delete()) {
                Log.w(TAG, "could not delete temporary cover file: " + temp.getName());
            }
        }
    }

    // ---------------------------------------------------------------- Bitmap Transcoding

    private static Bitmap extractScaledFrame(MediaMetadataRetriever retriever, long timeUs) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            return retriever.getScaledFrameAtTime(
                    timeUs,
                    MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
                    FRAME_MAX_WIDTH,
                    FRAME_MAX_HEIGHT);
        }
        Bitmap raw = retriever.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
        if (raw == null) return null;
        int w = raw.getWidth();
        int h = raw.getHeight();
        int[] fit = fitDimensions(w, h, FRAME_MAX_WIDTH, FRAME_MAX_HEIGHT);
        if (fit[0] == w && fit[1] == h) return raw;
        Bitmap scaled = Bitmap.createScaledBitmap(raw, fit[0], fit[1], true);
        if (scaled != raw) raw.recycle();
        return scaled;
    }

    private static byte[] decodeAndTranscodeToJpeg(byte[] raw, int maxEdge) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(raw, 0, raw.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;

        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = computeInSampleSize(bounds.outWidth, bounds.outHeight, maxEdge);
        Bitmap decoded = BitmapFactory.decodeByteArray(raw, 0, raw.length, opts);
        if (decoded == null) return null;
        Bitmap oriented = applyExifOrientation(decoded, readExifOrientation(raw));
        try {
            return encodeBitmapToJpeg(oriented, maxEdge);
        } finally {
            oriented.recycle();
        }
    }

    private static byte[] decodeFileAndTranscodeToJpeg(File file, int maxEdge) {
        String path = file.getAbsolutePath();
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(path, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;

        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = computeInSampleSize(bounds.outWidth, bounds.outHeight, maxEdge);
        Bitmap decoded = BitmapFactory.decodeFile(path, opts);
        if (decoded == null) return null;
        Bitmap oriented = applyExifOrientation(decoded, readExifOrientation(path));
        try {
            return encodeBitmapToJpeg(oriented, maxEdge);
        } finally {
            oriented.recycle();
        }
    }

    private static byte[] encodeBitmapToJpeg(Bitmap source, int maxEdge) {
        if (source == null || source.getWidth() <= 0 || source.getHeight() <= 0) return null;
        Bitmap current = source;
        boolean ownsCurrent = false;
        try {
            int[] fit = fitDimensions(current.getWidth(), current.getHeight(), maxEdge, maxEdge);
            if (fit[0] != current.getWidth() || fit[1] != current.getHeight()) {
                Bitmap scaled = Bitmap.createScaledBitmap(current, fit[0], fit[1], true);
                if (scaled != current) {
                    current = scaled;
                    ownsCurrent = true;
                }
            }
            if (current.hasAlpha()) {
                Bitmap opaque = Bitmap.createBitmap(current.getWidth(), current.getHeight(), Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(opaque);
                canvas.drawColor(Color.BLACK);
                canvas.drawBitmap(current, 0f, 0f, null);
                if (ownsCurrent) current.recycle();
                current = opaque;
                ownsCurrent = true;
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream(32 * 1024);
            if (!current.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)) return null;
            return out.toByteArray();
        } finally {
            if (ownsCurrent) current.recycle();
        }
    }

    private static int readExifOrientation(byte[] raw) {
        try {
            ExifInterface exif = new ExifInterface(new ByteArrayInputStream(raw));
            return exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
        } catch (Throwable ignored) {
            return ExifInterface.ORIENTATION_NORMAL;
        }
    }

    private static int readExifOrientation(String filePath) {
        try {
            ExifInterface exif = new ExifInterface(filePath);
            return exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
        } catch (Throwable ignored) {
            return ExifInterface.ORIENTATION_NORMAL;
        }
    }

    private static Bitmap applyExifOrientation(Bitmap bmp, int orientation) {
        Matrix matrix = new Matrix();
        switch (orientation) {
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL:
                matrix.setScale(-1f, 1f);
                break;
            case ExifInterface.ORIENTATION_ROTATE_180:
                matrix.setRotate(180f);
                break;
            case ExifInterface.ORIENTATION_FLIP_VERTICAL:
                matrix.setRotate(180f);
                matrix.postScale(-1f, 1f);
                break;
            case ExifInterface.ORIENTATION_TRANSPOSE:
                matrix.setRotate(90f);
                matrix.postScale(-1f, 1f);
                break;
            case ExifInterface.ORIENTATION_ROTATE_90:
                matrix.setRotate(90f);
                break;
            case ExifInterface.ORIENTATION_TRANSVERSE:
                matrix.setRotate(-90f);
                matrix.postScale(-1f, 1f);
                break;
            case ExifInterface.ORIENTATION_ROTATE_270:
                matrix.setRotate(270f);
                break;
            default:
                return bmp;
        }
        Bitmap transformed = Bitmap.createBitmap(bmp, 0, 0, bmp.getWidth(), bmp.getHeight(), matrix, true);
        if (transformed != bmp) bmp.recycle();
        return transformed;
    }

    // ---------------------------------------------------------------- MediaDataSource Adapter

    /**
     * Random-access {@link MediaDataSource} backed by Media3 {@link DataSource} (covering
     * {@code SimpleCache}, OkHttp with cross-origin credential stripping, {@link SmbDataSource},
     * and {@link DiscDataSource}) using byte-range reads only.
     */
    static final class DataSourceMediaDataSource extends MediaDataSource {
        private final DataSource source;
        private final Uri uri;
        private final String cacheKey;
        private final byte[] drainBuf = new byte[8 * 1024];
        private long totalSize = C.LENGTH_UNSET;
        private boolean sizeKnown;
        private long cursor;
        private boolean opened;
        private boolean closed;

        DataSourceMediaDataSource(DataSource.Factory factory, Media media) {
            this(factory, Uri.parse(media.url), media.key);
        }

        DataSourceMediaDataSource(DataSource.Factory factory, Uri uri, String cacheKey) {
            this.source = factory.createDataSource();
            this.uri = uri;
            this.cacheKey = cacheKey;
        }

        @Override
        public synchronized long getSize() throws IOException {
            if (closed) return -1L;
            if (!sizeKnown) {
                openAt(0L, true);
            }
            return totalSize == C.LENGTH_UNSET ? -1L : totalSize;
        }

        @Override
        public synchronized int readAt(long position, byte[] buffer, int offset, int size) throws IOException {
            if (closed || position < 0L) return -1;
            if (size == 0) return 0;
            if (sizeKnown && totalSize >= 0L && position >= totalSize) return -1;

            if (!seekTo(position)) return -1;
            int want = size;
            if (sizeKnown && totalSize >= 0L) {
                long remaining = totalSize - position;
                if (remaining <= 0L) return -1;
                want = (int) Math.min(size, remaining);
            }

            int total = 0;
            try {
                while (total < want) {
                    int n = source.read(buffer, offset + total, want - total);
                    if (n == C.RESULT_END_OF_INPUT) break;
                    if (n > 0) {
                        total += n;
                        cursor += n;
                    }
                }
            } catch (IOException e) {
                resetOpenState();
                throw e;
            }
            return total == 0 ? -1 : total;
        }

        @Override
        public synchronized void close() {
            closed = true;
            resetOpenState();
        }

        private boolean seekTo(long position) throws IOException {
            if (opened && position == cursor) return true;
            if (opened && position > cursor && (position - cursor) <= DRAIN_SEEK_LIMIT) {
                long skip = position - cursor;
                try {
                    while (skip > 0L) {
                        int n = source.read(drainBuf, 0, (int) Math.min(skip, drainBuf.length));
                        if (n == C.RESULT_END_OF_INPUT) return false;
                        if (n > 0) {
                            cursor += n;
                            skip -= n;
                        }
                    }
                    return true;
                } catch (IOException e) {
                    resetOpenState();
                    throw e;
                }
            }
            return openAt(position, !sizeKnown && position == 0L);
        }

        private boolean openAt(long position, boolean recordTotalSize) throws IOException {
            resetOpenState();
            DataSpec.Builder builder = new DataSpec.Builder()
                    .setUri(uri)
                    .setPosition(position)
                    .setLength(C.LENGTH_UNSET);
            if (cacheKey != null && !cacheKey.isEmpty()) builder.setKey(cacheKey);
            try {
                long len = source.open(builder.build());
                if (recordTotalSize) {
                    totalSize = len >= 0L ? len : C.LENGTH_UNSET;
                    sizeKnown = true;
                } else if (!sizeKnown && len >= 0L) {
                    totalSize = position + len;
                    sizeKnown = true;
                }
                cursor = position;
                opened = true;
                return true;
            } catch (DataSourceException e) {
                if (e.reason == PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE) {
                    return false;
                }
                throw e;
            }
        }

        private void resetOpenState() {
            opened = false;
            cursor = 0L;
            closeQuietly(source);
        }
    }

    // ---------------------------------------------------------------- JSON & Utility Helpers

    private static String stripImageDataUriPrefix(String s) {
        if (s.length() >= 11 && s.regionMatches(true, 0, "data:image/", 0, 11)) {
            int comma = s.indexOf(',');
            if (comma >= 7 && s.regionMatches(true, comma - 7, ";base64", 0, 7)) {
                return s.substring(comma + 1);
            }
        }
        return s;
    }

    private static Map<String, String> parseHeadersJson(String json) {
        if (json == null || json.isEmpty()) return Collections.emptyMap();
        try {
            return Http.headers(new JSONObject(json));
        } catch (JSONException ignored) {
            return Collections.emptyMap();
        }
    }

    private static String fetchError(String message) {
        JSONObject obj = new JSONObject();
        Http.put(obj, "ok", false);
        Http.put(obj, "error", message != null ? message : "Cover fetch failed");
        return obj.toString();
    }

    private static String extractOk(String layer, Long durationMs) {
        JSONObject obj = new JSONObject();
        Http.put(obj, "ok", true);
        Http.put(obj, "layer", layer);
        if (durationMs != null && durationMs > 0L) Http.put(obj, "durationMs", durationMs);
        return obj.toString();
    }

    private static String extractError(String message) {
        JSONObject obj = new JSONObject();
        Http.put(obj, "ok", false);
        Http.put(obj, "error", message != null ? message : "Video cover extraction failed");
        return obj.toString();
    }

    private static String errorMessageOf(Throwable t) {
        String msg = t.getMessage();
        return msg != null && !msg.trim().isEmpty() ? msg.trim() : t.getClass().getSimpleName();
    }

    private static boolean isWindowsReserved(String stem) {
        switch (stem.toUpperCase(Locale.ROOT)) {
            case "CON":
            case "PRN":
            case "AUX":
            case "NUL":
            case "COM1":
            case "COM2":
            case "COM3":
            case "COM4":
            case "COM5":
            case "COM6":
            case "COM7":
            case "COM8":
            case "COM9":
            case "LPT1":
            case "LPT2":
            case "LPT3":
            case "LPT4":
            case "LPT5":
            case "LPT6":
            case "LPT7":
            case "LPT8":
            case "LPT9":
                return true;
            default:
                return false;
        }
    }

    private static void closeQuietly(DataSource source) {
        if (source == null) return;
        try {
            source.close();
        } catch (IOException | RuntimeException ignored) {
            // Best-effort close
        }
    }

    private static void closeQuietly(MediaDataSource source) {
        if (source == null) return;
        try {
            source.close();
        } catch (IOException | RuntimeException ignored) {
            // Best-effort close
        }
    }
}
