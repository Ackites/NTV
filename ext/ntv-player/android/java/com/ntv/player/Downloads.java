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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Offline downloads: Media3's download framework sharing one cache with playback.
 * Loads SQLite entries once at start-up into {@link #known}, then updates in memory on state transitions
 * and 1 Hz active ticks into {@link #snapshotJson} so {@link #list()} is always an O(1) lock-free read.
 */
public final class Downloads {
    private static final String TAG = "ntv.downloads";
    private static final int MAX_PARALLEL = 2;
    private static final int SEGMENT_THREADS = 8;
    private static final long TICK_MS = 1000;
    private static final long PENDING_TTL_MS = 10_000;
    private static final int STOP_PAUSED = 1;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Object LOCK = new Object();
    private static Cache cache;
    private static StandaloneDatabaseProvider database;
    private static volatile DownloadManager manager;
    /** Released once the initial SQLite download index has been loaded into {@link #snapshotJson}. */
    private static final CountDownLatch INITIALIZED = new CountDownLatch(1);

    /** Main-thread cache of known downloads (loaded from SQLite once, then kept current via listener & active ticks). */
    private static final Map<String, Download> known = new LinkedHashMap<>();
    /** Provisional "queued" items added by {@link #add} before DownloadManager confirms them (expires after 10s). */
    private static final Map<String, JSONObject> pending = new LinkedHashMap<>();
    /** Pre-serialized JSON array served lock-free by {@link #list()}. */
    private static volatile String snapshotJson = "[]";
    private static final Runnable tick = () -> {
        DownloadManager m = manager;
        if (m != null) rebuild(m);
    };

    /** File identities ({@link Media#key}) whose links expired and await renewal from TSX. */
    private static final Set<String> expired = ConcurrentHashMap.newKeySet();
    /** Latest renewed expiry per file key so active downloads reflect fresh expiry without rewriting stored requests. */
    private static final Map<String, Long> latestExpiry = new ConcurrentHashMap<>();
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

    /** Process-wide download manager (main thread only). */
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
                        rebuild(dm);
                        keepAlive(app);
                    }

                    @Override
                    public void onDownloadChanged(DownloadManager dm, Download download, Exception error) {
                        if (error != null) Log.w(TAG, "download failed: " + download.request.id, error);
                        known.put(download.request.id, download);
                        pending.remove(download.request.id);
                        rebuild(dm);
                        keepAlive(app);
                    }

                    @Override
                    public void onDownloadRemoved(DownloadManager dm, Download download) {
                        known.remove(download.request.id);
                        pending.remove(download.request.id);
                        rebuild(dm);
                    }
                });
                manager = m;
                try {
                    loadIndex(m);
                } finally {
                    INITIALIZED.countDown();
                }
            }
            return manager;
        }
    }

    /** Schedules eager DownloadManager initialization on the main thread after the cache opens at process startup. */
    static void warmUp(Context context) {
        if (INITIALIZED.getCount() > 0) MAIN.post(() -> manager(context));
    }

    // ---------------------------------------------------------------- JNI interface (called from Rust on any thread)

    /** Adds a download: {"id","media":{url,headers,key,connections,renewable},"title","meta"}. */
    public static void add(String json) throws JSONException {
        Context context = NtvInit.context();
        JSONObject task = new JSONObject(json);
        String id = task.getString("id");
        Media media = Media.of(task.getJSONObject("media"));
        if (media == null) throw new JSONException("a download needs an address");
        JSONObject mediaJson = media.toJson();
        String meta = task.optString("meta", "");
        JSONObject data = new JSONObject();
        data.put("media", mediaJson);
        data.put("title", task.optString("title", ""));
        data.put("meta", meta);
        DownloadRequest built = request(id, media, data);
        MAIN.post(() -> {
            DownloadManager m = manager(context);
            m.addDownload(built);
            // Publish an immediate provisional "queued" entry so TSX polling right after add() sees active work.
            if (!known.containsKey(id) && !pending.containsKey(id)) {
                pending.put(id, itemJson(id, mediaJson, "queued", 0f, 0L, System.currentTimeMillis(), meta));
                rebuild(m);
            }
        });
    }

    /**
     * Renews a download's URL ({"url","headers","expiresAt"}): active transfers switch live in {@link Http#hub()},
     * while stopped/queued/failed downloads re-enqueue with the new URL (retaining cached bytes by key).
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
            Http.put(data, "media", media.toJson());
            if (d.state == Download.STATE_FAILED || d.state == Download.STATE_STOPPED || d.state == Download.STATE_QUEUED) {
                m.addDownload(request(id, media, data), d.stopReason);
            }
            rebuild(m);
        });
    }

    private static DownloadRequest request(String id, Media media, JSONObject data) {
        DownloadRequest.Builder req = new DownloadRequest.Builder(id, Uri.parse(media.url))
                .setData(data.toString().getBytes(StandardCharsets.UTF_8));
        if (media.isHls()) req.setMimeType(MimeTypes.APPLICATION_M3U8);
        else if (media.isDash()) req.setMimeType(MimeTypes.APPLICATION_MPD);
        else req.setCustomCacheKey(media.key);
        return req.build();
    }

    private static Download find(DownloadManager m, String id) {
        for (Download d : m.getCurrentDownloads()) if (d.request.id.equals(id)) return d;
        Download cached = known.get(id);
        if (cached != null) return cached;
        try {
            return m.getDownloadIndex().getDownload(id);
        } catch (Exception e) {
            return null;
        }
    }

    private static void listen() {
        if (listening) return;
        listening = true;
        Http.hub().addRenewListener(key -> {
            expired.add(key);
            MAIN.post(() -> {
                DownloadManager m = manager;
                if (m != null) rebuild(m);
            });
        });
    }

    /** Returns every download as a pre-serialized JSON array (waits briefly on first cold-start call until SQLite index loads). */
    public static String list() {
        if (INITIALIZED.getCount() > 0) {
            Context context = NtvInit.context();
            if (Looper.myLooper() == Looper.getMainLooper()) {
                manager(context);
            } else {
                MAIN.post(() -> manager(context));
                try {
                    INITIALIZED.await(3, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
        }
        return snapshotJson;
    }

    /** Pauses or resumes a download; resuming a terminal failed download re-adds its request. */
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

    /** Deletes a download and its cached segments. */
    public static void remove(String id) {
        Context context = NtvInit.context();
        MAIN.post(() -> {
            DownloadManager m = manager(context);
            if (pending.remove(id) != null) rebuild(m);
            m.removeDownload(id);
        });
    }

    // ---------------------------------------------------------------- Keeping the process alive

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

    // ---------------------------------------------------------------- In-memory snapshot

    /** Reads SQLite once at start-up, purging unreadable legacy entries, then publishes the initial snapshot. */
    private static void loadIndex(DownloadManager m) {
        known.clear();
        List<String> unreadable = new ArrayList<>();
        try (DownloadCursor cursor = m.getDownloadIndex().getDownloads()) {
            while (cursor.moveToNext()) {
                Download d = cursor.getDownload();
                JSONObject stored = parseData(d.request.data).optJSONObject("media");
                if (stored != null && Media.of(stored) != null) known.put(d.request.id, d);
                else unreadable.add(d.request.id);
            }
        } catch (Exception e) {
            Log.w(TAG, "reading the download list failed", e);
        }
        for (String id : unreadable) {
            Log.w(TAG, "deleting an unreadable download: " + id);
            m.removeDownload(id);
        }
        rebuild(m);
    }

    /** Rebuilds {@link #snapshotJson} strictly from in-memory {@link #known}, live downloads, and {@link #pending} (no SQLite I/O). */
    private static void rebuild(DownloadManager m) {
        MAIN.removeCallbacks(tick);
        for (Download d : m.getCurrentDownloads()) {
            known.put(d.request.id, d);
            pending.remove(d.request.id);
        }
        long now = System.currentTimeMillis();
        for (Iterator<Map.Entry<String, JSONObject>> it = pending.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, JSONObject> e = it.next();
            if (known.containsKey(e.getKey()) || now - e.getValue().optLong("addedAt") >= PENDING_TTL_MS) it.remove();
        }
        JSONArray out = new JSONArray();
        boolean active = !pending.isEmpty();
        for (Download d : known.values()) {
            JSONObject data = parseData(d.request.data);
            JSONObject media = data.optJSONObject("media");
            if (media == null) media = new JSONObject();
            String state = stateName(d);
            float percent = "done".equals(state) ? 100f : Math.max(0f, d.getPercentDownloaded());
            out.put(itemJson(d.request.id, media, state, percent, d.getBytesDownloaded(), d.startTimeMs, data.optString("meta", "")));
            if (d.state == Download.STATE_DOWNLOADING || d.state == Download.STATE_QUEUED) active = true;
        }
        for (JSONObject p : pending.values()) out.put(p);
        snapshotJson = out.toString();
        if (active) MAIN.postDelayed(tick, TICK_MS);
    }

    private static JSONObject itemJson(String id, JSONObject media, String state, float percent, long bytes, long addedAt, String meta) {
        String key = media.optString("key", "");
        Long renewedExpiry = latestExpiry.get(key);
        if (renewedExpiry != null) {
            if (renewedExpiry > 0) Http.put(media, "expiresAt", renewedExpiry);
            else media.remove("expiresAt");
        }
        JSONObject item = new JSONObject();
        Http.put(item, "id", id);
        Http.put(item, "media", media);
        Http.put(item, "state", state);
        Http.put(item, "percent", percent);
        Http.put(item, "bytes", bytes);
        Http.put(item, "addedAt", addedAt);
        Http.put(item, "renew", expired.contains(key));
        Http.put(item, "meta", meta);
        return item;
    }

    /** The state names: queued, downloading, paused, done, failed, removing. */
    private static String stateName(Download d) {
        switch (d.state) {
            case Download.STATE_DOWNLOADING: return "downloading";
            case Download.STATE_COMPLETED: return "done";
            case Download.STATE_FAILED: return "failed";
            case Download.STATE_REMOVING: return "removing";
            case Download.STATE_STOPPED: return "paused";
            default: return "queued";
        }
    }

    private static JSONObject parseData(byte[] data) {
        try {
            return new JSONObject(new String(data, StandardCharsets.UTF_8));
        } catch (JSONException | RuntimeException e) {
            return new JSONObject();
        }
    }

    // ---------------------------------------------------------------- The downloader

    /** Builds the downloader for a request with headers, transfer settings, and HLS ad stripping. */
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
