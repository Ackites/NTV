package com.ntv.player;

import android.content.Context;
import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.common.ColorInfo;
import androidx.media3.common.DataReader;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil;
import androidx.media3.extractor.Extractor;
import androidx.media3.extractor.ExtractorInput;
import androidx.media3.extractor.ExtractorOutput;
import androidx.media3.extractor.ExtractorsFactory;
import androidx.media3.extractor.PositionHolder;
import androidx.media3.extractor.SeekMap;
import androidx.media3.extractor.SniffFailure;
import androidx.media3.extractor.TrackOutput;
import androidx.media3.extractor.text.SubtitleParser;
import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Dolby Vision profile 7 (nearly all Blu-ray UHD discs and REMUXes use it: dual layer, the base layer being HEVC Main10 HDR10 and the enhancement layer with the dynamic metadata in
 * NAL types the HEVC decoder ignores) plays as HEVC Main10 HDR10 on a device without a Dolby Vision decoder that handles it.
 *
 * <p>Media3 only falls back to a plain decoder for profiles 4 and 8 (and a few AVC and AV1 ones) while profile 7 is explicitly excluded (it is "not necessarily" compatible),
 * so such sources have only sound on most phones. This rewrites the track format as it is parsed: the MIME becomes HEVC and the codec string HEVC Main10
 * (a dvhe string makes the HEVC decoder check its capabilities against the Dolby Vision profile; writing Main10 makes a device that cannot do 10-bit report "exceeds capabilities" honestly
 * and gives the hardware decoder the right profile), and the color information is filled in with BT.2020 / PQ when absent. A device's Dolby Vision decoder
 * that declares support for this profile is left alone (the picture is handed to it). Kodi and Jellyfin play profile 7 the same way.
 *
 * <p>It wraps the extractor factory (for single files: MKV, MP4 and Blu-ray TS all go through it), changing only the video track's format and handing the samples out as they are.
 */
final class DolbyVisionFallback implements ExtractorsFactory {
    /** The profile rewritten: 7 (dvhe.07). Profile 5 has no compatibility layer and cannot be played this way while Media3 falls back by itself for 4 and 8. */
    private static final int PROFILE_DUAL_LAYER = 7;
    /** Cached MediaCodec capability query results keyed by codec+dimensions to avoid repeated MediaCodecList scans. */
    private static final ConcurrentHashMap<String, Boolean> DECODER_CACHE = new ConcurrentHashMap<>();

    private final ExtractorsFactory inner;
    private final Context context;

    DolbyVisionFallback(ExtractorsFactory inner, Context context) {
        this.inner = inner;
        this.context = context.getApplicationContext();
    }

    @Override
    public ExtractorsFactory experimentalSetTextTrackTranscodingEnabled(boolean enabled) {
        inner.experimentalSetTextTrackTranscodingEnabled(enabled);
        return this;
    }

    @Override
    public ExtractorsFactory setSubtitleParserFactory(SubtitleParser.Factory factory) {
        inner.setSubtitleParserFactory(factory);
        return this;
    }

    @Override
    public ExtractorsFactory experimentalSetCodecsToParseWithinGopSampleDependencies(int codecs) {
        inner.experimentalSetCodecsToParseWithinGopSampleDependencies(codecs);
        return this;
    }

    @Override
    public ExtractorsFactory setParseHagcMetadata(boolean parse) {
        inner.setParseHagcMetadata(parse);
        return this;
    }

    @Override
    public Extractor[] createExtractors() {
        return wrap(inner.createExtractors());
    }

    @Override
    public Extractor[] createExtractors(Uri uri, Map<String, List<String>> responseHeaders) {
        return wrap(inner.createExtractors(uri, responseHeaders));
    }

    private Extractor[] wrap(Extractor[] extractors) {
        Extractor[] out = new Extractor[extractors.length];
        for (int i = 0; i < extractors.length; i++) out[i] = new Forwarding(extractors[i]);
        return out;
    }

    /** The rewritten format when a rewrite is needed, otherwise the original. */
    Format adapt(Format format) {
        if (!MimeTypes.VIDEO_DOLBY_VISION.equals(format.sampleMimeType) || profileOf(format.codecs) != PROFILE_DUAL_LAYER) {
            return format;
        }
        if (hasDecoder(format)) return format;
        ColorInfo color = format.colorInfo != null
                ? format.colorInfo
                : new ColorInfo.Builder()
                        .setColorSpace(C.COLOR_SPACE_BT2020)
                        .setColorTransfer(C.COLOR_TRANSFER_ST2084)
                        .setColorRange(C.COLOR_RANGE_LIMITED)
                        .setLumaBitdepth(10)
                        .setChromaBitdepth(10)
                        .build();
        return format.buildUpon().setSampleMimeType(MimeTypes.VIDEO_H265).setCodecs(hevcMain10(format.height)).setColorInfo(color).build();
    }

