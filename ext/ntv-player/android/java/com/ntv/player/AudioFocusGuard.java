package com.ntv.player;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;

/**
 * Manages Android media audio focus and {@link AudioManager#ACTION_AUDIO_BECOMING_NOISY} (headphone / Bluetooth
 * unplugging) for local {@code libmpv} playback.
 *
 * <p>All methods run on the main thread. Permanent focus loss and becoming-noisy events notify the listener to emit
 * a {@code pause} media action to TSX; transient loss pauses/ducks internally without altering TSX's {@code paused} prop.
 */
final class AudioFocusGuard {
    interface Listener {
        void onPermanentFocusLossOrNoisy();
        void onTransientPause(boolean paused);
        void onDucked(boolean ducked);
    }

    private final Context context;
    private final AudioManager audio;
    private final Listener listener;
    private final AudioFocusRequest focusRequest;
    private final BroadcastReceiver noisyReceiver;
    private boolean hasFocus;
    private boolean noisyRegistered;

    AudioFocusGuard(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.audio = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
        this.listener = listener;
        AudioManager.OnAudioFocusChangeListener focusListener = change -> {
            switch (change) {
                case AudioManager.AUDIOFOCUS_GAIN:
                    this.listener.onDucked(false);
                    this.listener.onTransientPause(false);
                    break;
                case AudioManager.AUDIOFOCUS_LOSS:
                    abandon();
                    this.listener.onPermanentFocusLossOrNoisy();
                    break;
                case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                    this.listener.onTransientPause(true);
                    break;
                case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                    this.listener.onDucked(true);
                    break;
                default:
                    break;
            }
        };
        this.noisyReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                    AudioFocusGuard.this.listener.onPermanentFocusLossOrNoisy();
                }
            }
        };
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                .build();
        this.focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener(focusListener)
                .build();
    }

    /** Acquires or abandons focus + noisy broadcast monitoring based on whether local playback wants audio output. */
    void setActive(boolean active) {
        if (active) acquire();
        else abandon();
    }

    void release() {
        abandon();
    }

    private void acquire() {
        if (audio != null && !hasFocus) {
            int result = audio.requestAudioFocus(focusRequest);
            hasFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        }
        if (!noisyRegistered) {
            IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                context.registerReceiver(noisyReceiver, filter);
            }
            noisyRegistered = true;
        }
    }

    private void abandon() {
        if (audio != null && hasFocus) {
            audio.abandonAudioFocusRequest(focusRequest);
            hasFocus = false;
        }
        if (noisyRegistered) {
            try {
                context.unregisterReceiver(noisyReceiver);
            } catch (IllegalArgumentException ignored) {
                // Receiver already unregistered
            }
            noisyRegistered = false;
        }
    }
}
