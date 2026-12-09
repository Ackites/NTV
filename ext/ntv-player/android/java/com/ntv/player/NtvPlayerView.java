package com.ntv.player;

import android.content.Context;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.SurfaceView;
import android.widget.FrameLayout;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.Tracks;
import androidx.media3.common.VideoSize;
import androidx.media3.common.text.CueGroup;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import com.ntv.player.disc.DiscException;
import com.ntv.player.transfer.TransferHub;
import io.github.peerless2012.ass.media.AssHandler;
import io.github.peerless2012.ass.media.AssHandlerConfig;
import io.github.peerless2012.ass.media.kt.AssPlayerKt;
import io.github.peerless2012.ass.media.type.AssRenderType;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The NTV player view: it wraps Media3 ExoPlayer and is driven by the Rust component {@code ntv.player} over JNI.
 *
 * <p>Background playback: {@link PlaybackSession} hooks up the system media session and the foreground service so playback continues in the background and with the screen off; the player handles audio focus
 * (pausing when another app makes a sound) and pauses when headphones are unplugged, and it holds a network wake lock. Those cases of the system stopping it, like the actions on the notification,
 * are handed to TSX as {@code media} events, and the playback state is decided only by TSX's {@code paused}.
 *
 * <p>Renewal: when the link of a range transfer expires ({@link TransferHub} tells), an {@code expired} event is sent if it is this episode; TSX resolves a new URL
 * and hands back {@code media} with the same key, so only the new URL goes to the transfer engine ({@link Media#renews}) without reloading and playback is not interrupted.
 *
 * <p>The picture goes to a {@link SurfaceView} (Media3's recommendation): only through a SurfaceView can HDR10, HLG and Dolby Vision be shown as HDR,
 * and it uses less power and allows switching the display refresh rate to the source's frame rate (Media3 only switches on seamless changes by default). The cost is that the picture is not in the app's drawing tree:
 * glass controls over the video cannot sample what is behind them and only show their translucent base, and a SurfaceView is not clipped by its parent layout either, so "fill" does not enlarge the view and clip it
 * but has the decoder crop and scale within the view ({@link #fitVideo}).
 *
 * <p>The picture container ({@code frame}) stacks the picture and the subtitles ({@link Subtitles}) and is laid out to the picture's aspect ratio, so subtitles and picture share one rectangle.
 * ASS and SSA subtitles are drawn by libass (ass-media's {@link AssHandler} with {@code OVERLAY_OPEN_GL}: an OpenGL canvas stacked inside the subtitle layer, so
 * effects, animation, fonts and positioning all follow the script, HDR pictures work and the UI thread is free); other subtitles are still drawn by the SubtitleView.
 *
 * <p>Threading contract: every public method, player callback and event send runs on the UI thread. Events go back to Rust through {@link #nativeEvent};
 * {@link #release()} zeroes {@code handle} before releasing the player, so no event is sent afterwards.
 */
public final class NtvPlayerView extends FrameLayout implements Player.Listener {
    /** The interval (ms) at which progress is reported during playback. */
    private static final long PROGRESS_INTERVAL_MS = 500;
    /** Minimum interval (ms) between coalesced brightness/volume events during gesture drags. */
    private static final long LEVELS_INTERVAL_MS = 100;

    private final ExoPlayer player;
    /** The picture container: laid out to the picture's aspect ratio and holding the picture and the subtitles. */
    private final FrameLayout frame;
    private final SurfaceView surface;
    private final Subtitles subtitles;
    /** libass: parsing and rendering ASS / SSA subtitles. */
    private final AssHandler ass;
    /** The subtitle and audio delay (an offset of the render position). */
    private final Delays delays;
    private final MediaSources sources;
    /** The video information: changes of format and decoder are merged and reported once with the next frame (an info event). */
    private final MediaInfo info;
    private final Runnable reportInfo = this::reportInfo;
    private boolean infoPending;
    /** The quality preference (auto / highest / a height), see {@link Quality}. */
    private String quality = "auto";
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Runnable progressTick = this::reportProgress;
    private final Runnable applySource = this::applySource;
    private final Runnable flushLevels = this::reportLevels;
    private final Runnable fitVideoTask = this::fitVideo;
    private long lastLevelsAtMs;
    private boolean levelsPending;
    private final Levels levels;
    private final PlaybackSession session;
    /** The expired-link notice (arriving on the transfer engine's thread): passed to TSX when it is this episode. */
    private final TransferHub.RenewListener renewListener = key -> ui.post(() -> onExpired(key));

    /** The Rust event outlet (a ComponentContext pointer); 0 once it is released. */
    private long handle;
    /** The episode playing now; null for none (stopped). */
    private Media media;
    /** The media not yet in effect (the prop arrived and it takes effect with the next frame). */
    private Media pendingMedia;
    private boolean sourcePending;
    private boolean loadReported;
    private boolean released;
    private int videoWidth;
    private int videoHeight;
    /** The picture aspect: fit (show it whole), fill (cover and crop), 16:9 and 4:3 (shown whole in that ratio). */
    private String resizeMode = "fit";
    private float rate = 1f;

    public NtvPlayerView(Context context, long handle) {
        super(context);
        this.handle = handle;
        setBackgroundColor(Color.BLACK);
        frame = new FrameLayout(context);
        surface = new SurfaceView(context);
        frame.addView(surface, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
        subtitles = new Subtitles(context);
        frame.addView(subtitles.view(), new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
        addView(frame, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER));
        // When the preferred decoder fails to initialize (the device's hardware decoder slots are taken, or some profile is not really supported) the next decoder that can handle it is used.
        // The extension renderers (the FFmpeg audio decoding of android/ffmpeg: AC-3, E-AC-3, DTS, TrueHD and so on) come after the system decoders:
        // whatever the system can decode stays with the system (less power, possibly hardware accelerated) and the rest goes to FFmpeg, so there is no more picture without sound.
        DefaultRenderersFactory renderers = new DefaultRenderersFactory(context)
                .setEnableDecoderFallback(true)
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON);
        // The glyph and bitmap caches use ass-media's defaults; the render resolution is capped at 1080p (so complex effects do not drop frames on a tablet's 2K or 4K screen, with the GPU doing the upscaling)
        ass = new AssHandler(AssRenderType.OVERLAY_OPEN_GL,
                new AssHandlerConfig(/* glyphSize= */ 10000, /* cacheSize= */ 128, /* maxRenderPixels= */ 1920 * 1080));
        delays = new Delays(AssPlayerKt.withAssSupport(renderers, ass));
        // Tune startup and rebuffer thresholds for faster TTFF (750 ms vs Media3's 2500 ms default),
        // keep a 5 s back buffer for instant small rewinds, and cap total bytes to the heap budget
        // (Media3's default 130 MB video buffer plus range transfers would burst a 256 MiB heap).
        DefaultLoadControl load = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(
                        /* minBufferMs= */ 15_000,
                        /* maxBufferMs= */ 50_000,
                        /* bufferForPlaybackMs= */ 750,
                        /* bufferForPlaybackAfterRebufferMs= */ 1_500)
                .setBackBuffer(/* backBufferDurationMs= */ 5_000, /* retainBackBufferFromKeyframe= */ false)
                .setTargetBufferBytes(Http.playerBufferBytes())
                .build();
        player = new ExoPlayer.Builder(context, delays)
                .setLoadControl(load)
                .setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA)
                        .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                        .build(), /* handleAudioFocus= */ true)
                .setHandleAudioBecomingNoisy(true)
                // Keeps the CPU and Wi-Fi awake for background playback with the screen off (held only while playing)
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .build();
        player.setVideoSurfaceView(surface);
        player.addListener(this);
        AssPlayerKt.withAssSupport(subtitles.view(), ass);
        ass.init(player);
        sources = new MediaSources(context, ass);
        info = new MediaInfo(context, this::scheduleInfo);
        player.addAnalyticsListener(info);
        session = new PlaybackSession(context, player, action -> emit("media", action));
        // The same as NSH's <Video>: paused defaults to false (ExoPlayer itself does not autoplay)
        player.setPlayWhenReady(true);
        levels = new Levels(context);
        // The gestures start from the current brightness and volume, so they are reported once right after creation
        ui.post(this::reportLevels);
        Http.hub().addRenewListener(renewListener);
    }

    // ---------------------------------------------------------------- Props (called from Rust)

    /** This episode (the JSON of {@link Media}); an empty string means stop and clear. */
    public void setMedia(String json) {
        pendingMedia = Media.parse(json);
        scheduleSource();
    }

    public void setPaused(boolean paused) {
        player.setPlayWhenReady(!paused);
    }

    /** The playback speed (0.25 to 4), kept across episodes. */
    public void setRate(double value) {
        rate = (float) Math.max(0.25, Math.min(4, value));
        player.setPlaybackParameters(new PlaybackParameters(rate));
    }

    /** The now-playing information {"title","subtitle","hasNext"} (JSON); an empty string means none: the notification goes away and there is no background playback. */
    public void setSession(String json) {
        session.setInfo(json);
    }

    /** The state of the casting TV {"state","position","duration","deviceName"} (JSON); an empty string means local playback. */
    public void setCast(String json) {
        session.setCast(json);
    }

    /** The height (dp) subtitles must keep clear of the component's bottom edge, making room for the progress bar while the controls show; 0 means no avoidance. */
    public void setSubtitleInset(double dp) {
        subtitles.setInset(dp);
    }

    /** The subtitle delay (seconds, positive meaning subtitles appear later, -10 to 10), kept across episodes. A larger delay seeks once so the subtitle renderer fetches the subtitles already passed. */
    public void setSubtitleDelay(double seconds) {
        if (delays.setSubtitle(clampDelay(seconds)) && player.getPlaybackState() != Player.STATE_IDLE) {
            player.seekTo(player.getCurrentPosition());
        }
    }

    /** The audio delay (seconds, positive meaning the sound comes later, -10 to 10), kept across episodes. */
    public void setAudioDelay(double seconds) {
        delays.setAudio(clampDelay(seconds));
    }

    private static double clampDelay(double seconds) {
        return Double.isNaN(seconds) ? 0 : Math.max(-10, Math.min(10, seconds));
    }

    /** The quality preference: auto (adaptive), highest, or a height (such as "720" for the highest level not above it). Kept across episodes. */
    public void setQuality(String value) {
        String next = value == null || value.isEmpty() ? "auto" : value;
        if (next.equals(quality)) return;
        quality = next;
        Quality.apply(getContext(), player, quality);
    }

    /** The subtitle style {"scale": a font size multiplier, "box": a translucent background} (JSON); the default is used when it is wrong. */
    public void setSubtitleStyle(String json) {
        double scale = 1;
        boolean box = false;
        try {
            JSONObject o = new JSONObject(json);
            scale = o.optDouble("scale", 1);
            box = o.optBoolean("box", false);
        } catch (JSONException ignored) {
            // The default style
        }
        subtitles.setStyle(Double.isNaN(scale) ? 1 : scale, box);
    }

    public void setResizeMode(String value) {
        String next = value == null || value.isEmpty() ? "fit" : value;
        if (!next.equals(resizeMode)) {
            resizeMode = next;
            fitVideo();
        }
    }

    // ---------------------------------------------------------------- Commands (called from Rust)

    public void seekTo(double seconds) {
        player.seekTo(Math.max(0L, (long) (seconds * 1000)));
    }

    /** Switches the audio track or the subtitles: {"type":"audio"|"text","id":"group:track"}, an empty subtitle id turning them off. */
    public void selectTrack(String json) {
        try {
            JSONObject args = new JSONObject(json);
            TrackMenu.select(player, args.optString("type", "audio"), args.optString("id", ""));
        } catch (JSONException ignored) {
            // Wrong arguments: nothing is switched
        }
    }

    /** This window's brightness, 0 to 1; a negative value follows the system again. */
    public void setBrightness(double value) {
        levels.setBrightness(value);
        scheduleLevels();
    }

    /** The media volume, 0 to 1. */
    public void setVolume(double value) {
        levels.setVolume(value);
        scheduleLevels();
    }

    /** Releases the player; this object is not used afterwards. Calling it again is harmless. */
    public void release() {
        if (released) return;
        released = true;
        handle = 0;
        ui.removeCallbacks(progressTick);
        ui.removeCallbacks(applySource);
        ui.removeCallbacks(reportInfo);
        ui.removeCallbacks(flushLevels);
        removeCallbacks(fitVideoTask);
        player.removeAnalyticsListener(info);
        player.removeListener(this);
        session.release();
        ass.release();
        Http.hub().removeRenewListener(renewListener);
        player.release();
        setKeepScreenOn(false);
        // The brightness only applies on the playback page: leaving it follows the system again
        levels.setBrightness(-1);
    }

    // ---------------------------------------------------------------- The media source

    /** Props take effect together with the next frame (ones arriving in the same batch do not open twice). */
    private void scheduleSource() {
        if (!sourcePending && !released) {
            sourcePending = true;
            ui.post(applySource);
        }
    }

    private void applySource() {
        sourcePending = false;
        if (released) return;
        Media next = pendingMedia;
        if (next == null ? media == null : next.equals(media)) return;
        // The same file with only a new URL (renewal): handed to the transfer engine, the player does not reload
        if (next != null && next.renews(media)) {
            media = next;
            Http.hub().renew(next.key, next.url, next.headers);
            return;
        }
        media = next;
        loadReported = false;
        ui.removeCallbacks(progressTick);
        if (next == null) {
            player.stop();
            player.clearMediaItems();
            return;
        }
        info.reset();
        player.setMediaSource(sources.create(next));
        player.setPlaybackParameters(new PlaybackParameters(rate));
        player.prepare();
        emit("loadStart", new JSONObject());
    }

    /** The transfer engine says this file's link expired: if it is this episode, TSX is asked for a new URL (it resolves one and hands back media with the same key). */
    private void onExpired(String key) {
        if (!released && media != null && media.key.equals(key)) emit("expired", new JSONObject());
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
        session.invalidate();
    }

    /** The player stopped by itself because another app took the audio focus for good or the headphones were unplugged: TSX is told (which sets paused to true). */
    @Override
    public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
        if (!playWhenReady && (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS
                || reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY)) {
            emit("media", put(new JSONObject(), "action", "pause"));
        }
        session.invalidate();
    }

    @Override
    public void onPositionDiscontinuity(Player.PositionInfo oldPosition, Player.PositionInfo newPosition, int reason) {
        session.invalidate();
    }

    @Override
    public void onPlaybackParametersChanged(PlaybackParameters parameters) {
        session.invalidate();
    }

    @Override
    public void onIsPlayingChanged(boolean playing) {
        ui.removeCallbacks(progressTick);
        if (playing) ui.post(progressTick);
        // No screen sleep while playing; the system gets it back once paused
        setKeepScreenOn(playing);
        session.invalidate();
    }

    @Override
    public void onTracksChanged(Tracks tracks) {
        emit("tracks", put(TrackMenu.describe(tracks), "video", Quality.heights(tracks)));
        // The device cannot decode any video track (Dolby Vision profile 5 and the like): Media3 would drop the video and play the sound alone, so this reports an error and stops instead of leaving a black screen with sound
        String reason = Codecs.unplayableVideo(tracks);
        if (reason != null) {
            player.stop();
            JSONObject data = put(new JSONObject(), "message", reason);
            put(data, "code", "ERROR_CODE_DECODING_FORMAT_UNSUPPORTED");
            put(data, "reason", reason);
            emit("error", data);
        }
    }

    @Override
    public void onCues(CueGroup cues) {
        subtitles.setCues(cues.cues);
    }

    @Override
    public void onPlayerError(PlaybackException error) {
        // Only the facts are reported: the error code name, the original message and (when there is one) the HTTP status; the text the user sees is TSX's decision
        String message = error.getMessage() != null ? error.getMessage() : error.getErrorCodeName();
        JSONObject data = put(new JSONObject(), "message", message);
        put(data, "code", error.getErrorCodeName());
        int status = httpStatus(error);
        if (status > 0) put(data, "status", status);
        // A reason the user can read directly (an SMB login failure, a missing file, a DVD ISO or an encrypted disc, a decoder that cannot handle this profile and so on)
        String reason = Smb.reasonOf(error);
        if (reason == null) reason = DiscException.reasonOf(error);
        if (reason == null) reason = Codecs.unsupportedVideo(error);
        if (reason != null) put(data, "reason", reason);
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
        fitVideo();
    }

    // ---------------------------------------------------------------- Fitting the picture

    @Override
    protected void onSizeChanged(int w, int h, int oldW, int oldH) {
        super.onSizeChanged(w, h, oldW, oldH);
        // Layout cannot be requested during layout, so it is deferred to the next pass
        post(fitVideoTask);
    }

    /** Hands the picture rectangle to the subtitle layer after every layout (which does nothing when it has not changed). */
    @Override
    protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
        super.onLayout(changed, left, top, right, bottom);
        subtitles.layout(frame.getHeight(), getHeight() - frame.getBottom());
    }

    /**
     * Lays out the picture container to the picture's aspect ratio: the whole-picture modes (fit, 16:9, 4:3) shrink the view to that ratio and center it while the decoder fills it proportionally;
     * fill makes the view cover the whole component and the decoder scales proportionally and crops what exceeds the view (a SurfaceView is not clipped by its parent layout, so the view cannot be enlarged).
     * Cropping and scaling only go by the decoded pixels, not by a non-square pixel ratio (anamorphic widescreen), so such a source is slightly distorted under fill, which is very rare.
     */
    private void fitVideo() {
        boolean fill = "fill".equals(resizeMode);
        player.setVideoScalingMode(fill ? C.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING : C.VIDEO_SCALING_MODE_SCALE_TO_FIT);
        if (fill) {
            sizeFrame(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT);
            return;
        }
        int w = getWidth();
        int h = getHeight();
        if (w == 0 || h == 0 || videoWidth == 0 || videoHeight == 0) return;
        // With a ratio given, that ratio is taken as the picture size and the smaller scale is used so the whole picture fits in the view
        float vw = videoWidth;
        float vh = videoHeight;
        if ("16:9".equals(resizeMode)) {
            vw = 16;
            vh = 9;
        } else if ("4:3".equals(resizeMode)) {
            vw = 4;
            vh = 3;
        }
        float sx = w / vw;
        float sy = h / vh;
        float scale = Math.min(sx, sy);
        sizeFrame(Math.round(vw * scale), Math.round(vh * scale));
    }

    /** Layout params are not set again when the size has not changed (every set triggers a layout pass). */
    private void sizeFrame(int width, int height) {
        LayoutParams params = (LayoutParams) frame.getLayoutParams();
        if (params.width == width && params.height == height) return;
        frame.setLayoutParams(new LayoutParams(width, height, Gravity.CENTER));
    }

    // ---------------------------------------------------------------- Utilities

    private void scheduleInfo() {
        if (!infoPending && !released) {
            infoPending = true;
            ui.post(reportInfo);
        }
    }

    private void reportInfo() {
        infoPending = false;
        if (!released) emit("info", info.describe());
    }

    /** Coalesces rapid brightness/volume drag updates to at most once per {@link #LEVELS_INTERVAL_MS}, with a trailing flush. */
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
        emit("levels", put(put(new JSONObject(), "brightness", levels.brightness()), "volume", levels.volume()));
    }

    private void reportProgress() {
        if (released) return;
        if (handle != 0) nativeProgress(handle, player.getCurrentPosition() / 1000.0, durationSeconds());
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

    /** Implemented in Rust (ntv-player's android.rs): typed fast path for periodic playback progress events. */
    private static native void nativeProgress(long handle, double currentTime, double duration);

    /** Implemented in Rust (ntv-player's android.rs): hands an event to the NSH app the component lives in. */
    private static native void nativeEvent(long handle, String name, String json);
}
