package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.cache.Cache;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.NoOpCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;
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
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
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
    /** The connection and read timeouts (ms). */
    private static final int HTTP_TIMEOUT_MS = 15_000;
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
                DownloadManager m = new DownloadManager(
                        context,
                        new DefaultDownloadIndex(database(context)),
                        new Factory(cache(context)));
                m.setMaxParallelDownloads(MAX_PARALLEL);
                m.addListener(new DownloadManager.Listener() {
                    @Override
                    public void onDownloadChanged(DownloadManager dm, Download download, Exception error) {
                        if (error != null) Log.w(TAG, "下载出错：" + download.request.id, error);
                        refresh();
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

    public static void add(String json) throws JSONException {
        Context context = NtvInit.context();
        JSONObject task = new JSONObject(json);
        String id = task.getString("id");
        String url = task.getString("url");
        JSONObject data = new JSONObject();
        data.put("headers", task.optJSONObject("headers") == null ? new JSONObject() : task.getJSONObject("headers"));
        data.put("title", task.optString("title", ""));
        data.put("meta", task.optString("meta", ""));
        DownloadRequest.Builder request = new DownloadRequest.Builder(id, Uri.parse(url))
                .setData(data.toString().getBytes(StandardCharsets.UTF_8));
        if (isHls(url)) request.setMimeType(MimeTypes.APPLICATION_M3U8);
        DownloadService.sendAddDownload(context, NtvDownloadService.class, request.build(), true);
        // A "queued" entry goes into the snapshot first so TSX sees it at once
        MAIN.post(() -> {
            manager(context);
            synchronized (snapshot) {
                if (!snapshot.containsKey(id)) {
                    snapshot.put(id, describe(id, url, data, "queued", 0, 0, System.currentTimeMillis()));
                }
            }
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

    public static void setPaused(String id, boolean paused) {
        Context context = NtvInit.context();
        DownloadService.sendSetStopReason(
                context, NtvDownloadService.class, id, paused ? STOP_PAUSED : Download.STOP_REASON_NONE, !paused);
    }

    public static void remove(String id) {
        DownloadService.sendRemoveDownload(NtvInit.context(), NtvDownloadService.class, id, false);
    }

    // ---------------------------------------------------------------- The snapshot

    /** Reads every download out of the database at start-up. */
    private static void loadAll(DownloadManager m) {
        try (DownloadCursor cursor = m.getDownloadIndex().getDownloads()) {
            synchronized (snapshot) {
                snapshot.clear();
                while (cursor.moveToNext()) {
                    Download d = cursor.getDownload();
                    snapshot.put(d.request.id, describe(d));
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "读取下载列表失败", e);
        }
        refresh();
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
            Log.w(TAG, "刷新下载列表失败", e);
        }
        if (active) MAIN.postDelayed(tick, TICK_MS);
    }

    private static JSONObject describe(Download d) {
        JSONObject data = parseData(d.request.data);
        float percent = d.getPercentDownloaded();
        return describe(d.request.id, d.request.uri.toString(), data, stateName(d),
                percent < 0 ? 0 : percent, d.getBytesDownloaded(), d.startTimeMs);
    }

    private static JSONObject describe(
            String id, String url, JSONObject data, String state, float percent, long bytes, long addedAt) {
        JSONObject o = new JSONObject();
        try {
            o.put("id", id);
            o.put("url", url);
            o.put("headers", data.optJSONObject("headers") == null ? new JSONObject() : data.getJSONObject("headers"));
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

    static boolean isHls(String url) {
        return url.toLowerCase(Locale.ROOT).contains(".m3u8");
    }

    // ---------------------------------------------------------------- The downloader

    private static final class Factory implements DownloaderFactory {
        private final Cache cache;
        private final ExecutorService executor = Executors.newFixedThreadPool(SEGMENT_THREADS);

        Factory(Cache cache) {
            this.cache = cache;
        }

        @Override
        public Downloader createDownloader(DownloadRequest request) {
            Map<String, String> headers = new java.util.HashMap<>();
            JSONObject h = parseData(request.data).optJSONObject("headers");
            if (h != null) {
                for (Iterator<String> keys = h.keys(); keys.hasNext(); ) {
                    String key = keys.next();
                    headers.put(key, h.optString(key, ""));
                }
            }
            DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                    .setAllowCrossProtocolRedirects(true)
                    .setConnectTimeoutMs(HTTP_TIMEOUT_MS)
                    .setReadTimeoutMs(HTTP_TIMEOUT_MS);
            String userAgent = NtvPlayerView.removeIgnoreCase(headers, "User-Agent");
            if (userAgent != null) http.setUserAgent(userAgent);
            http.setDefaultRequestProperties(headers);
            DataSource.Factory upstream = () -> new AdFreeDataSource(http.createDataSource());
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
            return new ProgressiveDownloader(item, cached, executor);
        }
    }
}
