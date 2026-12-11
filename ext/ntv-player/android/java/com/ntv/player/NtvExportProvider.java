package com.ntv.player;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.List;

/**
 * Minimal read-only {@link ContentProvider} serving exported backup files from {@code <cacheDir>/exports/}
 * to Android Share Sheet targets without requiring XML {@code <meta-data>} resources.
 *
 * <p>Security invariants:
 * <ul>
 *   <li>Manifest sets {@code android:exported="false"} and {@code android:grantUriPermissions="true"}.
 *   <li>Only strictly single-segment sanitized {@code .json} / {@code .ntvbak} filenames are accepted.
 *   <li>Canonical path containment verifies resolved files never escape {@code <cacheDir>/exports/}.
 *   <li>{@link #openFile} accepts mode {@code "r"} exclusively; all write operations throw.
 * </ul>
 */
public final class NtvExportProvider extends ContentProvider {
    private static final String[] DEFAULT_PROJECTION = {
        OpenableColumns.DISPLAY_NAME,
        OpenableColumns.SIZE,
    };

    /** Returns this app's unique export provider authority (`<package>.ntv.export`). */
    static String authority(Context context) {
        return context.getPackageName() + ".ntv.export";
    }

    /** Builds the read-only content URI `content://<package>.ntv.export/<sanitizedFilename>`. */
    static Uri contentUri(Context context, String sanitizedFilename) {
        String clean = BackupFiles.sanitizeFilename(sanitizedFilename);
        if (clean == null) {
            throw new IllegalArgumentException("Invalid export filename");
        }
        return new Uri.Builder()
                .scheme("content")
                .authority(authority(context))
                .appendPath(clean)
                .build();
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        String clean = extractSafeFilename(uri);
        if (clean == null) return null;
        return BackupFiles.mimeTypeFor(clean);
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) {
            throw new SecurityException("NtvExportProvider is read-only");
        }
        File target = resolveAuthorizedFile(uri);
        if (!target.isFile()) {
            throw new FileNotFoundException("Export file not found");
        }
        return ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File target;
        try {
            target = resolveAuthorizedFile(uri);
        } catch (FileNotFoundException e) {
            return null;
        }
        if (!target.isFile()) {
            return null;
        }
        String[] requested = projection != null && projection.length > 0 ? projection : DEFAULT_PROJECTION;
        String[] cols = new String[requested.length];
        Object[] values = new Object[requested.length];
        int count = 0;
        for (String col : requested) {
            if (OpenableColumns.DISPLAY_NAME.equals(col)) {
                cols[count] = OpenableColumns.DISPLAY_NAME;
                values[count] = target.getName();
                count++;
            } else if (OpenableColumns.SIZE.equals(col)) {
                cols[count] = OpenableColumns.SIZE;
                values[count] = target.length();
                count++;
            }
        }
        String[] finalCols = new String[count];
        Object[] finalValues = new Object[count];
        System.arraycopy(cols, 0, finalCols, 0, count);
        System.arraycopy(values, 0, finalValues, 0, count);
        MatrixCursor cursor = new MatrixCursor(finalCols, 1);
        cursor.addRow(finalValues);
        return cursor;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("NtvExportProvider is read-only");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("NtvExportProvider is read-only");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("NtvExportProvider is read-only");
    }

    /** Resolves and strictly validates that {@code uri} points to a single sanitized file inside {@code <cacheDir>/exports/}. */
    private File resolveAuthorizedFile(Uri uri) throws FileNotFoundException {
        Context context = getContext();
        if (context == null) {
            throw new FileNotFoundException("Provider context unavailable");
        }
        String clean = extractSafeFilename(uri);
        if (clean == null) {
            throw new SecurityException("Invalid export URI");
        }
        File exportsDir = BackupFiles.exportsCacheDir(context);
        try {
            File canonicalDir = exportsDir.getCanonicalFile();
            File canonicalTarget = new File(canonicalDir, clean).getCanonicalFile();
            if (!canonicalDir.equals(canonicalTarget.getParentFile())) {
                throw new SecurityException("Export path escapes cache directory");
            }
            return canonicalTarget;
        } catch (IOException e) {
            FileNotFoundException fnf = new FileNotFoundException("Failed to resolve export path");
            fnf.initCause(e);
            throw fnf;
        }
    }

    /** Extracts a single sanitized filename segment from {@code uri}, or returns {@code null} on any invalid path. */
    private String extractSafeFilename(Uri uri) {
        if (uri == null) return null;
        Context context = getContext();
        if (context != null) {
            String expected = authority(context);
            if (!expected.equals(uri.getAuthority())) {
                return null;
            }
        }
        List<String> segments = uri.getPathSegments();
        if (segments == null || segments.size() != 1) {
            return null;
        }
        return BackupFiles.sanitizeFilename(segments.get(0));
    }
}
