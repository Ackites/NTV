package com.ntv.player;

import android.content.Context;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.SystemClock;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * A playback page's "now playing": the system media session (controlled from the notification bar, the lock screen
 * and headphone buttons), CPU/Wi-Fi wake locks for background playback &amp; casting, and {@link NtvPlaybackService}.
 *
 * <p>Decoupled from any concrete player implementation via {@link StateSource}: actions on the notification and
 * session never mutate the player directly but emit {@code media} events to TSX, which remains the single source of truth.
 *
 * <p>Every method is called on the main thread.
 */
final class PlaybackSession {
    /** The seconds the back and forward buttons skip. */
    static final int SKIP_SECONDS = 10;
    static final String CUSTOM_REWIND = "ntv.rewind";
    static final String CUSTOM_FORWARD = "ntv.forward";

    /** Read-only view of the local player's playback state (used when not casting). */
    interface StateSource {
        boolean isPlaying();
        boolean isBuffering();
        boolean isEnded();
        long positionMs();
        long durationMs();
        float speed();
    }

    /** An action on the notification or the session: {"action":"play"|"pause"|"seek"|"skip"|"next", "position"?, "delta"?}. */
    interface Listener {
        void onMediaAction(JSONObject action);
    }

    private final Context context;
    private final StateSource stateSource;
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

    PlaybackSession(Context context, StateSource stateSource, Listener listener) {
        this.context = context.getApplicationContext();
        this.stateSource = stateSource;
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
                emit(Http.put(action("seek"), "position", ms / 1000.0));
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
        wakeLock = power == null ? null : power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ntv:playback");
        if (wakeLock != null) wakeLock.setReferenceCounted(false);
        WifiManager wifi = this.context.getSystemService(WifiManager.class);
        wifiLock = wifi == null ? null : wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "ntv:playback");
        if (wifiLock != null) wifiLock.setReferenceCounted(false);
    }

    // ---------------------------------------------------------------- The state TSX gives

    /** The title, the subtitle (line · episode name) and whether there is a next episode; null or an empty string clears the session. */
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
        updateWakeLocks();
        invalidate();
    }

    /** Refreshes MediaSession metadata/state, wake locks, and the foreground notification. */
    void invalidate() {
        updateWakeLocks();
        if (!active) return;
        session.setMetadata(new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, text())
                .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs())
                .build());
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_REWIND | PlaybackState.ACTION_FAST_FORWARD
                | PlaybackState.ACTION_STOP;
        if (hasNext) actions |= PlaybackState.ACTION_SKIP_TO_NEXT;
        int code = stateCode();
        PlaybackState state = new PlaybackState.Builder()
                .setActions(actions)
                .setState(code, positionMs(), speed(code), SystemClock.elapsedRealtime())
                .addCustomAction(CUSTOM_REWIND, Texts.get("notice.back_seconds", "seconds", SKIP_SECONDS), android.R.drawable.ic_media_rew)
                .addCustomAction(CUSTOM_FORWARD, Texts.get("notice.forward_seconds", "seconds", SKIP_SECONDS), android.R.drawable.ic_media_ff)
                .build();
        session.setPlaybackState(state);
        NtvPlaybackService.invalidate(this);
    }

    /** Releases the session, stops the foreground service, and drops wake locks. */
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

    /** The notification's second line: "casting to device" while casting, otherwise the line · episode name. */
    String text() {
        if (cast == null) return subtitle;
        String device = cast.optString("deviceName", "");
        return device.isEmpty() ? Texts.get("notice.casting") : Texts.get("notice.casting_to", "device", device);
    }

    boolean hasNext() {
        return hasNext;
    }

    boolean playing() {
        int s = stateCode();
        return s == PlaybackState.STATE_PLAYING || s == PlaybackState.STATE_BUFFERING || s == PlaybackState.STATE_CONNECTING;
    }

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

    /** The system stopped the service (swiped task): local playback pauses. */
    void stoppedBySystem() {
        active = false;
        if (cast == null) emit("pause");
    }

    // ---------------------------------------------------------------- Internals

    private void deactivate() {
        hold(false);
        if (!active) return;
        active = false;
        session.setActive(false);
        NtvPlaybackService.hide(this);
    }

    /** Holds CPU &amp; Wi-Fi locks whenever either casting or local playback is actively playing/buffering. */
    private void updateWakeLocks() {
        boolean busy;
        if (cast != null) {
            String state = cast.optString("state", "");
            busy = state.equals("connecting") || state.equals("loading") || state.equals("playing");
        } else {
            busy = stateSource.isPlaying() || stateSource.isBuffering();
        }
        hold(busy);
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
        if (stateSource.isPlaying()) return PlaybackState.STATE_PLAYING;
        if (stateSource.isBuffering()) return PlaybackState.STATE_BUFFERING;
        if (stateSource.isEnded()) return PlaybackState.STATE_STOPPED;
        return PlaybackState.STATE_PAUSED;
    }

    private long positionMs() {
        if (cast != null) return Math.round(cast.optDouble("position", 0) * 1000);
        return Math.max(0, stateSource.positionMs());
    }

    private long durationMs() {
        if (cast != null) return Math.round(cast.optDouble("duration", 0) * 1000);
        return Math.max(0, stateSource.durationMs());
    }

    private float speed(int code) {
        if (code != PlaybackState.STATE_PLAYING) return 0f;
        if (cast != null) {
            double s = cast.optDouble("speed", 1.0);
            return (Double.isFinite(s) && s > 0) ? (float) s : 1f;
        }
        return stateSource.speed();
    }

    private void skip(int delta) {
        emit(Http.put(action("skip"), "delta", delta));
    }

    private void emit(String name) {
        emit(action(name));
    }

    private void emit(JSONObject action) {
        listener.onMediaAction(action);
    }

    private static JSONObject action(String name) {
        return Http.put(new JSONObject(), "action", name);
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
