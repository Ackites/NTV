package com.ntv.player.disc;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.extractor.Ac3Util;
import androidx.media3.extractor.ExtractorOutput;
import androidx.media3.extractor.TrackOutput;
import androidx.media3.extractor.ts.ElementaryStreamReader;
import androidx.media3.extractor.ts.TsPayloadReader;
import java.util.Arrays;

/**
 * Blu-ray TrueHD (0x83): one stream alternates TrueHD (MLP) access units with AC-3 compatibility frames (for old machines without TrueHD).
 * Only the TrueHD is taken here (for the FFmpeg extension to decode) and the AC-3 frames are skipped.
 *
 * <p>An access unit: the low 12 bits of its 2 byte header give the length (in 16 bit units); a unit carrying the major sync (bytes 4 to 7 being F8 72 6F BA) can be decoded from its start
 * and states the sample rate and the channel layout. Units before the first major sync are dropped. Each unit holds 40 samples (the 48 kHz family, doubled at 96 kHz and so on)
 * and 16 of them are accumulated into one sample (as Media3 does for TrueHD in MKV, since fragments that small decode poorly).
 * Timing: a unit starting in a PES that carries a time uses that time, otherwise the previous unit's time is advanced by one unit's duration.
 */
final class BdTrueHdReader implements ElementaryStreamReader {
    private static final int UNITS_PER_SAMPLE = 16;
    /** How many channels each bit of a TrueHD channel layout stands for (the same as FFmpeg's thd_chancount). */
    private static final int[] CHANNEL_BITS = {2, 1, 1, 2, 2, 2, 2, 1, 1, 2, 2, 1, 1};

    private final String language;
    private TrackOutput output;
    private String formatId;
    private boolean formatOutput;
    private int sampleRate;
    private long unitUs;
    /** Bytes not split apart yet (a unit may span PES packets). */
    private byte[] pending = new byte[64 * 1024];
    private int pendingSize;
    /** The sample being accumulated. */
    private byte[] sample = new byte[64 * 1024];
    private final byte[] ac3Header = new byte[8];
    private final ParsableByteArray sampleView = new ParsableByteArray();
    private int sampleSize;
    private int sampleUnits;
    private long sampleTimeUs = C.TIME_UNSET;
    /** The next unit's time; when a PES carries a time the next unit starting in it uses that one. */
    private long nextUs = C.TIME_UNSET;
    private long pesUs = C.TIME_UNSET;

    BdTrueHdReader(String language) {
        this.language = language;
    }

    @Override
    public void seek() {
        pendingSize = 0;
        sampleSize = 0;
        sampleUnits = 0;
        sampleTimeUs = C.TIME_UNSET;
        nextUs = C.TIME_UNSET;
        pesUs = C.TIME_UNSET;
    }

    @Override
    public void createTracks(ExtractorOutput extractorOutput, TsPayloadReader.TrackIdGenerator idGenerator) {
        idGenerator.generateNewId();
        output = extractorOutput.track(idGenerator.getTrackId(), C.TRACK_TYPE_AUDIO);
        formatId = idGenerator.getFormatId();
    }

    @Override
    public void packetStarted(long pesTimeUs, int flags) {
        if (pesTimeUs != C.TIME_UNSET) pesUs = pesTimeUs;
    }

    @Override
    public void consume(ParsableByteArray data) {
        int n = data.bytesLeft();
        if (pendingSize + n > pending.length) pending = Arrays.copyOf(pending, Math.max(pending.length * 2, pendingSize + n));
        data.readBytes(pending, pendingSize, n);
        pendingSize += n;
        split();
    }

    @Override
    public void endOfInputReached() {
        flush();
    }

