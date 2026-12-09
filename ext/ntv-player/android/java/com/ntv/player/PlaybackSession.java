package com.ntv.player;

import android.content.Context;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.SystemClock;
import androidx.media3.common.C;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * A playback page's "now playing": the system media session (controlled from the notification bar, the lock screen and the headphone buttons) and the background playback foreground service.
 *
 * <ul>
 *   <li>The session takes effect once TSX gives the title and the rest ({@link #setInfo}), {@link NtvPlaybackService} puts up the media notification and keeps the process alive:
 *       playback continues in the background and with the screen off, and going on to the next episode when one ends works as usual (the engine thread does not stop);
 *   <li>For local playback the state comes from the player; while casting ({@link #setCast}) it comes from the TV, and a playing TV holds a wake lock and a Wi-Fi lock: the local player is paused,
 *       nothing else keeps the CPU and Wi-Fi working with the screen off, and polling the TV's progress, casting the next episode and relaying segments all depend on them;
 *   <li>Actions on the notification and the session never change the player directly but are all handed to TSX as {@code media} events ({@link Listener}),
 *       which the playback page carries out locally or on the TV: TSX is the only source of the playback state.
 * </ul>
 *
 * Every method is called on the main thread.
 */
final class PlaybackSession {
    /** The seconds the back and forward buttons skip. */
    static final int SKIP_SECONDS = 10;
    static final String CUSTOM_REWIND = "ntv.rewind";
    static final String CUSTOM_FORWARD = "ntv.forward";

    /** An action on the notification or the session: {"action":"play"|"pause"|"seek"|"skip"|"next", "position"?, "delta"?}. */
    interface Listener {
        void onMediaAction(JSONObject action);
    }

    private final Context context;
    private final ExoPlayer player;
    private final Listener listener;
    private final MediaSession session;
    private final PowerManager.WakeLock wakeLock;
    private final WifiManager.WifiLock wifiLock;

    private String title = "";
    private String subtitle = "";
    private boolean hasNext;
    private boolean active;
    /** The casting TV's state; null for local playback. */
    private JSONObject cast;
    /** Last metadata pushed to MediaSession so unchanged playback events skip redundant Binder IPC. */
    private String lastMetaTitle;
    private String lastMetaArtist;
    private long lastMetaDurationMs = Long.MIN_VALUE;
    /** Cached custom skip actions keyed by localized label. */
    private String cachedRewindLabel;
    private PlaybackState.CustomAction cachedRewindAction;
    private String cachedForwardLabel;
    private PlaybackState.CustomAction cachedForwardAction;

    PlaybackSession(Context context, ExoPlayer player, Listener listener) {
        this.context = context.getApplicationContext();
        this.player = player;
        this.listener = listener;
        session = new MediaSession(this.context, "ntv.player");
        session.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                emit("play");
            }

            @Override
            public void onPause() {
                emit("pause");
            }

            @Override
            public void onSeekTo(long ms) {
                emit(put(action("seek"), "position", ms / 1000.0));
            }

            @Override
            public void onSkipToNext() {
                if (hasNext) emit("next");
            }

            @Override
            public void onRewind() {
                skip(-SKIP_SECONDS);
            }

            @Override
            public void onFastForward() {
                skip(SKIP_SECONDS);
            }

            @Override
            public void onCustomAction(String name, Bundle extras) {
                if (CUSTOM_REWIND.equals(name)) skip(-SKIP_SECONDS);
                else if (CUSTOM_FORWARD.equals(name)) skip(SKIP_SECONDS);
            }

            @Override
            public void onStop() {
                emit("pause");
            }
        });
        session.setSessionActivity(DownloadNotice.openApp(this.context));
        PowerManager power = this.context.getSystemService(PowerManager.class);
        wakeLock = power == null ? null : power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ntv:cast");
        if (wakeLock != null) wakeLock.setReferenceCounted(false);
        WifiManager wifi = this.context.getSystemService(WifiManager.class);
        // The same kind of lock ExoPlayer's WAKE_MODE_NETWORK uses. From Android 14 on it only works in the foreground with the screen on (the system switched to a low latency lock),
        // and those versions keep Wi-Fi up with the screen off anyway; what matters is mainly the wake lock
        wifiLock = wifi == null ? null : wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "ntv:cast");
        if (wifiLock != null) wifiLock.setReferenceCounted(false);
    }

    // ---------------------------------------------------------------- The state TSX gives

    /** The title, the subtitle (line · episode name) and whether there is a next episode; null or an empty string means nothing is playing (the session lapses and the notification goes away). */
    void setInfo(String json) {
        JSONObject info = parse(json);
        if (info == null) {
            deactivate();
            return;
        }
        title = info.optString("title", "");
        subtitle = info.optString("subtitle", "");
        hasNext = info.optBoolean("hasNext", false);
        if (!active) {
            active = true;
            session.setActive(true);
            NtvPlaybackService.show(context, this);
        }
        invalidate();
    }

    /** The casting TV's state {"state","position","duration","deviceName"}; null or an empty string for local playback. */
    void setCast(String json) {
        cast = parse(json);
        String state = cast == null ? "" : cast.optString("state", "");
        // Released when the TV pauses or stops: a long pause should not keep drawing power, so it is taken again on resume
        boolean busy = state.equals("connecting") || state.equals("loading") || state.equals("playing");
        hold(busy);
        invalidate();
    }

    /** The player's state changed (playing or paused, buffering, a seek, the speed): the session and the notification are updated. */
    void invalidate() {
        if (!active) return;
        String artist = text();
        long duration = durationMs();
        if (!title.equals(lastMetaTitle) || !artist.equals(lastMetaArtist) || duration != lastMetaDurationMs) {
            lastMetaTitle = title;
            lastMetaArtist = artist;
            lastMetaDurationMs = duration;
            session.setMetadata(new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                    .putLong(MediaMetadata.METADATA_KEY_DURATION, duration)
                    .build());
        }
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_REWIND | PlaybackState.ACTION_FAST_FORWARD
                | PlaybackState.ACTION_STOP;
        if (hasNext) actions |= PlaybackState.ACTION_SKIP_TO_NEXT;
        int code = stateCode();
        // From Android 13 on the media control buttons come from here: the previous slot holds back and the next slot forward when there is no next episode
        PlaybackState state = new PlaybackState.Builder()
                .setActions(actions)
                .setState(code, positionMs(), speed(code), SystemClock.elapsedRealtime())
                .addCustomAction(rewindAction())
                .addCustomAction(forwardAction())
                .build();
        session.setPlaybackState(state);
        NtvPlaybackService.invalidate(this);
    }

    private PlaybackState.CustomAction rewindAction() {
        String label = Texts.get("notice.back_seconds", "seconds", SKIP_SECONDS);
        if (cachedRewindAction == null || !label.equals(cachedRewindLabel)) {
            cachedRewindLabel = label;
            cachedRewindAction = new PlaybackState.CustomAction.Builder(
                    CUSTOM_REWIND, label, android.R.drawable.ic_media_rew).build();
        }
        return cachedRewindAction;
    }

    private PlaybackState.CustomAction forwardAction() {
        String label = Texts.get("notice.forward_seconds", "seconds", SKIP_SECONDS);
        if (cachedForwardAction == null || !label.equals(cachedForwardLabel)) {
            cachedForwardLabel = label;
            cachedForwardAction = new PlaybackState.CustomAction.Builder(
                    CUSTOM_FORWARD, label, android.R.drawable.ic_media_ff).build();
        }
        return cachedForwardAction;
    }

    /** Releases: the session lapses, the notification goes away and the locks are released. It is not used afterwards. */
    void release() {
        deactivate();
        session.release();
    }

    // ---------------------------------------------------------------- For the notification (NtvPlaybackService)

    MediaSession.Token token() {
        return session.getSessionToken();
    }

    String title() {
        return title;
    }

    /** The notification's second line: "casting to device" while casting, otherwise the line · the episode name. */
    String text() {
        if (cast == null) return subtitle;
        String device = cast.optString("deviceName", "");
        return device.isEmpty() ? Texts.get("notice.casting") : Texts.get("notice.casting_to", "device", device);
    }

    boolean hasNext() {
        return hasNext;
    }

    /** Whether it is playing (about to play counts: buffering, the TV loading), in which case the notification shows the pause button. */
    boolean playing() {
        int s = stateCode();
        return s == PlaybackState.STATE_PLAYING || s == PlaybackState.STATE_BUFFERING || s == PlaybackState.STATE_CONNECTING;
    }

    /** The actions of the notification buttons (Android 12 and below) and of the headphone buttons. */
    void dispatch(String name) {
        switch (name) {
            case NtvPlaybackService.ACTION_PLAY_PAUSE:
                emit(playing() ? "pause" : "play");
                break;
            case NtvPlaybackService.ACTION_REWIND:
                skip(-SKIP_SECONDS);
                break;
            case NtvPlaybackService.ACTION_FORWARD:
                skip(SKIP_SECONDS);
                break;
            case NtvPlaybackService.ACTION_NEXT:
                if (hasNext) emit("next");
                break;
            default:
                break;
        }
    }

    /** The system stopped the service (a swiped task): local playback pauses, since nothing should keep making sound without a UI. */
    void stoppedBySystem() {
        active = false;
        if (cast == null) emit("pause");
    }

    // ---------------------------------------------------------------- Internals

    private void deactivate() {
        hold(false);
        if (!active) return;
        active = false;
        lastMetaTitle = null;
        lastMetaArtist = null;
        lastMetaDurationMs = Long.MIN_VALUE;
        session.setActive(false);
        NtvPlaybackService.hide(this);
    }

    private void hold(boolean on) {
        if (on) {
            if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
            if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
        } else {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        }
    }

    private int stateCode() {
        if (cast != null) {
            switch (cast.optString("state", "")) {
                case "connecting":
                    return PlaybackState.STATE_CONNECTING;
                case "loading":
                    return PlaybackState.STATE_BUFFERING;
                case "playing":
                    return PlaybackState.STATE_PLAYING;
                case "error":
                    return PlaybackState.STATE_ERROR;
                case "stopped":
                    return PlaybackState.STATE_STOPPED;
                default:
                    return PlaybackState.STATE_PAUSED;
            }
        }
        if (player.isPlaying()) return PlaybackState.STATE_PLAYING;
        if (player.getPlayWhenReady() && player.getPlaybackState() == Player.STATE_BUFFERING) return PlaybackState.STATE_BUFFERING;
        if (player.getPlaybackState() == Player.STATE_ENDED) return PlaybackState.STATE_STOPPED;
        return PlaybackState.STATE_PAUSED;
    }

    private long positionMs() {
        if (cast != null) return Math.round(cast.optDouble("position", 0) * 1000);
        return Math.max(0, player.getCurrentPosition());
    }

    private long durationMs() {
        if (cast != null) return Math.round(cast.optDouble("duration", 0) * 1000);
        long d = player.getDuration();
        return d == C.TIME_UNSET ? 0 : d;
    }

    /** The rate at which the progress is extrapolated: the playback speed while playing (1 for the TV), otherwise 0. */
    private float speed(int code) {
        if (code != PlaybackState.STATE_PLAYING) return 0f;
        return cast != null ? 1f : player.getPlaybackParameters().speed;
    }

    private void skip(int delta) {
        emit(put(action("skip"), "delta", delta));
    }

    private void emit(String name) {
        emit(action(name));
    }

    private void emit(JSONObject action) {
        listener.onMediaAction(action);
    }

    private static JSONObject action(String name) {
        return put(new JSONObject(), "action", name);
    }

    private static JSONObject put(JSONObject o, String key, Object value) {
        try {
            o.put(key, value);
        } catch (JSONException ignored) {
            // the keys are non-null and the numbers finite, so this cannot happen
        }
        return o;
    }

    private static JSONObject parse(String json) {
        if (json == null || json.isEmpty() || json.equals("null")) return null;
        try {
            return new JSONObject(json);
        } catch (JSONException e) {
            return null;
        }
    }
}
