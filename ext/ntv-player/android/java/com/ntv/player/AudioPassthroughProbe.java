package com.ntv.player;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioProfile;
import android.os.Build;
import android.os.Handler;
import android.util.Log;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Probes Android HDMI / ARC / eARC / digital audio sink passthrough capabilities and listens for output hot-plug
 * events so {@code libmpv}'s {@code audio-spdif} matches connected hardware.
 *
 * <ul>
 *   <li>API 33+: queries {@link AudioManager#getAudioDevicesForAttributes} +
 *       {@link AudioManager#getDirectProfilesForAttributes} for {@code USAGE_MEDIA / CONTENT_TYPE_MOVIE} alongside
 *       connected passthrough {@link AudioDeviceInfo} profiles/encodings.
 *   <li>API 26–32: inspects {@link AudioManager#getDevices(int)} ({@code GET_DEVICES_OUTPUTS}) encodings and the
 *       sticky {@link AudioManager#ACTION_HDMI_AUDIO_PLUG} intent, returning empty whenever Bluetooth A2DP or wired
 *       headphones preempt HDMI output.
 *   <li>Pure static mappers ({@link #isPassthroughDeviceType}, {@link #mapEncoding}, {@link #resolveCodecs},
 *       {@link #toJsonArray}) have no runtime Android dependency and are unit-tested on plain JDK.
 * </ul>
 */
final class AudioPassthroughProbe {
    private static final String TAG = "ntv.player";

    /** Canonical mpv {@code audio-spdif} codec tokens in stable display and serialization order. */
    static final String[] CANONICAL_CODECS = {"ac3", "eac3", "dts", "dts-hd", "truehd"};

    interface Listener {
        void onPassthroughCodecsChanged(String codecsJson);
    }

    private final Context context;
    private final AudioManager audio;
    private final Handler handler;
    private final Listener listener;
    private final AudioDeviceCallback deviceCallback;
    private final BroadcastReceiver hdmiPlugReceiver;
    private boolean started;
    private boolean deviceCallbackRegistered;
    private boolean hdmiReceiverRegistered;
    private boolean released;
    private String lastEmittedJson;

    AudioPassthroughProbe(Context context, Handler handler, Listener listener) {
        this.context = context.getApplicationContext();
        this.audio = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
        this.handler = handler;
        this.listener = listener;
        this.deviceCallback = new AudioDeviceCallback() {
            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
                refresh(false);
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
                refresh(false);
            }
        };
        this.hdmiPlugReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent intent) {
                if (intent != null && AudioManager.ACTION_HDMI_AUDIO_PLUG.equals(intent.getAction())) {
                    refresh(false);
                }
            }
        };
    }

    /** Pushes initial host passthrough capabilities and begins monitoring audio output hot-plug changes. */
    void start() {
        if (released || started) return;
        started = true;
        refresh(true);
        if (audio != null) {
            try {
                audio.registerAudioDeviceCallback(deviceCallback, handler);
                deviceCallbackRegistered = true;
            } catch (RuntimeException e) {
                Log.w(TAG, "registerAudioDeviceCallback failed", e);
            }
        }
        if (Build.VERSION.SDK_INT < 33) {
            try {
                context.registerReceiver(hdmiPlugReceiver, new IntentFilter(AudioManager.ACTION_HDMI_AUDIO_PLUG));
                hdmiReceiverRegistered = true;
            } catch (RuntimeException e) {
                Log.w(TAG, "registerReceiver(ACTION_HDMI_AUDIO_PLUG) failed", e);
            }
        }
    }

    /** Unregisters audio device / HDMI plug observers; safe to call multiple times. */
    void release() {
        if (released) return;
        released = true;
        if (deviceCallbackRegistered && audio != null) {
            try {
                audio.unregisterAudioDeviceCallback(deviceCallback);
            } catch (RuntimeException ignored) {
                // Best-effort cleanup
            }
            deviceCallbackRegistered = false;
        }
        if (hdmiReceiverRegistered) {
            try {
                context.unregisterReceiver(hdmiPlugReceiver);
            } catch (IllegalArgumentException ignored) {
                // Receiver already unregistered
            }
            hdmiReceiverRegistered = false;
        }
    }

    private void refresh(boolean forceEmit) {
        if (released) return;
        String json = toJsonArray(probeCodecs(context, audio));
        if (forceEmit || !json.equals(lastEmittedJson)) {
            lastEmittedJson = json;
            listener.onPassthroughCodecsChanged(json);
        }
    }

    // ---------------------------------------------------------------- Android Runtime Probing

    private static List<String> probeCodecs(Context context, AudioManager audio) {
        if (audio == null) return Collections.emptyList();
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                return probeApi33Plus(audio);
            }
            return probeLegacy(context, audio);
        } catch (RuntimeException e) {
            Log.w(TAG, "probing HDMI audio passthrough capabilities failed", e);
            return Collections.emptyList();
        }
    }

    private static List<String> probeApi33Plus(AudioManager audio) {
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                .build();

        List<AudioDeviceInfo> passthroughDevices = new ArrayList<>();
        List<AudioDeviceInfo> routed = audio.getAudioDevicesForAttributes(attrs);
        if (routed != null && !routed.isEmpty()) {
            for (AudioDeviceInfo device : routed) {
                if (device != null && isPassthroughDeviceType(device.getType())) {
                    passthroughDevices.add(device);
                }
            }
            // Active media route is built-in speaker, Bluetooth, or headset: never attempt HDMI passthrough.
            if (passthroughDevices.isEmpty()) {
                return Collections.emptyList();
            }
        } else {
            AudioDeviceInfo[] outputs = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            if (outputs != null) {
                for (AudioDeviceInfo device : outputs) {
                    if (device != null && isPassthroughDeviceType(device.getType())) {
                        passthroughDevices.add(device);
                    }
                }
            }
            if (passthroughDevices.isEmpty()) {
                return Collections.emptyList();
            }
        }

        List<Integer> encodings = new ArrayList<>();
        collectProfileEncodings(audio.getDirectProfilesForAttributes(attrs), encodings);
        for (AudioDeviceInfo device : passthroughDevices) {
            collectProfileEncodings(device.getAudioProfiles(), encodings);
            collectRawEncodings(device.getEncodings(), encodings);
        }
        return resolveCodecs(true, toIntArray(encodings));
    }

    @SuppressWarnings("deprecation")
    private static List<String> probeLegacy(Context context, AudioManager audio) {
        AudioDeviceInfo[] outputs = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        List<AudioDeviceInfo> passthroughDevices = new ArrayList<>();
        if (outputs != null) {
            for (AudioDeviceInfo device : outputs) {
                if (device == null) continue;
                int type = device.getType();
                if (isNonPassthroughOverrideDeviceType(type)) {
                    // Personal Bluetooth A2DP or wired/USB headset overrides HDMI output on API < 33.
                    return Collections.emptyList();
                }
                if (isPassthroughDeviceType(type)) {
                    passthroughDevices.add(device);
                }
            }
        }

        List<Integer> encodings = new ArrayList<>();
        for (AudioDeviceInfo device : passthroughDevices) {
            if (Build.VERSION.SDK_INT >= 31) {
                collectProfileEncodings(device.getAudioProfiles(), encodings);
            }
            collectRawEncodings(device.getEncodings(), encodings);
        }

        boolean hdmiPlugged = false;
        Intent sticky = context.registerReceiver(null, new IntentFilter(AudioManager.ACTION_HDMI_AUDIO_PLUG));
        if (sticky != null && sticky.getIntExtra(AudioManager.EXTRA_AUDIO_PLUG_STATE, 0) == 1) {
            hdmiPlugged = true;
            collectRawEncodings(sticky.getIntArrayExtra(AudioManager.EXTRA_ENCODINGS), encodings);
        }

        boolean hasPassthroughOutput = !passthroughDevices.isEmpty() || hdmiPlugged;
        return resolveCodecs(hasPassthroughOutput, toIntArray(encodings));
    }

    private static void collectProfileEncodings(List<AudioProfile> profiles, List<Integer> out) {
        if (profiles == null) return;
        for (AudioProfile profile : profiles) {
            if (profile == null) continue;
            out.add(profile.getFormat());
            if (profile.getEncapsulationType() == AudioProfile.AUDIO_ENCAPSULATION_TYPE_IEC61937) {
                out.add(AudioFormat.ENCODING_IEC61937);
            }
        }
    }

    private static void collectRawEncodings(int[] encodings, List<Integer> out) {
        if (encodings == null) return;
        for (int encoding : encodings) {
            out.add(encoding);
        }
    }

    private static int[] toIntArray(List<Integer> list) {
        int[] result = new int[list.size()];
        for (int i = 0; i < list.size(); i++) {
            result[i] = list.get(i);
        }
        return result;
    }

    // ---------------------------------------------------------------- Pure Static Mappers (Plain-JDK Testable)

    /** Returns true for HDMI, HDMI ARC, HDMI eARC, and S/PDIF optical/coaxial digital outputs. */
    static boolean isPassthroughDeviceType(int deviceType) {
        return deviceType == AudioDeviceInfo.TYPE_HDMI
                || deviceType == AudioDeviceInfo.TYPE_HDMI_ARC
                || deviceType == AudioDeviceInfo.TYPE_HDMI_EARC
                || deviceType == AudioDeviceInfo.TYPE_LINE_DIGITAL;
    }

    /** Returns true for personal non-passthrough routes that preempt HDMI audio output on API 26–32. */
    static boolean isNonPassthroughOverrideDeviceType(int deviceType) {
        return deviceType == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                || deviceType == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                || deviceType == AudioDeviceInfo.TYPE_WIRED_HEADSET
                || deviceType == AudioDeviceInfo.TYPE_USB_HEADSET;
    }

    /** Maps a single Android {@link AudioFormat} {@code ENCODING_*} constant to an mpv {@code audio-spdif} token. */
    static String mapEncoding(int encoding) {
        switch (encoding) {
            case AudioFormat.ENCODING_AC3:
                return "ac3";
            case AudioFormat.ENCODING_E_AC3:
            case AudioFormat.ENCODING_E_AC3_JOC:
                return "eac3";
            case AudioFormat.ENCODING_DTS:
                return "dts";
            case AudioFormat.ENCODING_DTS_HD:
            case AudioFormat.ENCODING_DTS_HD_MA:
            case AudioFormat.ENCODING_DTS_UHD_P1:
                return "dts-hd";
            case AudioFormat.ENCODING_DOLBY_TRUEHD:
                return "truehd";
            default:
                return null;
        }
    }

    /**
     * Resolves deduplicated mpv {@code audio-spdif} codec tokens in canonical order
     * ({@code ["ac3", "eac3", "dts", "dts-hd", "truehd"]}).
     *
     * <p>When {@code hasPassthroughOutput} is {@code false}, always returns an empty list. When
     * {@code hasPassthroughOutput} is {@code true} and only generic {@link AudioFormat#ENCODING_IEC61937} is
     * reported without per-codec entries, safely falls back to {@code ["ac3", "dts"]}.
     */
    static List<String> resolveCodecs(boolean hasPassthroughOutput, int[] encodings) {
        if (!hasPassthroughOutput || encodings == null || encodings.length == 0) {
            return Collections.emptyList();
        }
        Set<String> found = new HashSet<>();
        boolean sawIec61937 = false;
        for (int encoding : encodings) {
            if (encoding == AudioFormat.ENCODING_IEC61937) {
                sawIec61937 = true;
                continue;
            }
            String token = mapEncoding(encoding);
            if (token != null) {
                found.add(token);
            }
        }
        if (found.isEmpty()) {
            return sawIec61937 ? Arrays.asList("ac3", "dts") : Collections.emptyList();
        }
        List<String> ordered = new ArrayList<>(found.size());
        for (String codec : CANONICAL_CODECS) {
            if (found.contains(codec)) {
                ordered.add(codec);
            }
        }
        return ordered;
    }

    /** Encodes a list of canonical passthrough codec tokens as a compact JSON array string. */
    static String toJsonArray(List<String> codecs) {
        if (codecs == null || codecs.isEmpty()) return "[]";
        StringBuilder sb = new StringBuilder(codecs.size() * 8 + 2);
        sb.append('[');
        for (int i = 0; i < codecs.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append('"').append(codecs.get(i)).append('"');
        }
        sb.append(']');
        return sb.toString();
    }
}
