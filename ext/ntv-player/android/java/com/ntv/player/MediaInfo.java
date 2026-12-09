package com.ntv.player;

import android.content.Context;
import android.hardware.display.DisplayManager;
import android.os.SystemClock;
import android.view.Display;
import androidx.media3.common.Format;
import androidx.media3.exoplayer.DecoderReuseEvaluation;
import androidx.media3.exoplayer.analytics.AnalyticsListener;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The video information (the "info" in the playback settings): the formats of the picture and sound playing, which decoder is used, how many frames were dropped and which HDR the screen supports.
 * It confirms whether an HDR source really goes out as HDR, whether the audio track is decoded by a system decoder or by FFmpeg and which quality level auto switched to.
 *
 * <p>The format taken is "the one going into the decoder" ({@code onVideoInputFormatChanged}), which follows an adaptive bitrate switch,
 * while every adaptive level in the track list is marked "selected", so the track list does not show which one is playing. On a change {@code changed} is called (on the player's application thread, that is the UI thread).
 */
final class MediaInfo implements AnalyticsListener {
    /** Minimum interval (ms) between dropped-frame info updates so decode stalls do not trigger event storms. */
    private static final long DROPPED_NOTIFY_INTERVAL_MS = 1_000;

    private final Context context;
    private final Runnable changed;
    private Format video;
    private Format audio;
    private String videoDecoder;
    private String audioDecoder;
    private long droppedFrames;
    private long lastDroppedNotifyAtMs;
    /** Cached display HDR capability types (queried once lazily to avoid per-update DisplayManager IPC). */
    private int[] supportedHdrTypes;
    private String cachedDvLabel;
    private JSONArray cachedHdr;

    MediaInfo(Context context, Runnable changed) {
        this.context = context;
        this.changed = changed;
    }

    /** An episode changed: the formats and the dropped frames are cleared and the new formats awaited. The decoder names stay: a decoder is reused for the same format and does not report again (it is cleared on release). */
    void reset() {
        video = null;
        audio = null;
        droppedFrames = 0;
        lastDroppedNotifyAtMs = 0;
        changed.run();
    }

    @Override
    public void onVideoInputFormatChanged(EventTime eventTime, Format format, DecoderReuseEvaluation evaluation) {
        video = format;
        changed.run();
    }

    @Override
    public void onAudioInputFormatChanged(EventTime eventTime, Format format, DecoderReuseEvaluation evaluation) {
        audio = format;
        changed.run();
    }

    /**
     * A decoder was released (a track or codec change): its name is cleared and reported again once a new decoder is built. One that bypasses the decoder (PCM straight to the sound card)
     * stays empty and the "audio decoder" line is not shown. It is not cleared on a format change: decoders such as FFmpeg report "built" before "format changed".
     */
    @Override
    public void onVideoDecoderReleased(EventTime eventTime, String decoderName) {
        if (decoderName.equals(videoDecoder)) videoDecoder = null;
        changed.run();
    }

    @Override
    public void onAudioDecoderReleased(EventTime eventTime, String decoderName) {
        if (decoderName.equals(audioDecoder)) audioDecoder = null;
        changed.run();
    }

    @Override
    public void onVideoDecoderInitialized(EventTime eventTime, String decoderName, long initializedTimestampMs, long initializationDurationMs) {
        videoDecoder = decoderName;
        changed.run();
    }

    @Override
    public void onAudioDecoderInitialized(EventTime eventTime, String decoderName, long initializedTimestampMs, long initializationDurationMs) {
        audioDecoder = decoderName;
        changed.run();
    }

    @Override
    public void onDroppedVideoFrames(EventTime eventTime, int count, long elapsedMs) {
        droppedFrames += count;
        long now = SystemClock.elapsedRealtime();
        if (now - lastDroppedNotifyAtMs >= DROPPED_NOTIFY_INTERVAL_MS) {
            lastDroppedNotifyAtMs = now;
            changed.run();
        }
    }

    /**
     * {@code { video: {width, height, frameRate, codec, range, bitDepth, bitrate, decoder} | null,
     * audio: {codec, channels, sampleRate, bitrate, decoder} | null, droppedFrames, displayHdr: [..] }}.
     * An unknown number is 0 and an unknown text an empty string (TSX does not show that item).
     */
    JSONObject describe() {
        JSONObject o = new JSONObject();
        put(o, "video", video == null ? JSONObject.NULL : videoJson(video));
        put(o, "audio", audio == null ? JSONObject.NULL : audioJson(audio));
        put(o, "droppedFrames", droppedFrames);
        put(o, "displayHdr", displayHdr());
        return o;
    }

    private JSONObject videoJson(Format f) {
        JSONObject o = new JSONObject();
        put(o, "width", Math.max(0, f.width));
        put(o, "height", Math.max(0, f.height));
        put(o, "frameRate", f.frameRate > 0 ? (double) f.frameRate : 0d);
        put(o, "codec", Codecs.videoCodec(f.sampleMimeType));
        put(o, "range", Codecs.dynamicRange(f));
        put(o, "bitDepth", Codecs.bitDepth(f));
        put(o, "bitrate", Math.max(0, f.bitrate));
        put(o, "decoder", videoDecoder == null ? "" : videoDecoder);
        return o;
    }

    private JSONObject audioJson(Format f) {
        JSONObject o = new JSONObject();
        put(o, "codec", Codecs.audioCodec(f.sampleMimeType));
        put(o, "channels", Codecs.channels(f.channelCount));
        put(o, "sampleRate", Math.max(0, f.sampleRate));
        put(o, "bitrate", Math.max(0, f.bitrate));
        put(o, "decoder", audioDecoder == null ? "" : audioDecoder);
        return o;
    }

    /** The HDR the screen supports: Dolby Vision, HDR10, HLG, HDR10+; empty when none. */
    @SuppressWarnings("deprecation") // getHdrCapabilities: from API 34 the display mode is recommended instead, but the old call still gives the same result on every version
    private JSONArray displayHdr() {
        if (supportedHdrTypes == null) {
            DisplayManager dm = context.getSystemService(DisplayManager.class);
            Display display = dm == null ? null : dm.getDisplay(Display.DEFAULT_DISPLAY);
            Display.HdrCapabilities caps = display == null ? null : display.getHdrCapabilities();
            supportedHdrTypes = caps == null ? new int[0] : caps.getSupportedHdrTypes();
        }
        String dvLabel = Texts.get("codec.dolby_vision");
        if (cachedHdr != null && dvLabel.equals(cachedDvLabel)) return cachedHdr;
        JSONArray result = new JSONArray();
        for (int type : supportedHdrTypes) {
            switch (type) {
                case Display.HdrCapabilities.HDR_TYPE_DOLBY_VISION: result.put(dvLabel); break;
                case Display.HdrCapabilities.HDR_TYPE_HDR10: result.put("HDR10"); break;
                case Display.HdrCapabilities.HDR_TYPE_HLG: result.put("HLG"); break;
                case Display.HdrCapabilities.HDR_TYPE_HDR10_PLUS: result.put("HDR10+"); break;
                default: break;
            }
        }
        cachedDvLabel = dvLabel;
        cachedHdr = result;
        return result;
    }

    private static void put(JSONObject object, String key, Object value) {
        try {
            object.put(key, value);
        } catch (JSONException ignored) {
            // the keys are non-null and the numbers finite, so this cannot happen
        }
    }
}
