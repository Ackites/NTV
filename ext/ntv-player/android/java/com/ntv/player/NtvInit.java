package com.ntv.player;

import android.app.Activity;
import android.app.Application;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;

/**
 * It takes the app's Context at start-up (an NSH app does not run the library's own Application class, so the library initializes itself through a ContentProvider when the process starts).
 *
 * <p>The features not tied to a view, such as downloads, casting and background playback, take the Context through {@link #context()}, which also opens the download cache on a background thread
 * so the first playback does not wait for it to build its index on the UI thread.
 *
 * <p>It also registers for the Activity lifecycle to record whether the app is visible ({@link #visible()}): since Android 12 a foreground service or a user-initiated job
 * can only be started while visible. Every time the app becomes visible the downloads are told ({@link Downloads#onAppVisible}) and unfinished ones carry on.
 */
public final class NtvInit extends ContentProvider implements Application.ActivityLifecycleCallbacks {
    private static volatile Context app;
    /** The number of started Activities (after onStart, before onStop); read and written on the main thread only. */
    private static int started;

    /** The app's Context, set by this Provider when the process starts. */
    static Context context() {
        Context c = app;
        if (c == null) throw new IllegalStateException("NtvInit 尚未初始化");
        return c;
    }

    /** Whether the app has a visible UI (main thread). */
    static boolean visible() {
        return started > 0;
    }

    @Override
    public boolean onCreate() {
        Context c = getContext();
        if (c == null) return false;
        app = c.getApplicationContext();
        ((Application) app).registerActivityLifecycleCallbacks(this);
        new Thread(() -> Downloads.cache(app), "ntv-cache-init").start();
        return true;
    }

    @Override
    public void onActivityStarted(Activity activity) {
        started++;
        if (started == 1) Downloads.onAppVisible(app);
    }

    @Override
    public void onActivityStopped(Activity activity) {
        started = Math.max(0, started - 1);
    }

    @Override public void onActivityCreated(Activity activity, Bundle state) {}
    @Override public void onActivityResumed(Activity activity) {}
    @Override public void onActivityPaused(Activity activity) {}
    @Override public void onActivitySaveInstanceState(Activity activity, Bundle state) {}
    @Override public void onActivityDestroyed(Activity activity) {}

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
