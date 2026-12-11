package com.ntv.player;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Log;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;

/**
 * Android local backup file exporter and Share Sheet launcher.
 *
 * <ul>
 *   <li>Strictly sanitizes filenames to a single safe basename ending in {@code .json} or {@code .ntvbak}.
 *   <li>Saves UTF-8 payloads to {@code Downloads/NTV/<filename>} via {@link MediaStore.Downloads} on API 29+
 *       (zero runtime storage permissions) or app-scoped external Downloads on API 26–28.
 *   <li>When {@code share} is {@code true}, also writes a sanitized copy into {@code <cacheDir>/exports/}
 *       (pruning stale files older than 24 hours) and launches {@link Intent#ACTION_SEND} with a read-only
 *       {@link NtvExportProvider} content URI.
 * </ul>
 */
public final class BackupFiles {
    private static final String TAG = "ntv.backup";
    /** Maximum accepted backup payload size in bytes (16 MiB, matching native crypto/WebDAV cap). */
    static final int MAX_EXPORT_BYTES = 16 * 1024 * 1024;
    /** Maximum character length of a sanitized export filename. */
    private static final int MAX_FILENAME_LEN = 180;
    /** Subdirectory inside app cache serving temporary share files via {@link NtvExportProvider}. */
    static final String EXPORTS_CACHE_DIR = "exports";
    /** Subdirectory inside system Downloads where exported backups are stored. */
    private static final String DOWNLOADS_SUBDIR = "NTV";
    /** Retention period for cached share exports before automatic cleanup (24 hours). */
    private static final long STALE_CACHE_MS = 24L * 60L * 60L * 1000L;
    /** Monotonic suffix generator for atomic temporary files. */
    private static final AtomicLong TEMP_SEQ = new AtomicLong(0);

    private BackupFiles() {}

    /**
     * Exports {@code content} as UTF-8 to {@code Downloads/NTV/<filename>} and optionally launches
     * the Android Share Sheet. Returns a JSON object {@code {"path": ..., "bytes": ..., "shared": ...}}.
     */
    public static String exportFile(String filename, String content, boolean share) throws IOException {
        String cleanName = sanitizeFilename(filename);
        if (cleanName == null) {
            throw new IllegalArgumentException("Invalid export filename");
        }
        if (content == null) {
            throw new IllegalArgumentException("Backup content is null");
        }
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_EXPORT_BYTES) {
            throw new IllegalArgumentException("Backup payload exceeds 16 MB size limit");
        }

        Context context = NtvInit.context();
        String mimeType = mimeTypeFor(cleanName);
        String savedPath = saveToDownloads(context, cleanName, mimeType, bytes);

        File cacheDir = exportsCacheDir(context);
        pruneStaleCache(cacheDir, System.currentTimeMillis());

        boolean shared = false;
        if (share) {
            File cached = writeCacheCopy(cacheDir, cleanName, bytes);
            shared = launchShareChooser(context, cached.getName(), mimeType);
        }

