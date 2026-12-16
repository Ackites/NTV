package com.ntv.player;

import android.content.Context;
import android.graphics.Color;
import android.hardware.display.DisplayManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.system.ErrnoException;
import android.system.Os;
import android.util.Log;
import android.view.Display;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.widget.FrameLayout;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import com.ntv.player.transfer.TransferHub;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The NTV player view: renders video and subtitles through a {@link SurfaceView} backed by the unified LGPL
 * {@code libmpv} Rust engine ({@code ext/ntv-player/src/mpv/}) and is driven by {@code ntv.player} over JNI.
 *
 * <ul>
 *   <li><b>Single files / SMB / TransferHub / SimpleCache / Discs (Blu-ray &amp; DVD ISO)</b> stream directly via
 *       {@code ntv://} ({@link StreamBridge});
 *   <li><b>HLS &amp; DASH</b> stream via {@link LocalMediaProxy} ({@code 127.0.0.1:0}) preserving ad stripping,
 *       offline {@code SimpleCache} hits, post-redirect URIs, and cross-origin credential stripping;
 *   <li><b>Surface lifecycle</b>: {@code surfaceCreated} passes the {@link android.view.Surface} as a JNI
 *       {@code GlobalRef} for {@code wid}; {@code surfaceChanged} updates {@code android-surface-size};
 *       {@code surfaceDestroyed} synchronously sets {@code vo=null} and {@code wid=0} before releasing the reference
 *       so background audio continues cleanly with the screen off;
 *   <li><b>Threading</b>: all public props/commands and all NSH event emissions run strictly on the UI thread;
 *       {@link #release()} synchronously stops and joins the mpv event thread before zeroing {@code handle}.
 * </ul>
 */
public final class NtvPlayerView extends FrameLayout implements SurfaceHolder.Callback, PlaybackSession.StateSource {
    private static final String TAG = "ntv.player";
    /** Minimum interval (ms) between coalesced brightness/volume events during gesture drags. */
    private static final long LEVELS_INTERVAL_MS = 100;
    /** Byte sample size for extensionless HTTP(S) transport sniffing (`#EXTM3U` / `<MPD`). */
    private static final int PROBE_HEAD_BYTES = 512;

    private static final ExecutorService PROBE_EXECUTOR = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "ntv-transport-probe");
        t.setDaemon(true);
        return t;
    });

    /**
     * Currently active player view on the Android UI thread.
     *
     * <p>libmpv 0.36's {@code ao_audiotrack} stores Java class/method IDs in process-global statics
     * without reference counting, so tearing down a superseded {@code MpvEngine} while a newer one is
     * active zeroes {@code AudioTrack} method IDs under the new audio thread ({@code SIGABRT}).
     * Releasing any prior view synchronously before creating a new {@code MpvEngine} guarantees single
     * active ownership across deferred NSH page teardown (e.g. Back followed immediately by Play).
     */
    private static NtvPlayerView activeInstance;

    /** System fonts symlinked into an app cache directory so libass has instant CJK + Latin coverage without fontconfig. */
    private static final String[] CJK_FONTS = {
        "/system/fonts/NotoSansCJK-Regular.ttc",
        "/system/fonts/NotoSerifCJK-Regular.ttc",
        "/system/fonts/NotoSansSC-Regular.otf",
        "/system/fonts/DroidSansFallback.ttf",
        "/system/fonts/HarmonyOS_Sans_SC_Regular.ttf",
        "/system/fonts/MiLanProVF.ttf",
    };
    private static final String[] LATIN_FONTS = {
        "/system/fonts/Roboto-Regular.ttf",
        "/system/fonts/Roboto-Bold.ttf",
        "/system/fonts/Roboto-Italic.ttf",
        "/system/fonts/Roboto-BoldItalic.ttf",
        "/system/fonts/DroidSans.ttf",
    };

    private final SurfaceView surface;
    private final float density;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Runnable applySource = this::applySource;
    private final Runnable flushLevels = this::reportLevels;
    private final Levels levels;
    private final PlaybackSession session;
    private final AudioFocusGuard audioFocus;
    private final AudioPassthroughProbe passthroughProbe;
    private final TransferHub.RenewListener renewListener = key -> ui.post(() -> onExpired(key));

    /** The Rust NSH ComponentContext outlet; 0 once released. */
    private long handle;
    /** The Rust {@code MpvEngine} handle; 0 if unavailable or released. */
    private long mpvHandle;
    private long activeStreamId;
    private String activeProxySession = "";

    private Media media;
    private Media pendingMedia;
    private boolean sourcePending;
    private boolean probeInFlight;
    private long loadGeneration;
    private final List<Media.Subtitle> queuedSubtitles = new ArrayList<>();
    private boolean userPaused;
    private boolean casting;
    private boolean released;
    private long lastLevelsAtMs;
    private boolean levelsPending;

    // Playback state mirrored from Rust MpvEngine for PlaybackSession.StateSource (read on main thread).
    private volatile boolean statePlaying;
    private volatile boolean stateBuffering;
    private volatile boolean stateEnded;
    private volatile long statePositionMs;
    private volatile long stateDurationMs;
    private volatile float stateSpeed = 1f;

    public NtvPlayerView(Context context, long handle) {
        super(context);
        if (activeInstance != null && activeInstance != this) {
            Log.i(TAG, "releasing superseded player view before creating new libmpv instance");
            activeInstance.release();
        }
        activeInstance = this;
        this.handle = handle;
        this.density = context.getResources().getDisplayMetrics().density;
        setBackgroundColor(Color.BLACK);

        surface = new SurfaceView(context);
        surface.getHolder().addCallback(this);
        addView(surface, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        String cacheDir = context.getCacheDir().getAbsolutePath();
        String fontDir = prepareFontDir(context);
        String hdrJson = displayHdr(context).toString();
        mpvHandle = nativeMpvCreate(this, cacheDir, fontDir, hdrJson);
        if (mpvHandle == 0) {
            emit("error", Http.put(Http.put(new JSONObject(), "message", "libmpv initialization failed"),
                    "code", "ERR_PLAYER_UNAVAILABLE"));
        }

        session = new PlaybackSession(context, this, action -> emit("media", action));
        audioFocus = new AudioFocusGuard(context, new AudioFocusGuard.Listener() {
            @Override
            public void onPermanentFocusLossOrNoisy() {
                if (!released) emit("media", Http.put(new JSONObject(), "action", "pause"));
            }

            @Override
            public void onTransientPause(boolean paused) {
                if (!released && mpvHandle != 0) nativeMpvSetTransientPaused(mpvHandle, paused);
            }

            @Override
            public void onDucked(boolean ducked) {
                if (!released && mpvHandle != 0) nativeMpvSetDucked(mpvHandle, ducked);
            }
        });
        levels = new Levels(context);
        passthroughProbe = new AudioPassthroughProbe(context, ui, codecsJson -> {
            if (!released && mpvHandle != 0) nativeMpvSetHostPassthroughCodecs(mpvHandle, codecsJson);
        });
        if (mpvHandle != 0) passthroughProbe.start();
        ui.post(this::reportLevels);
        Http.hub().addRenewListener(renewListener);
    }

    // ---------------------------------------------------------------- SurfaceHolder.Callback

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        if (released || mpvHandle == 0) return;
        nativeMpvAttachSurface(mpvHandle, holder.getSurface());
        int w = surface.getWidth();
        int h = surface.getHeight();
        if (w > 0 && h > 0) nativeMpvResizeSurface(mpvHandle, w, h);
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        if (released || mpvHandle == 0) return;
        nativeMpvResizeSurface(mpvHandle, width, height);
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        // Synchronous vo=null + wid=0 before Surface becomes invalid so EGL never renders to a destroyed surface.
        if (mpvHandle != 0) nativeMpvDetachSurface(mpvHandle);
    }

    // ---------------------------------------------------------------- Props (called from Rust on UI thread)

    public void setMedia(String json) {
        Media next = Media.parse(json);
        Media currentTarget = sourcePending ? pendingMedia : media;
        boolean same = next == null ? currentTarget == null : next.equals(currentTarget);
        boolean renewal = next != null && next.renews(currentTarget);
        if (!same && !renewal) {
            loadGeneration++;
            probeInFlight = false;
            queuedSubtitles.clear();
        }
        pendingMedia = next;
        scheduleSource();
    }

    public void setPaused(boolean paused) {
        if (released) return;
        userPaused = paused;
        updateAudioFocus();
        if (mpvHandle != 0) nativeMpvSetPaused(mpvHandle, paused);
    }

    public void setRate(double value) {
        if (mpvHandle != 0) nativeMpvSetRate(mpvHandle, value);
    }

    public void setResizeMode(String value) {
        if (mpvHandle != 0) nativeMpvSetResizeMode(mpvHandle, value == null ? "fit" : value);
    }

    public void setDecoderMode(String value) {
        if (mpvHandle != 0) nativeMpvSetDecoderMode(mpvHandle, value == null ? "auto" : value);
    }

    public void setSubtitleInset(double dp) {
        if (mpvHandle != 0) nativeMpvSetSubtitleInsetPx(mpvHandle, Math.max(0.0, dp) * density);
    }

    public void setSubtitleDelay(double seconds) {
        if (mpvHandle != 0) nativeMpvSetSubtitleDelay(mpvHandle, seconds);
    }

    public void setAudioDelay(double seconds) {
        if (mpvHandle != 0) nativeMpvSetAudioDelay(mpvHandle, seconds);
    }

    public void setQuality(String value) {
        if (mpvHandle != 0) nativeMpvSetQuality(mpvHandle, value == null ? "auto" : value);
    }

    public void setSubtitleStyle(String json) {
        if (mpvHandle != 0) nativeMpvSetSubtitleStyle(mpvHandle, json == null ? "" : json);
    }

    public void setTrackPrefs(String json) {
        if (mpvHandle != 0) nativeMpvSetTrackPrefs(mpvHandle, json == null ? "" : json);
    }

    public void setAudioNightMode(boolean enabled) {
        if (mpvHandle != 0) nativeMpvSetAudioNightMode(mpvHandle, enabled);
    }

    public void setAudioPassthrough(String json) {
        if (mpvHandle != 0) nativeMpvSetAudioPassthrough(mpvHandle, json == null ? "" : json);
    }

    public void setSession(String json) {
        if (released) return;
        session.setInfo(json);
    }

    public void setCast(String json) {
        if (released) return;
        casting = json != null && !json.isEmpty() && !"null".equals(json);
        updateAudioFocus();
        session.setCast(json);
    }

    // ---------------------------------------------------------------- Commands (called from Rust on UI thread)

    public void seekTo(double seconds) {
        if (mpvHandle != 0) nativeMpvSeek(mpvHandle, seconds);
    }

    public void selectTrack(String json) {
        if (mpvHandle == 0) return;
        try {
            JSONObject args = new JSONObject(json);
            nativeMpvSelectTrack(mpvHandle, args.optString("type", "audio"), args.optString("id", ""));
        } catch (JSONException ignored) {
            // Malformed command arguments: ignore
        }
    }

    /** Dynamically appends external subtitles to the active episode without reloading playback. */
    public void addSubtitles(String json) {
        if (released || mpvHandle == 0 || json == null || json.isEmpty()) return;
        try {
            JSONArray raw = new JSONArray(json);
            List<Media.Subtitle> parsed = Media.Subtitle.list(raw);
            if (parsed.isEmpty()) return;
            if (sourcePending) {
                if (pendingMedia != null) queuedSubtitles.addAll(parsed);
                return;
            }
            if (probeInFlight) {
                queuedSubtitles.addAll(parsed);
                return;
            }
            if (media == null) return;
            nativeMpvAddSubtitles(mpvHandle, Media.subtitlesJson(parsed));
        } catch (JSONException ignored) {
            // Malformed command arguments: ignore
        }
    }

    public void setBrightness(double value) {
        if (released) return;
        levels.setBrightness(value);
        scheduleLevels();
    }

    public void setVolume(double value) {
        if (released) return;
        levels.setVolume(value);
        scheduleLevels();
    }

    /** Captures the active video frame via {@code libmpv} into persistent custom cover storage and emits {@code coverCaptured}. */
    public void captureCover(String key) {
        if (released) return;
        String cleanKey = CoverExtractor.sanitizeKey(key);
        if (cleanKey == null) {
            emit("coverCaptured", Http.put(Http.put(Http.put(new JSONObject(), "key", key == null ? "" : key),
                    "ok", false), "error", "Invalid cover key"));
            return;
        }
        if (mpvHandle == 0 || media == null) {
            emit("coverCaptured", Http.put(Http.put(Http.put(new JSONObject(), "key", cleanKey),
                    "ok", false), "error", "No active video frame"));
            return;
        }
        try {
            File tmp = CoverExtractor.tempCaptureFile(getContext(), cleanKey);
            nativeMpvCaptureCover(mpvHandle, cleanKey, tmp.getAbsolutePath());
        } catch (IOException e) {
            String msg = e.getMessage() != null ? e.getMessage() : "Unable to allocate cover capture file";
            emit("coverCaptured", Http.put(Http.put(Http.put(new JSONObject(), "key", cleanKey),
                    "ok", false), "error", msg));
        }
    }

    /** Releases the engine, sessions, proxies, and wake locks; never used afterwards. */
    public void release() {
        if (released) return;
        released = true;
        loadGeneration++;
        probeInFlight = false;
        queuedSubtitles.clear();
        if (activeInstance == this) activeInstance = null;
        handle = 0;
        ui.removeCallbacks(applySource);
        ui.removeCallbacks(flushLevels);
        surface.getHolder().removeCallback(this);
        Http.hub().removeRenewListener(renewListener);
        passthroughProbe.release();
        audioFocus.release();
        session.release();

        long mpv = mpvHandle;
        mpvHandle = 0;
        if (mpv != 0) nativeMpvDestroy(mpv);

        releaseActiveMediaPlumbing();
        setKeepScreenOn(false);
        levels.setBrightness(-1);
    }

    // ---------------------------------------------------------------- Media Loading & Renewal

    private void scheduleSource() {
        if (!sourcePending && !released) {
            sourcePending = true;
            ui.post(applySource);
        }
    }

    private void applySource() {
        sourcePending = false;
        if (released || mpvHandle == 0) return;
        Media next = pendingMedia;
        if (next == null ? media == null : next.equals(media)) {
            if (next == null) {
                queuedSubtitles.clear();
            } else if (!probeInFlight) {
                flushQueuedSubtitles();
            }
            return;
        }
        // Signed direct-link renewal for the same file key: update TransferHub in place without reloading libmpv.
        if (next != null && next.renews(media)) {
            media = next;
            Http.hub().renew(next.key, next.url, next.headers);
            if (!probeInFlight) flushQueuedSubtitles();
            return;
        }
        final long gen = ++loadGeneration;
        probeInFlight = false;
        media = next;
        updateAudioFocus();
        releaseActiveMediaPlumbing();

        if (next == null) {
            queuedSubtitles.clear();
            nativeMpvStop(mpvHandle);
            return;
        }

        if (next.needsTransportProbe()) {
            probeInFlight = true;
            emit("loadStart", new JSONObject());
            PROBE_EXECUTOR.execute(() -> {
                String resolvedHint = probeHttpTransport(next);
                ui.post(() -> {
                    if (released || mpvHandle == 0 || loadGeneration != gen) return;
                    probeInFlight = false;
                    startResolvedMedia(next.withStreamHint(resolvedHint), /* emitLoadStart= */ false);
                });
            });
            return;
        }

        startResolvedMedia(next, /* emitLoadStart= */ true);
    }

    private void startResolvedMedia(Media resolved, boolean emitLoadStart) {
        final long[] registeredId = new long[1];
        long streamId = StreamBridge.register(getContext(), resolved, (hash, size) -> ui.post(() -> {
            if (!released && handle != 0 && activeStreamId == registeredId[0]) {
                emit("videoHash", Http.put(Http.put(new JSONObject(), "hash", hash), "size", size));
            }
        }));
        registeredId[0] = streamId;
        activeStreamId = streamId;

        String playbackUrl;
        String proxyId = "";
        boolean isDirect = resolved.isDirectProtocol();
        if (isDirect) {
            playbackUrl = resolved.url;
        } else if (resolved.isHls() || resolved.isDash()) {
            try {
                LocalMediaProxy.Handle proxy = LocalMediaProxy.open(getContext(), resolved);
                proxyId = proxy.sessionId;
                playbackUrl = proxy.playbackUrl;
                activeProxySession = proxyId;
            } catch (IOException e) {
                queuedSubtitles.clear();
                Log.w(TAG, "opening local media proxy failed", e);
                emit("error", Http.put(Http.put(new JSONObject(), "message", e.getMessage()),
                        "code", "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED"));
                return;
            }
        } else {
            playbackUrl = StreamBridge.playbackUrl(streamId, resolved);
        }

        List<Media.Subtitle> initialSubs = mergeQueuedSubtitles(resolved.subtitles);
        String directHeaders = isDirect ? resolved.headersJson() : "";
        nativeMpvLoad(mpvHandle, playbackUrl, streamId, proxyId, Media.subtitlesJson(initialSubs), directHeaders,
                resolved.isLive());
        if (emitLoadStart) emit("loadStart", new JSONObject());
    }

    private void flushQueuedSubtitles() {
        if (queuedSubtitles.isEmpty() || mpvHandle == 0) return;
        List<Media.Subtitle> batch = new ArrayList<>(queuedSubtitles);
        queuedSubtitles.clear();
        nativeMpvAddSubtitles(mpvHandle, Media.subtitlesJson(batch));
    }

    private List<Media.Subtitle> mergeQueuedSubtitles(List<Media.Subtitle> base) {
        if (queuedSubtitles.isEmpty()) return base;
        List<Media.Subtitle> merged = new ArrayList<>(base.size() + queuedSubtitles.size());
        Set<String> seen = new HashSet<>();
        for (Media.Subtitle s : base) {
            if (seen.add(s.url)) merged.add(s);
        }
        for (Media.Subtitle s : queuedSubtitles) {
            if (seen.add(s.url)) merged.add(s);
        }
        queuedSubtitles.clear();
        return merged;
    }

    /**
     * Probes an extensionless HTTP(S) URL's {@code Content-Type}, final post-redirect URI, and first 512 bytes
     * to distinguish HLS ({@code #EXTM3U}) and DASH ({@code <MPD}) manifests from progressive streams.
     */
    private static String probeHttpTransport(Media media) {
        DataSource source = Http.http(media.headers).createDataSource();
        try {
            source.open(new DataSpec(Uri.parse(media.url)));
            Uri opened = source.getUri();
            String effectiveUrl = opened != null ? opened.toString() : media.url;
            String contentType = StreamBridge.firstHeader(source.getResponseHeaders(), "content-type");
            byte[] head = new byte[PROBE_HEAD_BYTES];
            int len = 0;
            while (len < head.length) {
                int n = source.read(head, len, head.length - len);
                if (n == C.RESULT_END_OF_INPUT || n <= 0) break;
                len += n;
            }
            return classifyTransport(effectiveUrl, contentType, head, len);
        } catch (Throwable t) {
            Log.d(TAG, "extensionless transport probe fell back to progressive: " + t.getMessage());
            return Media.HINT_PROGRESSIVE;
        } finally {
            try {
                source.close();
            } catch (IOException | RuntimeException ignored) {
                // Best-effort close
            }
        }
    }

    static String classifyTransport(String url, String contentType, byte[] head, int headLen) {
        if (Media.isDirectProtocol(url)) return Media.HINT_DIRECT;
        if (contentType != null) {
            String mime = contentType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
            if (mime.contains("mpegurl")) return Media.HINT_HLS;
            if (mime.contains("dash+xml")) return Media.HINT_DASH;
        }
        if (Media.isHls(url)) return Media.HINT_HLS;
        if (Media.isDash(url)) return Media.HINT_DASH;
        if (head != null && headLen > 0) {
            int offset = 0;
            if (headLen >= 3 && (head[0] & 0xFF) == 0xEF && (head[1] & 0xFF) == 0xBB && (head[2] & 0xFF) == 0xBF) {
                offset = 3;
            }
            String sample = new String(head, offset, headLen - offset, StandardCharsets.UTF_8).trim();
            if (sample.regionMatches(true, 0, "#EXTM3U", 0, 7)) return Media.HINT_HLS;
            if (sample.toUpperCase(Locale.ROOT).contains("<MPD")) return Media.HINT_DASH;
        }
        return Media.HINT_PROGRESSIVE;
    }

    private void releaseActiveMediaPlumbing() {
        if (activeStreamId > 0) {
            StreamBridge.unregister(activeStreamId);
            activeStreamId = 0;
        }
        if (!activeProxySession.isEmpty()) {
            LocalMediaProxy.close(activeProxySession);
            activeProxySession = "";
        }
    }

    private void onExpired(String key) {
        if (!released && media != null && media.key.equals(key)) emit("expired", new JSONObject());
    }

    private void updateAudioFocus() {
        audioFocus.setActive(!released && media != null && !userPaused && !casting);
    }

    // ---------------------------------------------------------------- PlaybackSession.StateSource

    @Override
    public boolean isPlaying() {
        return statePlaying;
    }

    @Override
    public boolean isBuffering() {
        return stateBuffering;
    }

    @Override
    public boolean isEnded() {
        return stateEnded;
    }

    @Override
    public long positionMs() {
        return statePositionMs;
    }

    @Override
    public long durationMs() {
        return stateDurationMs;
    }

    @Override
    public float speed() {
        return stateSpeed;
    }

    // ---------------------------------------------------------------- Rust Engine Callbacks (invoked from mpv thread)

    /** Dispatches a JSON event from the Rust mpv event loop onto the UI thread for NSH emission. */
    void onEngineEvent(String name, String json) {
        if (released) return;
        ui.post(() -> {
            if (!released && handle != 0) nativeEvent(handle, name, json);
        });
    }

    /** Dispatches a throttled playback progress tick from Rust onto the UI thread. */
    void onEngineProgress(double currentTime, double duration) {
        if (released) return;
        statePositionMs = Math.max(0L, Math.round(currentTime * 1000.0));
        stateDurationMs = Math.max(0L, Math.round(duration * 1000.0));
        ui.post(() -> {
            if (!released && handle != 0) nativeProgress(handle, currentTime, duration);
        });
    }

    /** Updates playback state mirror, screen keep-awake flag, and MediaSession/notification on the UI thread. */
    void onEngineState(boolean playing, boolean buffering, boolean ended, long posMs, long durMs, float speed) {
        statePlaying = playing;
        stateBuffering = buffering;
        stateEnded = ended;
        statePositionMs = Math.max(0L, posMs);
        stateDurationMs = Math.max(0L, durMs);
        stateSpeed = speed;
        if (released) return;
        ui.post(() -> {
            if (released) return;
            setKeepScreenOn(playing);
            session.invalidate();
        });
    }

    // ---------------------------------------------------------------- Levels & Display Helpers

    private void scheduleLevels() {
        if (released) return;
        long elapsed = SystemClock.elapsedRealtime() - lastLevelsAtMs;
        if (!levelsPending && elapsed >= LEVELS_INTERVAL_MS) {
            reportLevels();
            return;
        }
        if (!levelsPending) {
            levelsPending = true;
            ui.postDelayed(flushLevels, Math.max(0L, LEVELS_INTERVAL_MS - elapsed));
        }
    }

    private void reportLevels() {
        levelsPending = false;
        if (released) return;
        lastLevelsAtMs = SystemClock.elapsedRealtime();
        emit("levels", Http.put(Http.put(new JSONObject(), "brightness", levels.brightness()), "volume", levels.volume()));
    }

    private void emit(String name, JSONObject data) {
        if (handle != 0) nativeEvent(handle, name, data.toString());
    }

    /** Queries the display's supported HDR formats once at startup for {@code StreamInfo.displayHdr}. */
    @SuppressWarnings("deprecation")
    private static JSONArray displayHdr(Context context) {
        DisplayManager dm = context.getSystemService(DisplayManager.class);
        Display display = dm == null ? null : dm.getDisplay(Display.DEFAULT_DISPLAY);
        Display.HdrCapabilities caps = display == null ? null : display.getHdrCapabilities();
        int[] types = caps == null ? new int[0] : caps.getSupportedHdrTypes();
        JSONArray result = new JSONArray();
        for (int type : types) {
            switch (type) {
                case Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION:
                    result.put(Texts.get("codec.dolby_vision"));
                    break;
                case Display.HdrCapabilities.HDR_TYPE_HDR10:
                    result.put("HDR10");
                    break;
                case Display.HdrCapabilities.HDR_TYPE_HLG:
                    result.put("HLG");
                    break;
                case Display.HdrCapabilities.HDR_TYPE_HDR10_PLUS:
                    result.put("HDR10+");
                    break;
                default:
                    break;
            }
        }
        return result;
    }

    /**
     * Symlinks a small curated set of Android system CJK and Latin fonts into {@code <cacheDir>/mpv-fonts/}
     * (plus {@code subfont.ttf}) so {@code libass} renders CJK subtitles without scanning all system fonts or bundling font assets.
     */
    private static String prepareFontDir(Context context) {
        File dir = new File(context.getCacheDir(), "mpv-fonts");
        if (!dir.isDirectory() && !dir.mkdirs()) return "";
        String defaultFont = null;
        for (String path : CJK_FONTS) {
            if (linkFont(path, dir) && defaultFont == null) defaultFont = path;
        }
        for (String path : LATIN_FONTS) {
            if (linkFont(path, dir) && defaultFont == null) defaultFont = path;
        }
        if (defaultFont != null) {
            File subfont = new File(dir, "subfont.ttf");
            if (!subfont.exists()) {
                try {
                    Os.symlink(defaultFont, subfont.getAbsolutePath());
                } catch (ErrnoException ignored) {
                    // Best-effort symlink
                }
            }
        }
        return dir.getAbsolutePath();
    }

    private static boolean linkFont(String sourcePath, File dir) {
        File src = new File(sourcePath);
        if (!src.isFile()) return false;
        File dst = new File(dir, src.getName());
        if (!dst.exists()) {
            try {
                Os.symlink(sourcePath, dst.getAbsolutePath());
            } catch (ErrnoException ignored) {
                // Best-effort symlink
            }
        }
        return true;
    }

    // ---------------------------------------------------------------- Native Methods (Rust android.rs)

    private static native void nativeProgress(long handle, double currentTime, double duration);
    private static native void nativeEvent(long handle, String name, String json);

    private static native long nativeMpvCreate(NtvPlayerView view, String cacheDir, String fontDir, String displayHdrJson);
    private static native void nativeMpvAttachSurface(long mpvHandle, android.view.Surface surface);
    private static native void nativeMpvResizeSurface(long mpvHandle, int width, int height);
    private static native void nativeMpvDetachSurface(long mpvHandle);
    private static native void nativeMpvLoad(long mpvHandle, String playbackUrl, long streamId, String proxySession, String subtitlesJson, String headersJson, boolean live);
    private static native void nativeMpvAddSubtitles(long mpvHandle, String subtitlesJson);
    private static native void nativeMpvStop(long mpvHandle);
    private static native void nativeMpvSetPaused(long mpvHandle, boolean paused);
    private static native void nativeMpvSetTransientPaused(long mpvHandle, boolean paused);
    private static native void nativeMpvSetDucked(long mpvHandle, boolean ducked);
    private static native void nativeMpvSetRate(long mpvHandle, double rate);
    private static native void nativeMpvSetResizeMode(long mpvHandle, String mode);
    private static native void nativeMpvSetDecoderMode(long mpvHandle, String mode);
    private static native void nativeMpvSetSubtitleInsetPx(long mpvHandle, double insetPx);
    private static native void nativeMpvSetSubtitleDelay(long mpvHandle, double seconds);
    private static native void nativeMpvSetAudioDelay(long mpvHandle, double seconds);
    private static native void nativeMpvSetQuality(long mpvHandle, String quality);
    private static native void nativeMpvSetSubtitleStyle(long mpvHandle, String json);
    private static native void nativeMpvSetTrackPrefs(long mpvHandle, String json);
    private static native void nativeMpvSetAudioNightMode(long mpvHandle, boolean enabled);
    private static native void nativeMpvSetAudioPassthrough(long mpvHandle, String json);
    private static native void nativeMpvSetHostPassthroughCodecs(long mpvHandle, String json);
    private static native void nativeMpvSeek(long mpvHandle, double seconds);
    private static native void nativeMpvSelectTrack(long mpvHandle, String type, String id);
    private static native void nativeMpvCaptureCover(long mpvHandle, String key, String tmpPath);
    private static native void nativeMpvDestroy(long mpvHandle);
}
