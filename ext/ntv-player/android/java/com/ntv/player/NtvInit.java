package com.ntv.player;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;

/**
 * It takes the app's Context at start-up (an NSH app does not run the library's own Application class, so the library initializes itself through a ContentProvider when the process starts).
 *
 * so the first playback does not wait for it to build its index on the UI thread.
 */
public final class NtvInit extends ContentProvider {
    private static volatile Context app;

    /** The app's Context, set by this Provider when the process starts. */
    static Context context() {
        Context c = app;
        if (c == null) throw new IllegalStateException("NtvInit 尚未初始化");
        return c;
    }

    @Override
    public boolean onCreate() {
        Context c = getContext();
        if (c == null) return false;
        app = c.getApplicationContext();
        new Thread(() -> Downloads.cache(app), "ntv-cache-init").start();
        return true;
    }

    // It provides no data at all: it only exists to get the Context at start-up
    @Override
    public Cursor query(Uri uri, String[] p, String s, String[] a, String o) {
        return null;
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String s, String[] a) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String s, String[] a) {
        return 0;
    }
}