    /** The base layer's HEVC codec string: Main10 with the level estimated from the picture height (5.1 above 1080 lines, otherwise 4.1). */
    static String hevcMain10(int height) {
        return "hvc1.2.4." + (height > 1080 ? "L153" : "L123") + ".B0";
    }

    /** The profile in a codec string: dvhe.07.06 → 7; -1 when it is not written as Dolby Vision. */
    static int profileOf(String codecs) {
        if (codecs == null || codecs.length() < 6) return -1;
        if (!(codecs.regionMatches(true, 0, "dvhe.", 0, 5) || codecs.regionMatches(true, 0, "dvh1.", 0, 5))) {
            return -1;
        }
        int end = codecs.indexOf('.', 5);
        int limit = end < 0 ? codecs.length() : end;
        if (limit <= 5) return -1;
        int value = 0;
        for (int i = 5; i < limit; i++) {
            char c = codecs.charAt(i);
            if (c < '0' || c > '9') return -1;
            value = value * 10 + (c - '0');
            if (value > 1000) return -1;
        }
        return value;
    }

    /** Whether the device has a Dolby Vision decoder declaring support for this format (profile, level). A failed query counts as none. */
    private boolean hasDecoder(Format format) {
        String key = (format.codecs == null ? "" : format.codecs) + "|" + format.width + "x" + format.height + "@" + format.frameRate;
        Boolean cached = DECODER_CACHE.get(key);
        if (cached != null) return cached;
        try {
            boolean supported = false;
            for (MediaCodecInfo info : MediaCodecUtil.getDecoderInfos(MimeTypes.VIDEO_DOLBY_VISION, false, false)) {
                if (info.isFormatSupported(context, format)) {
                    supported = true;
                    break;
                }
            }
            DECODER_CACHE.put(key, supported);
            return supported;
        } catch (MediaCodecUtil.DecoderQueryException ignored) {
            // Transient query failure: treated as none without poisoning the cache
            return false;
        }
    }

    /** The extractor: the one swapping the output for the rewritten format, with everything else passed through. */
    private final class Forwarding implements Extractor {
        private final Extractor inner;

        Forwarding(Extractor inner) {
            this.inner = inner;
        }

        @Override
        public boolean sniff(ExtractorInput input) throws IOException {
            return inner.sniff(input);
        }

        @Override
        public List<SniffFailure> getSniffFailureDetails() {
            return inner.getSniffFailureDetails();
        }

        @Override
        public void init(ExtractorOutput output) {
            inner.init(new Output(output));
        }

        @Override
        public int read(ExtractorInput input, PositionHolder seekPosition) throws IOException {
            return inner.read(input, seekPosition);
        }

        @Override
        public void seek(long position, long timeUs) {
            inner.seek(position, timeUs);
        }

        @Override
        public void release() {
            inner.release();
        }

        @Override
        public Extractor getUnderlyingImplementation() {
            return inner.getUnderlyingImplementation();
        }
    }

    private final class Output implements ExtractorOutput {
        private final ExtractorOutput inner;

        Output(ExtractorOutput inner) {
            this.inner = inner;
        }

        @Override
        public TrackOutput track(int id, int type) {
            TrackOutput track = inner.track(id, type);
            return type == C.TRACK_TYPE_VIDEO ? new Track(track) : track;
        }

        @Override
        public void endTracks() {
            inner.endTracks();
        }

        @Override
        public void seekMap(SeekMap seekMap) {
            inner.seekMap(seekMap);
        }
    }

    private final class Track implements TrackOutput {
        private final TrackOutput inner;

        Track(TrackOutput inner) {
            this.inner = inner;
        }

        @Override
        public void format(Format format) {
            inner.format(adapt(format));
        }

        @Override
        public void durationUs(long durationUs) {
            inner.durationUs(durationUs);
        }

        @Override
        public int sampleData(DataReader input, int length, boolean allowEndOfInput, int sampleDataPart) throws IOException {
            return inner.sampleData(input, length, allowEndOfInput, sampleDataPart);
        }

        @Override
        public void sampleData(ParsableByteArray data, int length, int sampleDataPart) {
            inner.sampleData(data, length, sampleDataPart);
        }

        @Override
        public void sampleMetadata(long timeUs, int flags, int size, int offset, CryptoData cryptoData) {
            inner.sampleMetadata(timeUs, flags, size, offset, cryptoData);
        }
    }
}
