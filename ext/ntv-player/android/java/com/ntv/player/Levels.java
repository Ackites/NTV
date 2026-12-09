package com.ntv.player;

import android.app.Activity;
import android.content.Context;
import android.content.ContextWrapper;
import android.media.AudioManager;
import android.provider.Settings;
import android.view.Window;
import android.view.WindowManager;

/**
 * The brightness and volume the playback page's gestures adjust.
 *
 * <p>The brightness only changes this window ({@code screenBrightness}) without touching the system settings and follows the system again when the playback page is left;
 * the volume is the system media volume ({@code STREAM_MUSIC}). Both are expressed from 0 to 1.
 */
final class Levels {
    private final Context context;
    private final AudioManager audio;
    private final Window window;
    private final int maxVolume;

    Levels(Context context) {
        this.context = context;
        this.audio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        this.window = findWindow(context);
        this.maxVolume = audio == null ? 0 : audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
    }

    /** The current brightness: the one set for this window when there is one, otherwise the system brightness (0 to 255) converted. */
    double brightness() {
        if (window != null) {
            float value = window.getAttributes().screenBrightness;
            if (value >= 0) return value;
        }
        try {
            return Settings.System.getInt(context.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS) / 255.0;
        } catch (Settings.SettingNotFoundException e) {
            return 0.5;
        }
    }

    /** Sets this window's brightness; a negative value follows the system again. */
    void setBrightness(double value) {
        if (window == null) return;
        WindowManager.LayoutParams attrs = window.getAttributes();
        attrs.screenBrightness = value < 0
                ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                : (float) Math.max(0.01, Math.min(1, value));
        window.setAttributes(attrs);
    }

    double volume() {
        if (audio == null || maxVolume <= 0) return 0;
        return audio.getStreamVolume(AudioManager.STREAM_MUSIC) / (double) maxVolume;
    }

    void setVolume(double value) {
        if (audio == null || maxVolume <= 0) return;
        int level = (int) Math.round(Math.max(0, Math.min(1, value)) * maxVolume);
        audio.setStreamVolume(AudioManager.STREAM_MUSIC, level, 0);
    }

    /** The window of the Activity the view lives in (the Context may be wrapped a few layers deep). */
    private static Window findWindow(Context context) {
        for (Context c = context; c instanceof ContextWrapper; c = ((ContextWrapper) c).getBaseContext()) {
            if (c instanceof Activity) return ((Activity) c).getWindow();
        }
        return null;
    }
}
