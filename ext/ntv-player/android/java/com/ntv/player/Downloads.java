package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.cache.Cache;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.NoOpCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;
import androidx.media3.exoplayer.dash.offline.DashDownloader;
import androidx.media3.exoplayer.hls.offline.HlsDownloader;
import androidx.media3.exoplayer.offline.DefaultDownloadIndex;
import androidx.media3.exoplayer.offline.Download;
import androidx.media3.exoplayer.offline.DownloadCursor;
import androidx.media3.exoplayer.offline.DownloadManager;
import androidx.media3.exoplayer.offline.DownloadRequest;
import androidx.media3.exoplayer.offline.DownloadService;
import androidx.media3.exoplayer.offline.Downloader;
import androidx.media3.exoplayer.offline.DownloaderFactory;
import androidx.media3.exoplayer.offline.ProgressiveDownloader;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Offline downloads: Media3's download framework (resuming, downloading HLS segment by segment), with downloads and playback sharing one cache.
 *
 * <ul>
 *   <li>The cache lives in {@code getExternalFilesDir()/downloads} (no storage permission needed, removed with the app) and is never cleaned automatically;
 *   <li>Downloads go through {@link AdFreeDataSource}, so the cached playlists are stripped of ads;
 *   <li>Each download's episode ({@link Media}: URL, headers, transfer settings) is stored in {@link DownloadRequest#data} (JSON) together with the metadata TSX gives;
 *       a single file is cached by {@link Media#key} ({@code customCacheKey}), so a changed signed direct link still uses what was downloaded and online playback reads the local data too;
 *   <li>A single file needing several connections or renewal goes through the concurrent range transfer ({@link Http#network}); when a link expires the entry is marked {@code renew} in the snapshot
 *       and TSX resolves a new URL and calls {@link #renew}: one in progress carries on where it stopped and a failed one restarts with the new URL;
 *   <li>The manager does the downloads inside the process and {@link #keepAlive} keeps the process alive while there is work (so it continues in the background):
 *       a user-initiated data transfer job {@link NtvDownloadJob} from Android 14 on (with no time limit) and a foreground service before that
 *       {@link NtvDownloadService};
 *   <li>Every time the app becomes visible ({@link #onAppVisible}) the manager is set up: whatever did not finish (because the process was killed) carries on and the process is kept alive again;
 *   <li>TSX calls the static methods here through Rust (from any thread): {@link #add}, {@link #list}, {@link #setPaused} and {@link #remove}
 *       all hand over to the main thread to work the manager. The progress is kept in a snapshot on the main thread ({@link #list} reads it directly) and refreshed every second while a download runs.
 * </ul>
 */
public final class Downloads {
    private static final String TAG = "ntv.downloads";
    /** How many downloads run at once. */
    private static final int MAX_PARALLEL = 2;
    /** How many threads download segments concurrently within one download. */
    private static final int SEGMENT_THREADS = 4;
    /** The interval (ms) at which the progress snapshot is refreshed while a download runs. */
    private static final long TICK_MS = 1000;
    /** The stop reason used for pausing (any value other than {@link Download#STOP_REASON_NONE}). */
    private static final int STOP_PAUSED = 1;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Object LOCK = new Object();
    private static Cache cache;
    private static StandaloneDatabaseProvider database;
    private static DownloadManager manager;
    /** id → the entry handed to TSX (in the order added); written on the main thread and read whole from any thread. */
    private static final Map<String, JSONObject> snapshot = new LinkedHashMap<>();
    private static final Runnable tick = Downloads::refresh;
    /** The identities ({@link Media#key}) of the files whose link expired and which wait for TSX to renew them. */
    private static final Set<String> expired = ConcurrentHashMap.newKeySet();
    /**
     * The expiry of a renewed file's ({@link Media#key}) new URL: renewing one in progress does not change the stored request (that would make the manager reschedule its tasks),
     * so the snapshot reports it from here; otherwise TSX would keep seeing the old expiry and renew early over and over.
     */
    private static final Map<String, Long> latestExpiry = new ConcurrentHashMap<>();
    /** The expiry notice has been registered with the transfer engine (read and written on the main thread). */
    private static boolean listening;

    private Downloads() {}

    // ---------------------------------------------------------------- The shared cache and manager

    /** The cache shared by downloads and playback (one per process). */
    static Cache cache(Context context) {
        synchronized (LOCK) {
            if (cache == null) {
                File dir = context.getExternalFilesDir(null);
                if (dir == null) dir = context.getFilesDir();
                cache = new SimpleCache(new File(dir, "downloads"), new NoOpCacheEvictor(), database(context));
            }
            return cache;
        }
    }

    private static StandaloneDatabaseProvider database(Context context) {
        synchronized (LOCK) {
            if (database == null) database = new StandaloneDatabaseProvider(context);
            return database;
        }
    }

    /** The download manager (one per process), only touched on the main thread (both the service and the refresh are on it). */
    static DownloadManager manager(Context context) {
        synchronized (LOCK) {
            if (manager == null) {
                listen();
                // The listener lives as long as the process, so it uses the app's Context and does not hold on to the service or job that created it
                Context app = context.getApplicationContext();
                DownloadManager m = new DownloadManager(
                        app,
                        new DefaultDownloadIndex(database(context)),
                        new Factory(cache(context)));
                m.setMaxParallelDownloads(MAX_PARALLEL);
                // A fresh manager has everything paused (normally the DownloadService resumes it): this one is managed here, so it resumes as soon as it is set up.
                // Pausing a single download goes by its stop reason (setPaused) and is unrelated to this
                m.resumeDownloads();
                m.addListener(new DownloadManager.Listener() {
                    @Override
                    public void onInitialized(DownloadManager dm) {
                        keepAlive(app);
                    }

                    @Override
                    public void onDownloadChanged(DownloadManager dm, Download download, Exception error) {
                        if (error != null) Log.w(TAG, "download failed: " + download.request.id, error);
                        refresh();
                        keepAlive(app);
                    }

                    @Override
                    public void onDownloadRemoved(DownloadManager dm, Download download) {
                        refresh();
                    }
                });
                manager = m;
                loadAll(m);
            }
            return manager;
        }
    }

    // ---------------------------------------------------------------- The interface for TSX (called from Rust over JNI, from any thread)

    /** Adds a download: {"id","media":{url,headers,key,connections,renewable},"title","meta"}; one with the same id is not downloaded twice. */
    public static void add(String json) throws JSONException {
        Context context = NtvInit.context();
        JSONObject task = new JSONObject(json);
        String id = task.getString("id");
        Media media = Media.of(task.getJSONObject("media"));
        if (media == null) throw new JSONException("a download needs an address");
        JSONObject data = new JSONObject();
        data.put("media", media.toJson());
        data.put("title", task.optString("title", ""));
        data.put("meta", task.optString("meta", ""));
        DownloadRequest built = request(id, media, data);
        MAIN.post(() -> {
            manager(context).addDownload(built);
            // A "queued" entry goes into the snapshot first so TSX sees it at once
            synchronized (snapshot) {
                if (!snapshot.containsKey(id)) {
                    snapshot.put(id, describe(id, data, "queued", 0, 0, System.currentTimeMillis()));
                }
            }
        });
    }

    /**
     * Renewal: this download's file has a new URL ({"url","headers","expiresAt"}, freshly resolved by TSX, either ahead of the expiry or after it). One in progress is handed to the transfer engine to carry on;
     * one not running (failed, paused, queued) takes the new URL and a failed one restarts with it (what was downloaded stays in the cache by key and the download carries on).
     */
    public static void renew(String id, String json) throws JSONException {
        Context context = NtvInit.context();
        JSONObject fresh = new JSONObject(json);
        MAIN.post(() -> {
            DownloadManager m = manager(context);
            Download d = find(m, id);
            if (d == null) return;
            JSONObject data = parseData(d.request.data);
            JSONObject stored = data.optJSONObject("media");
            Media old = stored == null ? null : Media.of(stored);
            if (old == null) return;
            Media media = old.renewed(fresh.optString("url", old.url), Http.headers(fresh.optJSONObject("headers")),
                    fresh.optLong("expiresAt", 0));
            expired.remove(media.key);
            latestExpiry.put(media.key, media.expiresAt);
            Http.hub().renew(media.key, media.url, media.headers);
            try {
                data.put("media", media.toJson());
            } catch (JSONException ignored) {
                // key is not null
            }
            // One in progress keeps its request untouched (the manager's request merge would reschedule tasks) and only one not running takes the new URL.
            // The original stop reason is carried over: without it the request merge treats it as "start downloading" and a paused download starts by itself because of the renewal
            if (d.state == Download.STATE_FAILED || d.state == Download.STATE_STOPPED || d.state == Download.STATE_QUEUED) {
                m.addDownload(request(id, media, data), d.stopReason);
            }
            refresh();
        });
    }

    /** The download request: a single file is cached by its stable identity while HLS and DASH segments go by their own URLs. */
    private static DownloadRequest request(String id, Media media, JSONObject data) {
        DownloadRequest.Builder request = new DownloadRequest.Builder(id, Uri.parse(media.url))
                .setData(data.toString().getBytes(StandardCharsets.UTF_8));
        if (media.isHls()) request.setMimeType(MimeTypes.APPLICATION_M3U8);
        else if (media.isDash()) request.setMimeType(MimeTypes.APPLICATION_MPD);
        else request.setCustomCacheKey(media.key);
        return request.build();
    }

    private static Download find(DownloadManager m, String id) {
        for (Download d : m.getCurrentDownloads()) if (d.request.id.equals(id)) return d;
        try {
            return m.getDownloadIndex().getDownload(id);
        } catch (Exception e) {
            return null;
        }
    }

    /** Receives the expiry notice (on the main thread, registered once): it is recorded and the downloads waiting for TSX to renew them are marked in the snapshot. */
    private static void listen() {
        if (listening) return;
        listening = true;
        Http.hub().addRenewListener(key -> {
            expired.add(key);
            MAIN.post(Downloads::refresh);
        });
    }

    /** Every download (a JSON array in the order added). The manager is set up on the main thread on the first call, so only later calls have content. */
    public static String list() {
        MAIN.post(() -> manager(NtvInit.context()));
        JSONArray out = new JSONArray();
        synchronized (snapshot) {
            for (JSONObject item : snapshot.values()) out.put(item);
        }
        return out.toString();
    }

    /**
     * Pauses or resumes. A failed download is a terminal state: the manager only changes the stop reason in the database for those and does not restart them,
     * so resuming a failed download has to add its request once more (what was downloaded stays in the cache by its cache identity and the download carries on).
     */
    public static void setPaused(String id, boolean paused) {
        Context context = NtvInit.context();
        MAIN.post(() -> {
            DownloadManager m = manager(context);
            if (paused) {
                m.setStopReason(id, STOP_PAUSED);
                return;
            }
            Download d = find(m, id);
            if (d != null && d.state == Download.STATE_FAILED) m.addDownload(d.request);
            else m.setStopReason(id, Download.STOP_REASON_NONE);
        });
    }

    /** Deletes a download and its data (the episode's playlist and segments are removed from the cache, freeing the space). */
    public static void remove(String id) {
        Context context = NtvInit.context();
        MAIN.post(() -> manager(context).removeDownload(id));
    }

    // ---------------------------------------------------------------- Keeping the process alive

    /** The app became visible (on the main thread, called by {@link NtvInit}): the manager is set up (unfinished downloads carry on) and the process is kept alive when there is work. */
    static void onAppVisible(Context context) {
        // A fresh manager is still reading the database, so the decision waits for onInitialized; an existing one is judged now
        manager(context);
        keepAlive(context);
    }

    /**
     * Keeps the process alive while there is download work (main thread). It only starts while the app is visible: a foreground service may not be started from the background since Android 12
     * and a user-initiated job can only be scheduled while visible too; one already running in the background keeps itself alive.
     */
    static void keepAlive(Context context) {
        DownloadManager m = manager;
        if (m == null || !m.isInitialized() || !NtvInit.visible() || !hasWork(m)) return;
        if (Build.VERSION.SDK_INT >= 34) {
            NtvDownloadJob.schedule(context);
        } else {
            try {
                // The service moves itself to the foreground when a download is in progress and stops at once when there is none
                DownloadService.start(context, NtvDownloadService.class);
            } catch (RuntimeException e) {
                Log.w(TAG, "starting the download service failed", e);
            }
        }
    }

    /**
     * Whether there is work left: queued, downloading or restarting (paused and failed do not count). Being deleted does not count either, since deletion is quick and the user just tapped it in the app;
     * should the process die before it finishes, the manager carries on deleting on its next start.
     */
    static boolean hasWork(DownloadManager m) {
        for (Download d : m.getCurrentDownloads()) {
            if (d.state == Download.STATE_QUEUED
                    || d.state == Download.STATE_DOWNLOADING
                    || d.state == Download.STATE_RESTARTING) {
                return true;
            }
        }
        return false;
    }

    // ---------------------------------------------------------------- The snapshot

    /** Reads every download out of the database at start-up. */
    private static void loadAll(DownloadManager m) {
        List<String> unreadable = new ArrayList<>();
        try (DownloadCursor cursor = m.getDownloadIndex().getDownloads()) {
            synchronized (snapshot) {
                snapshot.clear();
                while (cursor.moveToNext()) {
                    Download d = cursor.getDownload();
                    if (readable(d)) snapshot.put(d.request.id, describe(d));
                    else unreadable.add(d.request.id);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "reading the download list failed", e);
        }
        // An unreadable download (an old format, broken data) cannot be seen or deleted in the UI, so it goes along with its data and the space returns to the user
        for (String id : unreadable) {
            Log.w(TAG, "deleting an unreadable download: " + id);
            m.removeDownload(id);
        }
        refresh();
    }

    /** Whether this episode ({@link Media}) is among the downloaded data. */
    private static boolean readable(Download d) {
        JSONObject stored = parseData(d.request.data).optJSONObject("media");
        return stored != null && Media.of(stored) != null;
    }

    /** Main thread: refreshes the snapshot from the manager's current downloads and comes back in a second while any are still running. */
    private static void refresh() {
        DownloadManager m = manager;
        if (m == null) return;
        MAIN.removeCallbacks(tick);
        boolean active = false;
        try (DownloadCursor cursor = m.getDownloadIndex().getDownloads()) {
            Map<String, JSONObject> next = new LinkedHashMap<>();
            while (cursor.moveToNext()) {
                Download d = cursor.getDownload();
                next.put(d.request.id, describe(d));
            }
            // The progress of one in progress comes from the manager's memory (the database is only written on state changes)
            for (Download d : m.getCurrentDownloads()) {
                next.put(d.request.id, describe(d));
                if (d.state == Download.STATE_DOWNLOADING || d.state == Download.STATE_QUEUED) active = true;
            }
            synchronized (snapshot) {
                // One just added that the manager has not picked up yet is kept
                for (Iterator<Map.Entry<String, JSONObject>> it = snapshot.entrySet().iterator(); it.hasNext(); ) {
                    Map.Entry<String, JSONObject> e = it.next();
                    if (!next.containsKey(e.getKey()) && "queued".equals(e.getValue().optString("state"))
                            && System.currentTimeMillis() - e.getValue().optLong("addedAt") < 10_000) {
                        next.put(e.getKey(), e.getValue());
                    }
                }
                snapshot.clear();
                snapshot.putAll(next);
            }
        } catch (Exception e) {
            Log.w(TAG, "refreshing the download list failed", e);
        }
        if (active) MAIN.postDelayed(tick, TICK_MS);
    }

    private static JSONObject describe(Download d) {
        JSONObject data = parseData(d.request.data);
        float percent = d.getPercentDownloaded();
        return describe(d.request.id, data, stateName(d), percent < 0 ? 0 : percent, d.getBytesDownloaded(), d.startTimeMs);
    }

    private static JSONObject describe(String id, JSONObject data, String state, float percent, long bytes, long addedAt) {
        JSONObject o = new JSONObject();
        try {
            JSONObject media = data.optJSONObject("media") == null ? new JSONObject() : data.getJSONObject("media");
            o.put("id", id);
            Long renewedExpiry = latestExpiry.get(media.optString("key", ""));
            if (renewedExpiry != null) {
                if (renewedExpiry > 0) media.put("expiresAt", renewedExpiry);
                else media.remove("expiresAt");
            }
            o.put("media", media);
            // The link expired and renewal is awaited (TSX resolves a new URL and calls renew)
            o.put("renew", expired.contains(media.optString("key", "")));
            o.put("meta", data.optString("meta", ""));
            o.put("state", state);
            o.put("percent", "done".equals(state) ? 100 : percent);
            o.put("bytes", bytes);
            o.put("addedAt", addedAt);
        } catch (JSONException ignored) {
            // the keys are all non-null
        }
        return o;
    }

    /** The state names: queued, downloading, paused, done, failed, removing. */
    private static String stateName(Download d) {
        switch (d.state) {
            case Download.STATE_DOWNLOADING:
                return "downloading";
            case Download.STATE_COMPLETED:
                return "done";
            case Download.STATE_FAILED:
                return "failed";
            case Download.STATE_REMOVING:
                return "removing";
            case Download.STATE_STOPPED:
                return "paused";
            default:
                return "queued";
        }
    }

    static JSONObject parseData(byte[] data) {
        try {
            return new JSONObject(new String(data, StandardCharsets.UTF_8));
        } catch (JSONException | RuntimeException e) {
            return new JSONObject();
        }
    }

    // ---------------------------------------------------------------- The downloader

    /** Builds the downloader for a request: the episode's headers and transfer settings come from the request's data and playlists go through {@link AdFreeDataSource} for ad stripping. */
    private static final class Factory implements DownloaderFactory {
        private final Cache cache;
        private final ExecutorService executor = Executors.newFixedThreadPool(SEGMENT_THREADS);

        Factory(Cache cache) {
            this.cache = cache;
        }

        @Override
        public Downloader createDownloader(DownloadRequest request) {
            JSONObject stored = parseData(request.data).optJSONObject("media");
            Media saved = stored == null ? null : Media.of(stored);
            // The URL comes from the request (renewed already) while the headers and transfer settings come from the stored episode
            Media media = saved == null
                    ? new Media(request.uri.toString(), new HashMap<>(), request.customCacheKey, 1, false, 0)
                    : new Media(request.uri.toString(), saved.headers, saved.key, saved.connections, saved.renewable, saved.expiresAt);
            DataSource.Factory network = Http.network(media);
            DataSource.Factory upstream = () -> new AdFreeDataSource(network.createDataSource());
            CacheDataSource.Factory cached = new CacheDataSource.Factory()
                    .setCache(cache)
                    .setUpstreamDataSourceFactory(upstream);
            MediaItem item = new MediaItem.Builder()
                    .setUri(request.uri)
                    .setMimeType(request.mimeType)
                    .setCustomCacheKey(request.customCacheKey)
                    .build();
            if (MimeTypes.APPLICATION_M3U8.equals(request.mimeType)) {
                return new HlsDownloader.Factory(cached).setExecutor(executor).create(item);
            }
            if (MimeTypes.APPLICATION_MPD.equals(request.mimeType)) {
                return new DashDownloader.Factory(cached).setExecutor(executor).create(item);
            }
            return new ProgressiveDownloader(item, cached, executor);
        }
    }
}