        JSONObject result = new JSONObject();
        Http.put(result, "path", savedPath);
        Http.put(result, "bytes", bytes.length);
        Http.put(result, "shared", shared);
        return result.toString();
    }

    /**
     * Validates and returns a strict single-level backup filename ending in {@code .json} or {@code .ntvbak},
     * or {@code null} when the input contains traversal, path separators, control chars, or disallowed extensions.
     */
    static String sanitizeFilename(String raw) {
        if (raw == null) return null;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < 0x20 || c == 0x7f) return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_FILENAME_LEN) return null;
        if (trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.contains("..")) return null;
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if ("/\\:<>\"|?*%;".indexOf(c) >= 0) return null;
        }

        String lower = trimmed.toLowerCase(Locale.ROOT);
        int extLen;
        if (lower.endsWith(".json")) {
            extLen = 5;
        } else if (lower.endsWith(".ntvbak")) {
            extLen = 7;
        } else {
            return null;
        }
        if (trimmed.length() <= extLen) return null;

        int dot = trimmed.indexOf('.');
        String stem = dot > 0 ? trimmed.substring(0, dot) : trimmed;
        if (isWindowsReserved(stem)) return null;

        // Defense-in-depth: confirm File treats this strictly as a single basename.
        if (!trimmed.equals(new File(trimmed).getName())) return null;
        return trimmed;
    }

    /** Returns the MIME type for an already-sanitized backup filename. */
    static String mimeTypeFor(String sanitizedFilename) {
        if (sanitizedFilename != null && sanitizedFilename.toLowerCase(Locale.ROOT).endsWith(".json")) {
            return "application/json";
        }
        return "application/octet-stream";
    }

    /** Returns the private app cache directory backing {@link NtvExportProvider}. */
    static File exportsCacheDir(Context context) {
        return new File(context.getCacheDir(), EXPORTS_CACHE_DIR);
    }

    /** Saves UTF-8 bytes into {@code Downloads/NTV/<cleanName>} via MediaStore (API 29+) or external app dir (API 26–28). */
    private static String saveToDownloads(Context context, String cleanName, String mimeType, byte[] bytes)
            throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return saveToMediaStoreDownloads(context, cleanName, mimeType, bytes);
        }
        return saveToLegacyDownloads(context, cleanName, bytes);
    }

    private static String saveToMediaStoreDownloads(
            Context context, String cleanName, String mimeType, byte[] bytes) throws IOException {
        ContentResolver resolver = context.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, cleanName);
        values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + DOWNLOADS_SUBDIR);
        values.put(MediaStore.Downloads.IS_PENDING, 1);

        Uri itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (itemUri == null) {
            throw new IOException("Unable to create Downloads entry");
        }

        boolean completed = false;
        try {
            try (OutputStream out = resolver.openOutputStream(itemUri, "w")) {
                if (out == null) {
                    throw new IOException("Unable to open Downloads output stream");
                }
                out.write(bytes);
                out.flush();
            }
            ContentValues publish = new ContentValues();
            publish.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(itemUri, publish, null, null);
            completed = true;
        } finally {
            if (!completed) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (RuntimeException ignored) {
                    // Best-effort cleanup of incomplete MediaStore row.
                }
            }
        }

        String actualName = queryDisplayName(resolver, itemUri, cleanName);
        return "Downloads/" + DOWNLOADS_SUBDIR + "/" + actualName;
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri, String fallback) {
        String[] projection = new String[] {MediaStore.Downloads.DISPLAY_NAME};
        try (Cursor cursor = resolver.query(uri, projection, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.trim().isEmpty()) {
                    return name.trim();
                }
            }
        } catch (RuntimeException ignored) {
            // Fall back to requested filename when the provider declines metadata query.
        }
        return fallback;
    }

    private static String saveToLegacyDownloads(Context context, String cleanName, byte[] bytes) throws IOException {
        File base = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (base == null) {
            base = new File(context.getFilesDir(), Environment.DIRECTORY_DOWNLOADS);
        }
        File dir = new File(base, DOWNLOADS_SUBDIR);
        File target = writeAtomically(dir, cleanName, bytes);
        return target.getAbsolutePath();
    }

    private static File writeCacheCopy(File cacheDir, String cleanName, byte[] bytes) throws IOException {
        return writeAtomically(cacheDir, cleanName, bytes);
    }

    private static File writeAtomically(File dir, String cleanName, byte[] bytes) throws IOException {
        if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("Unable to create export directory");
        }
        File canonicalDir = dir.getCanonicalFile();
        File target = new File(canonicalDir, cleanName);
        File canonicalTarget = target.getCanonicalFile();
        if (!canonicalDir.equals(canonicalTarget.getParentFile())) {
            throw new SecurityException("Resolved export path escapes target directory");
        }

        File temp = new File(canonicalDir, ".tmp-" + TEMP_SEQ.incrementAndGet() + "-" + cleanName);
        boolean renamed = false;
        try {
            try (FileOutputStream out = new FileOutputStream(temp)) {
                out.write(bytes);
                out.getFD().sync();
            }
            if (canonicalTarget.exists() && !canonicalTarget.delete()) {
                Log.w(TAG, "could not delete existing export target before rename");
            }
            if (!temp.renameTo(canonicalTarget)) {
                // Fallback direct write when atomic rename fails on legacy external storage mounts.
                try (FileOutputStream out = new FileOutputStream(canonicalTarget)) {
                    out.write(bytes);
                    out.getFD().sync();
                }
            }
            renamed = true;
            return canonicalTarget;
        } finally {
            if (!renamed || temp.exists()) {
                if (temp.exists() && !temp.delete()) {
                    Log.w(TAG, "could not delete temporary export file");
                }
            }
        }
    }

    /** Deletes stale cached exports older than {@link #STALE_CACHE_MS} (24 hours). */
    private static void pruneStaleCache(File cacheDir, long nowMs) {
        if (!cacheDir.isDirectory()) return;
        File[] children = cacheDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (!child.isFile()) continue;
            long age = nowMs - child.lastModified();
            if (age > STALE_CACHE_MS && !child.delete()) {
                Log.w(TAG, "could not delete stale cached export: " + child.getName());
            }
        }
    }

    private static boolean launchShareChooser(Context context, String cleanName, String mimeType) {
        try {
            Uri uri = NtvExportProvider.contentUri(context, cleanName);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mimeType);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_TITLE, cleanName);
            send.setClipData(ClipData.newRawUri(cleanName, uri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(send, cleanName);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            context.startActivity(chooser);
            return true;
        } catch (RuntimeException e) {
            Log.w(TAG, "launching share sheet failed", e);
            return false;
        }
    }

    private static boolean isWindowsReserved(String stem) {
        String upper = stem.toUpperCase(Locale.ROOT);
        switch (upper) {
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
}
