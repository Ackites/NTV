package com.ntv.player;

import android.content.Context;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.TextureView;
import android.widget.FrameLayout;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.hls.HlsMediaSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The NTV player view: it wraps Media3 ExoPlayer and is driven by the Rust component {@code ntv.player} over JNI.
 *
 * <p>Threading contract: every public method, player callback and event send runs on the UI thread. Events go back to Rust through {@link #nativeEvent};
 * {@link #release()} zeroes {@code handle} before releasing the player, so no event is sent afterwards.
 */
public final class NtvPlayerView extends FrameLayout implements Player.Listener {
    /** The interval (ms) at which progress is reported during playback. */
    private static final long PROGRESS_INTERVAL_MS = 500;
    /** The connection and read timeouts (ms). */
    private static final int HTTP_TIMEOUT_MS = 15_000;

    private final ExoPlayer player;
    private final TextureView texture;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Runnable progressTick = this::reportProgress;
    private final Runnable applySource = this::applySource;

    /** The Rust event outlet (a ComponentContext pointer); 0 once it is released. */
    private long handle;
    private String src = "";
    private Map<String, String> headers = new HashMap<>();
    private boolean sourcePending;
    private boolean loadReported;
    private boolean released;
    private int videoWidth;
    private int videoHeight;

    public NtvPlayerView(Context context, long handle) {
        super(context);
        this.handle = handle;
        setBackgroundColor(Color.BLACK);
        texture = new TextureView(context);
        addView(texture, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER));
        player = new ExoPlayer.Builder(context).build();
        player.setVideoTextureView(texture);
        player.addListener(this);
        // The same as NSH's <Video>: paused defaults to false (ExoPlayer itself does not autoplay)
        player.setPlayWhenReady(true);
    }

    // ---------------------------------------------------------------- Props (called from Rust)

    public void setSource(String value) {
        String next = value == null ? "" : value.trim();
        if (!next.equals(src)) {
            src = next;
            scheduleSource();
        }
    }

    public void setHeaders(String json) {
        Map<String, String> next = parseHeaders(json);
        if (!next.equals(headers)) {
            headers = next;
            scheduleSource();
        }
    }

    public void setPaused(boolean paused) {
        player.setPlayWhenReady(!paused);
    }

    // ---------------------------------------------------------------- Commands (called from Rust)

    public void seekTo(double seconds) {
        player.seekTo(Math.max(0L, (long) (seconds * 1000)));
    }

    /** Releases the player; this object is not used afterwards. Calling it again is harmless. */
    public void release() {
        if (released) return;
        released = true;
        handle = 0;
        ui.removeCallbacks(progressTick);
        ui.removeCallbacks(applySource);
        player.removeListener(this);
        player.release();
    }

    // ---------------------------------------------------------------- The media source

    private void scheduleSource() {
        if (!sourcePending && !released) {
            sourcePending = true;
            ui.post(applySource);
        }
    }

    private void applySource() {
        sourcePending = false;
        if (released) return;
        loadReported = false;
        ui.removeCallbacks(progressTick);
        if (src.isEmpty()) {
            player.stop();
            player.clearMediaItems();
            return;
        }
        Map<String, String> props = new HashMap<>(headers);
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(HTTP_TIMEOUT_MS)
                .setReadTimeoutMs(HTTP_TIMEOUT_MS);
        String userAgent = removeIgnoreCase(props, "User-Agent");
        if (userAgent != null) http.setUserAgent(userAgent);
        http.setDefaultRequestProperties(props);

        MediaItem.Builder item = new MediaItem.Builder().setUri(src);
        boolean hls = src.toLowerCase(Locale.ROOT).contains(".m3u8");
        if (hls) item.setMimeType(MimeTypes.APPLICATION_M3U8);
        MediaSource.Factory factory = hls
                ? new HlsMediaSource.Factory(http).setPlaylistParserFactory(new AdFilter())
                : new DefaultMediaSourceFactory(http);
        player.setMediaSource(factory.createMediaSource(item.build()));
        player.prepare();
        emit("loadStart", new JSONObject());
    }

    // ---------------------------------------------------------------- Player callbacks

    @Override
    public void onPlaybackStateChanged(int state) {
        if (state == Player.STATE_BUFFERING) {
            emit("buffer", put(new JSONObject(), "isBuffering", true));
        } else if (state == Player.STATE_READY) {
            emit("buffer", put(new JSONObject(), "isBuffering", false));
            if (!loadReported) {
                loadReported = true;
                JSONObject size = put(put(new JSONObject(), "width", videoWidth), "height", videoHeight);
                emit("load", put(put(new JSONObject(), "duration", durationSeconds()), "size", size));
            }
        } else if (state == Player.STATE_ENDED) {
            emit("end", new JSONObject());
        }
    }

    @Override
    public void onIsPlayingChanged(boolean playing) {
        ui.removeCallbacks(progressTick);
        if (playing) ui.post(progressTick);
    }

    @Override
    public void onPlayerError(PlaybackException error) {
        // Only the facts are reported: the error code name, the original message and (when there is one) the HTTP status; the text the user sees is TSX's decision
        String message = error.getMessage() != null ? error.getMessage() : error.getErrorCodeName();
        JSONObject data = put(new JSONObject(), "message", message);
        put(data, "code", error.getErrorCodeName());
        int status = httpStatus(error);
        if (status > 0) put(data, "status", status);
        emit("error", data);
    }

    /** Walks the cause chain for an HTTP response code exception (404, 503 and the like) and returns the status code, or 0 without one. */
    private static int httpStatus(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof HttpDataSource.InvalidResponseCodeException) {
                return ((HttpDataSource.InvalidResponseCodeException) t).responseCode;
            }
        }
        return 0;
    }

    @Override
    public void onVideoSizeChanged(VideoSize size) {
        videoWidth = Math.round(size.width * size.pixelWidthHeightRatio);
        videoHeight = size.height;
        fitTexture();
    }


    @Override
    protected void onSizeChanged(int w, int h, int oldW, int oldH) {
        super.onSizeChanged(w, h, oldW, oldH);
        // Layout cannot be requested during layout, so it is deferred to the next pass
        post(this::fitTexture);
    }

    private void fitTexture() {
        int w = getWidth();
        int h = getHeight();
        if (w == 0 || h == 0 || videoWidth == 0 || videoHeight == 0) return;
        float scale = Math.min((float) w / videoWidth, (float) h / videoHeight);
        texture.setLayoutParams(new LayoutParams(
                Math.round(videoWidth * scale), Math.round(videoHeight * scale), Gravity.CENTER));
    }

    // ---------------------------------------------------------------- Utilities

    private void reportProgress() {
        if (released) return;
        double current = player.getCurrentPosition() / 1000.0;
        emit("progress", put(put(new JSONObject(), "currentTime", current), "duration", durationSeconds()));
        ui.postDelayed(progressTick, PROGRESS_INTERVAL_MS);
    }

    private double durationSeconds() {
        long ms = player.getDuration();
        return ms == C.TIME_UNSET ? 0 : ms / 1000.0;
    }

    private void emit(String name, JSONObject data) {
        if (handle != 0) nativeEvent(handle, name, data.toString());
    }

    private static JSONObject put(JSONObject object, String key, Object value) {
        try {
            object.put(key, value);
        } catch (JSONException ignored) {
            // Only thrown for a null key or an invalid number, which cannot happen here
        }
        return object;
    }

    private static Map<String, String> parseHeaders(String json) {
        Map<String, String> result = new HashMap<>();
        if (json == null || json.isEmpty()) return result;
        try {
            JSONObject object = new JSONObject(json);
            for (Iterator<String> keys = object.keys(); keys.hasNext(); ) {
                String key = keys.next();
                String value = object.optString(key, "");
                if (!key.isEmpty() && !value.isEmpty()) result.put(key, value);
            }
        } catch (JSONException ignored) {
        }
        return result;
    }

    private static String removeIgnoreCase(Map<String, String> map, String key) {
        for (Iterator<Map.Entry<String, String>> it = map.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, String> entry = it.next();
            if (entry.getKey().equalsIgnoreCase(key)) {
                it.remove();
                return entry.getValue();
            }
        }
        return null;
    }

    /** Implemented in Rust (ntv-player's android.rs): hands an event to the NSH app the component lives in. */
    private static native void nativeEvent(long handle, String name, String json);
}