    /** Splits the accumulated bytes into whole AC-3 frames (skipped) and TrueHD units. */
    private void split() {
        int pos = 0;
        while (pendingSize - pos >= 8) {
            if ((pending[pos] & 0xFF) == 0x0B && (pending[pos + 1] & 0xFF) == 0x77) {
                System.arraycopy(pending, pos, ac3Header, 0, 8);
                int frame = Ac3Util.parseAc3SyncframeSize(ac3Header);
                if (frame <= 0) {
                    pos++;
                    continue;
                }
                if (pendingSize - pos < frame) break;
                pos += frame;
                continue;
            }
            int length = (((pending[pos] & 0x0F) << 8) | (pending[pos + 1] & 0xFF)) * 2;
            if (length < 8) {
                pos++;
                continue;
            }
            if (pendingSize - pos < length) break;
            unit(pos, length);
            pos += length;
        }
        System.arraycopy(pending, pos, pending, 0, pendingSize - pos);
        pendingSize -= pos;
    }

    private void unit(int pos, int length) {
        boolean majorSync = (pending[pos + 4] & 0xFF) == 0xF8 && (pending[pos + 5] & 0xFF) == 0x72
                && (pending[pos + 6] & 0xFF) == 0x6F && (pending[pos + 7] & 0xFF) == 0xBA;
        if (!formatOutput) {
            if (!majorSync || pendingSize - pos < 14) return;
            if (!readFormat(pos + 8)) return;
        }
        long timeUs = pesUs != C.TIME_UNSET ? pesUs : nextUs;
        pesUs = C.TIME_UNSET;
        if (timeUs == C.TIME_UNSET) return;
        nextUs = timeUs + unitUs;
        if (sampleUnits == 0) sampleTimeUs = timeUs;
        if (sampleSize + length > sample.length) sample = Arrays.copyOf(sample, Math.max(sample.length * 2, sampleSize + length));
        System.arraycopy(pending, pos, sample, sampleSize, length);
        sampleSize += length;
        if (++sampleUnits >= UNITS_PER_SAMPLE) flush();
    }

    private void flush() {
        if (sampleUnits == 0) return;
        sampleView.reset(sample, sampleSize);
        output.sampleData(sampleView, sampleSize);
        output.sampleMetadata(sampleTimeUs, C.BUFFER_FLAG_KEY_FRAME, sampleSize, 0, null);
        sampleSize = 0;
        sampleUnits = 0;
    }

    /**
     * The format information after the major sync (the same as FFmpeg's ff_mlp_read_major_sync): 4 bits of sample rate, 4 reserved bits,
     * two 2 bit modifiers, 5 bits of 6 channel layout, 2 more modifier bits and 13 bits of 8 channel layout. The 8 channel layout wins for the channel count.
     */
    private boolean readFormat(int at) {
        int bits = (pending[at] & 0xFF) << 24 | (pending[at + 1] & 0xFF) << 16 | (pending[at + 2] & 0xFF) << 8 | (pending[at + 3] & 0xFF);
        int rateBits = bits >>> 28;
        if (rateBits == 0xF) return false;
        sampleRate = ((rateBits & 8) != 0 ? 44100 : 48000) << (rateBits & 7);
        int six = (bits >>> 15) & 0x1F;
        int eight = bits & 0x1FFF;
        int channels = count(eight != 0 ? eight : six);
        if (channels == 0) return false;
        // Each unit holds 40 samples (44.1 / 48 kHz) and the count doubles with the sample rate, so the duration stays the same
        int samples = 40 << (rateBits & 7);
        unitUs = samples * C.MICROS_PER_SECOND / sampleRate;
        output.format(new Format.Builder()
                .setId(formatId)
                .setContainerMimeType(MimeTypes.VIDEO_MP2T)
                .setSampleMimeType(MimeTypes.AUDIO_TRUEHD)
                .setChannelCount(channels)
                .setSampleRate(sampleRate)
                .setLanguage(language)
                .build());
        formatOutput = true;
        return true;
    }

    private static int count(int arrangement) {
        int channels = 0;
        for (int i = 0; i < CHANNEL_BITS.length; i++) if ((arrangement & (1 << i)) != 0) channels += CHANNEL_BITS[i];
        return channels;
    }
}
