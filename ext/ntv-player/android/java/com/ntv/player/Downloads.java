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
import java.util.Arrays;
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
 * <p>Snapshot caching: SQLite is read once at start-up ({@link #loadAll}); afterwards state transitions update only the changed entry
 * ({@link #onDownloadChanged} / {@link #onDownloadRemoved}) and the 1-second tick updates only active in-memory downloads,
 * keeping a dirty-tracked pre-serialized {@link #snapshotJson} string so {@link #list} never blocks the UI thread on SQLite or re-serializes unchanged lists.
 */
public final class Downloads {
    private static final String TAG = "ntv.downloads";
    /** How many downloads run at once. */
    private static final int MAX_PARALLEL = 2;
    /** Segment worker threads shared by parallel HLS/DASH/progressive downloads (paired with Http.CLIENT's 16-connection pool). */
    private static final int SEGMENT_THREADS = 8;
    /** The interval (ms) at which active download progress is refreshed. */
    private static final long TICK_MS = 1000;
    /** The stop reason used for pausing (any value other than {@link Download#STOP_REASON_NONE}). */
    private static final int STOP_PAUSED = 1;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Object LOCK = new Object();
    private static Cache cache;
    private static StandaloneDatabaseProvider database;
    private static volatile DownloadManager manager;

    /** Parsed static request metadata cached per download id (avoids re-parsing request.data JSON on every 1s progress tick). */
    private static final class CachedEntry {
        byte[] rawData;
        JSONObject media;
        String meta;
        String key;
        JSONObject json;
        String state;
        float percent;
        long bytes;
        long addedAt;
        boolean renew;
        long expiry;
        /** True only for provisional entries added by {@link #add} before DownloadManager confirms them. */
        boolean optimistic;
    }

    /** id → cached entry (in order added); mutated exclusively on the main thread. */
    private static final Map<String, CachedEntry> entries = new LinkedHashMap<>();
    /** Pre-serialized JSON array for {@link #list()}, rebuilt only when {@link #entries} actually changes. */
    private static volatile String snapshotJson = "[]";
    private static final Runnable tick = Downloads::refreshActive;

    /** The identities ({@link Media#key}) of the files whose link expired and which wait for TSX to renew them. */
    private static final Set<String> expired = ConcurrentHashMap.newKeySet();
    /** Latest renewed expiry per file key so in-progress downloads report fresh expiry without mutating stored DownloadRequests. */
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
                Context app = context.getApplicationContext();
                DownloadManager m = new DownloadManager(
                        app,
                        new DefaultDownloadIndex(database(context)),
                        new Factory(cache(context)));
                m.setMaxParallelDownloads(MAX_PARALLEL);
                m.resumeDownloads();
                m.addListener(new DownloadManager.Listener() {
                    @Override
                    public void onInitialized(DownloadManager dm) {
                        keepAlive(app);
                    }

                    @Override
                    public void onDownloadChanged(DownloadManager dm, Download download, Exception error) {
                        if (error != null) Log.w(TAG, "download failed: " + download.request.id, error);
                        upsert(download);
                        publishSnapshot();
                        scheduleTickIfActive(dm);
                        keepAlive(app);
                    }

                    @Override
                    public void onDownloadRemoved(DownloadManager dm, Download download) {
                        if (entries.remove(download.request.id) != null) publishSnapshot();
                        scheduleTickIfActive(dm);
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
            if (!entries.containsKey(id)) {
                CachedEntry entry = buildEntry(id, built.data, data, "queued", 0, 0, System.currentTimeMillis());
                entry.optimistic = true;
                entries.put(id, entry);
                publishSnapshot();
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
            if (d.state == Download.STATE_FAILED || d.state == Download.STATE_STOPPED || d.state == Download.STATE_QUEUED) {
                m.addDownload(request(id, media, data), d.stopReason);
            }
            // Refresh the entry's renew flag and expiry in place without touching SQLite
            if (refreshMetadataFlags(id)) publishSnapshot();
            scheduleTickIfActive(m);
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

    /** Receives the expiry notice (on the main thread, registered once): marks affected entries in memory without querying SQLite. */
    private static void listen() {
        if (listening) return;
        listening = true;
        Http.hub().addRenewListener(key -> {
            expired.add(key);
            MAIN.post(() -> {
                boolean changed = false;
                for (CachedEntry e : entries.values()) {
                    if (key.equals(e.key) && updateEntryFlags(e)) changed = true;
                }
                if (changed) publishSnapshot();
            });
        });
    }

    /** Every download as a cached pre-serialized JSON array; lock-free O(1) read on every poll. */
    public static String list() {
        if (manager == null) MAIN.post(() -> manager(NtvInit.context()));
        return snapshotJson;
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
        manager(context);
        keepAlive(context);
    }

    static void keepAlive(Context context) {
        DownloadManager m = manager;
        if (m == null || !m.isInitialized() || !NtvInit.visible() || !hasWork(m)) return;
        if (Build.VERSION.SDK_INT >= 34) {
            NtvDownloadJob.schedule(context);
        } else {
            try {
                DownloadService.start(context, NtvDownloadService.class);
            } catch (RuntimeException e) {
                Log.w(TAG, "starting the download service failed", e);
            }
        }
    }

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

    // ---------------------------------------------------------------- Incremental in-memory snapshot

    /** Reads every download out of SQLite once at start-up. */
    private static void loadAll(DownloadManager m) {
        List<String> unreadable = new ArrayList<>();
        entries.clear();
        try (DownloadCursor cursor = m.getDownloadIndex().getDownloads()) {
            while (cursor.moveToNext()) {
                Download d = cursor.getDownload();
                JSONObject data = parseData(d.request.data);
                JSONObject stored = data.optJSONObject("media");
                if (stored != null && Media.of(stored) != null) {
                    entries.put(d.request.id, buildEntry(d, data));
                } else {
                    unreadable.add(d.request.id);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "reading the download list failed", e);
        }
        for (Download d : m.getCurrentDownloads()) upsert(d);
        for (String id : unreadable) {
            Log.w(TAG, "deleting an unreadable download: " + id);
            m.removeDownload(id);
        }
        publishSnapshot();
        scheduleTickIfActive(m);
    }

    /** Main thread 1 Hz tick: updates ONLY active in-memory downloads without touching SQLite or re-parsing completed items. */
    private static void refreshActive() {
        DownloadManager m = manager;
        if (m == null) return;
        MAIN.removeCallbacks(tick);
        boolean active = false;
        boolean dirty = false;
        long now = System.currentTimeMillis();
        // Prune optimistic "queued" entries that failed to enter the manager within 10 seconds
        for (Iterator<Map.Entry<String, CachedEntry>> it = entries.entrySet().iterator(); it.hasNext(); ) {
            CachedEntry e = it.next().getValue();
            if (e.optimistic && now - e.addedAt >= 10_000) {
                it.remove();
                dirty = true;
            }
        }
        for (Download d : m.getCurrentDownloads()) {
            if (upsert(d)) dirty = true;
            if (d.state == Download.STATE_DOWNLOADING || d.state == Download.STATE_QUEUED) active = true;
        }
        if (dirty) publishSnapshot();
        if (active) MAIN.postDelayed(tick, TICK_MS);
    }

    private static void scheduleTickIfActive(DownloadManager m) {
        MAIN.removeCallbacks(tick);
        for (Download d : m.getCurrentDownloads()) {
            if (d.state == Download.STATE_DOWNLOADING || d.state == Download.STATE_QUEUED) {
                MAIN.postDelayed(tick, TICK_MS);
                return;
            }
        }
    }

    /** Inserts or updates one download entry in memory, reusing its parsed `media`/`meta` when `request.data` bytes have not changed. */
    private static boolean upsert(Download d) {
        String id = d.request.id;
        String state = stateName(d);
        float rawPercent = d.getPercentDownloaded();
        float percent = "done".equals(state) ? 100f : (rawPercent < 0 ? 0f : rawPercent);
        long bytes = d.getBytesDownloaded();
        long addedAt = d.startTimeMs;

        CachedEntry existing = entries.get(id);
        if (existing != null && Arrays.equals(existing.rawData, d.request.data)) {
            existing.optimistic = false;
            boolean changed = !state.equals(existing.state)
                    || Float.compare(percent, existing.percent) != 0
                    || bytes != existing.bytes
                    || addedAt != existing.addedAt;
            changed |= updateEntryFlags(existing);
            if (!changed) return false;
            existing.state = state;
            existing.percent = percent;
            existing.bytes = bytes;
            existing.addedAt = addedAt;
            writeDynamicFields(existing);
            return true;
        }
        entries.put(id, buildEntry(d, parseData(d.request.data)));
        return true;
    }

    private static boolean refreshMetadataFlags(String id) {
        CachedEntry e = entries.get(id);
        return e != null && updateEntryFlags(e);
    }

    private static boolean updateEntryFlags(CachedEntry e) {
        boolean nowRenew = expired.contains(e.key);
        Long renewedExpiry = latestExpiry.get(e.key);
        long nowExpiry = renewedExpiry != null ? renewedExpiry : -1L;
        if (nowRenew == e.renew && nowExpiry == e.expiry) return false;
        e.renew = nowRenew;
        e.expiry = nowExpiry;
        try {
            if (renewedExpiry != null) {
                if (renewedExpiry > 0) e.media.put("expiresAt", renewedExpiry);
                else e.media.remove("expiresAt");
            }
            e.json.put("renew", nowRenew);
        } catch (JSONException ignored) {
            // keys are non-null
        }
        return true;
    }

    private static CachedEntry buildEntry(Download d, JSONObject data) {
        String state = stateName(d);
        float p = d.getPercentDownloaded();
        return buildEntry(d.request.id, d.request.data, data, state, p < 0 ? 0 : p, d.getBytesDownloaded(), d.startTimeMs);
    }

    private static CachedEntry buildEntry(String id, byte[] rawData, JSONObject data, String state, float percent, long bytes, long addedAt) {
        CachedEntry e = new CachedEntry();
        e.rawData = rawData;
        e.media = data.optJSONObject("media") == null ? new JSONObject() : data.optJSONObject("media");
        e.meta = data.optString("meta", "");
        e.key = e.media.optString("key", "");
        e.state = state;
        e.percent = "done".equals(state) ? 100f : percent;
        e.bytes = bytes;
        e.addedAt = addedAt;
        e.renew = expired.contains(e.key);
        Long renewedExpiry = latestExpiry.get(e.key);
        e.expiry = renewedExpiry != null ? renewedExpiry : -1L;
        e.json = new JSONObject();
        try {
            if (renewedExpiry != null) {
                if (renewedExpiry > 0) e.media.put("expiresAt", renewedExpiry);
                else e.media.remove("expiresAt");
            }
            e.json.put("id", id);
            e.json.put("media", e.media);
            e.json.put("renew", e.renew);
            e.json.put("meta", e.meta);
            writeDynamicFields(e);
        } catch (JSONException ignored) {
            // keys are non-null
        }
        return e;
    }

    private static void writeDynamicFields(CachedEntry e) {
        try {
            e.json.put("state", e.state);
            e.json.put("percent", e.percent);
            e.json.put("bytes", e.bytes);
            e.json.put("addedAt", e.addedAt);
        } catch (JSONException ignored) {
            // keys are non-null
        }
    }

    private static void publishSnapshot() {
        JSONArray out = new JSONArray();
        for (CachedEntry e : entries.values()) out.put(e.json);
        snapshotJson = out.toString();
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
