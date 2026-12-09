package com.ntv.player.disc;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.extractor.ExtractorOutput;
import androidx.media3.extractor.TrackOutput;
import androidx.media3.extractor.ts.ElementaryStreamReader;
import androidx.media3.extractor.ts.TsPayloadReader;
import java.util.Arrays;

/**
 * Blu-ray LPCM (0x80): every PES starts with a 4 byte header (channel layout, sample rate, bit depth) followed by big-endian samples.
 * It becomes little-endian PCM Android can play directly (16 or 24 bit, with 20 bit stored as 24):
 * <ul>
 *   <li>The source's channel count is always even: mono, 3.0, 2.1, 5.0 and 7.0 carry one empty padding channel that is dropped;
 *   <li>the source order of 5.1 and 7.1 differs from Android's (5.1: L R C Ls Rs LFE → L R C LFE Ls Rs; for 7.1 see {@link #ORDER}) and is rearranged;
 *   <li>7.0 gains a silent LFE channel and is output as 7.1 (Android has no standard 7.0 layout).
 * </ul>
 * The layouts and rearrangements match FFmpeg's pcm-bluray decoder. Every PES becomes one sample carrying the PES's time.
 */
final class BdLpcmReader implements ElementaryStreamReader {
    /** A channel layout (the header's 4 bits) → the number of useful channels; 0 is reserved. */
    private static final int[] CHANNELS = {0, 1, 0, 2, 3, 3, 4, 4, 5, 6, 7, 8, 0, 0, 0, 0};
    /** Output channel i takes source channel ORDER[i] (-1 meaning silence); null means as it is (dropping the trailing padding channel). */
    private static final int[][] ORDER = new int[16][];

    static {
        ORDER[9] = new int[] {0, 1, 2, 5, 3, 4};             // 5.1
        ORDER[10] = new int[] {0, 1, 2, -1, 4, 5, 3, 6};     // 7.0 → 7.1（FL FR FC LFE BL BR SL SR）
        ORDER[11] = new int[] {0, 1, 2, 7, 4, 5, 3, 6};      // 7.1: the source's L R C Ls Lb Rb Rs LFE
    }

    private final String language;
    private TrackOutput output;
    private String formatId;
    private Format format;
    private long timeUs = C.TIME_UNSET;
    private byte[] packet = new byte[8 * 1024];
    private byte[] pcmOut = new byte[8 * 1024];
    private final ParsableByteArray sampleView = new ParsableByteArray();
    private int size;
    /** The current format: the source's channel count (even), the bytes per sample and the output channel order. */
    private int sourceChannels;
    private int sampleBytes;
    private int[] order;

    BdLpcmReader(String language) {
        this.language = language;
    }

    @Override
    public void seek() {
        size = 0;
    }

    @Override
    public void createTracks(ExtractorOutput extractorOutput, TsPayloadReader.TrackIdGenerator idGenerator) {
        idGenerator.generateNewId();
        output = extractorOutput.track(idGenerator.getTrackId(), C.TRACK_TYPE_AUDIO);
        formatId = idGenerator.getFormatId();
    }

    @Override
    public void packetStarted(long pesTimeUs, int flags) {
        timeUs = pesTimeUs;
        size = 0;
    }

    @Override
    public void consume(ParsableByteArray data) {
        int n = data.bytesLeft();
        if (size + n > packet.length) packet = Arrays.copyOf(packet, Math.max(packet.length * 2, size + n));
        data.readBytes(packet, size, n);
        size += n;
    }

    @Override
    public void packetFinished() {
        if (size < 4 || timeUs == C.TIME_UNSET) return;
        int assignment = (packet[2] & 0xFF) >> 4;
        int rateCode = packet[2] & 0x0F;
        int bitsCode = (packet[3] & 0xFF) >> 6;
        int channels = CHANNELS[assignment];
        int rate = rateCode == 1 ? 48000 : rateCode == 4 ? 96000 : rateCode == 5 ? 192000 : 0;
        int bytes = bitsCode == 1 ? 2 : bitsCode == 2 || bitsCode == 3 ? 3 : 0;
        if (channels == 0 || rate == 0 || bytes == 0) return;
        if (format == null) {
            sourceChannels = (channels + 1) & ~1;
            sampleBytes = bytes;
            order = ORDER[assignment];
            if (order == null) {
                order = new int[channels];
                for (int i = 0; i < channels; i++) order[i] = i;
            }
            format = new Format.Builder()
                    .setId(formatId)
                    .setContainerMimeType(MimeTypes.VIDEO_MP2T)
                    .setSampleMimeType(MimeTypes.AUDIO_RAW)
                    .setChannelCount(order.length)
                    .setSampleRate(rate)
                    .setPcmEncoding(bytes == 2 ? C.ENCODING_PCM_16BIT : C.ENCODING_PCM_24BIT)
                    .setLanguage(language)
                    .build();
            output.format(format);
        }
        int frame = sourceChannels * sampleBytes;
        int frames = (size - 4) / frame;
        if (frames == 0) return;
        int outSize = frames * order.length * sampleBytes;
        if (pcmOut.length < outSize) pcmOut = new byte[Math.max(pcmOut.length * 2, outSize)];
        byte[] out = pcmOut;
        int o = 0;
        for (int f = 0; f < frames; f++) {
            int base = 4 + f * frame;
            for (int ch : order) {
                if (ch < 0) {
                    for (int b = 0; b < sampleBytes; b++) out[o++] = 0;
                    continue;
                }
                int s = base + ch * sampleBytes;
                // Big-endian → little-endian
                for (int b = sampleBytes - 1; b >= 0; b--) out[o++] = packet[s + b];
            }
        }
        sampleView.reset(out, outSize);
        output.sampleData(sampleView, outSize);
        output.sampleMetadata(timeUs, C.BUFFER_FLAG_KEY_FRAME, outSize, 0, null);
    }
}
