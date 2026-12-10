package com.ntv.player;

import android.app.Activity;
import android.app.Application;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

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
    /** Where the texts handed over last are kept, for processes started without the app's UI (see {@link Texts}). */
    private static final String TEXTS = "ntv.texts";
    private static final Object TEXTS_LOCK = new Object();
    /** Set once live texts arrive from Rust so the async cold-start disk load cannot overwrite newer translations. */
    private static volatile boolean textsProvided;
    /** The number of started Activities (after onStart, before onStop); read and written on the main thread only. */
    private static int started;

    /** The app's Context, set by this Provider when the process starts. */
    static Context context() {
        Context c = app;
        if (c == null) throw new IllegalStateException("NtvInit is not initialized yet");
        return c;
    }

    /**
     * The player's texts in the app's language (a JSON object of key and text), which ntv-player hands over whenever the language changes:
     * used at once and kept for processes started without the app's UI, which then show the language chosen last.
     */
    static void texts(String json) {
        Map<String, String> texts = parseTexts(json);
        if (texts == null) return;
        synchronized (TEXTS_LOCK) {
            textsProvided = true;
            Texts.use(texts);
        }
        Context c = app;
        if (c != null) c.getSharedPreferences(TEXTS, Context.MODE_PRIVATE).edit().putString(TEXTS, json).apply();
    }

    /** The texts of a JSON object, or null without one. */
    private static Map<String, String> parseTexts(String json) {
        if (json == null) return null;
        try {
            JSONObject object = new JSONObject(json);
            Map<String, String> texts = new HashMap<>();
            for (Iterator<String> keys = object.keys(); keys.hasNext(); ) {
                String key = keys.next();
                texts.put(key, object.getString(key));
            }
            return texts;
        } catch (JSONException e) {
            Log.w("ntv.texts", "the texts are not a JSON object", e);
            return null;
        }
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
        new Thread(() -> {
            // Load persisted texts off the UI thread so SharedPreferences XML I/O does not stall cold start.
            if (!textsProvided) {
                Map<String, String> kept = parseTexts(app.getSharedPreferences(TEXTS, Context.MODE_PRIVATE).getString(TEXTS, null));
                if (kept != null) {
                    synchronized (TEXTS_LOCK) {
                        if (!textsProvided) Texts.use(kept);
                    }
                }
            }
            Downloads.cache(app);
            Downloads.warmUp(app);
        }, "ntv-cache-init").start();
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
