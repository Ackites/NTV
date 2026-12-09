package com.ntv.player.disc;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.extractor.ExtractorOutput;
import androidx.media3.extractor.TrackOutput;
import androidx.media3.extractor.ts.ElementaryStreamReader;
import androidx.media3.extractor.ts.TsPayloadReader;

/**
 * PGS subtitles in a Blu-ray TS (0x90): every PES is one segment (a presentation composition PCS, a window WDS, a palette PDS, an object ODS and an end END)
 * while Media3's PGS parser (the same as for MKV) wants a whole display set. The segments are therefore accumulated and handed out as one sample at the END (0x80),
 * timed at the display set's first segment (the PCS). A segment is a 1 byte type, a 2 byte big-endian length and the content.
 */
final class BdPgsReader implements ElementaryStreamReader {
    private static final int END = 0x80;
    /** At most this much is accumulated for one display set (even a full screen 1080p subtitle image is far smaller): beyond it the stream is broken and the set is dropped. */
    private static final int MAX_DISPLAY_SET = 4 << 20;

    private final String language;
    private TrackOutput output;
    private byte[] buffer = new byte[16 * 1024];
    private final ParsableByteArray sampleView = new ParsableByteArray();
    private int size;
    private long timeUs = C.TIME_UNSET;

    BdPgsReader(String language) {
        this.language = language;
    }

    @Override
    public void seek() {
        size = 0;
        timeUs = C.TIME_UNSET;
    }

    @Override
    public void createTracks(ExtractorOutput extractorOutput, TsPayloadReader.TrackIdGenerator idGenerator) {
        idGenerator.generateNewId();
        output = extractorOutput.track(idGenerator.getTrackId(), C.TRACK_TYPE_TEXT);
        output.format(new Format.Builder()
                .setId(idGenerator.getFormatId())
                .setContainerMimeType(MimeTypes.VIDEO_MP2T)
                .setSampleMimeType(MimeTypes.APPLICATION_PGS)
                .setLanguage(language)
                .build());
    }

    @Override
    public void packetStarted(long pesTimeUs, int flags) {
        if (size == 0) timeUs = pesTimeUs;
    }

    @Override
    public void consume(ParsableByteArray data) {
        int n = data.bytesLeft();
        if (size + n > MAX_DISPLAY_SET) {
            seek();
            data.skipBytes(n);
            return;
        }
        if (size + n > buffer.length) buffer = java.util.Arrays.copyOf(buffer, Math.max(buffer.length * 2, size + n));
        data.readBytes(buffer, size, n);
        size += n;
    }

    @Override
    public void packetFinished() {
        if (!endsWithEnd() || timeUs == C.TIME_UNSET) return;
        sampleView.reset(buffer, size);
        output.sampleData(sampleView, size);
        output.sampleMetadata(timeUs, C.BUFFER_FLAG_KEY_FRAME, size, 0, null);
        size = 0;
        timeUs = C.TIME_UNSET;
    }

    /** The accumulated segments are exactly complete and the last one is the END. */
    private boolean endsWithEnd() {
        int pos = 0;
        int last = -1;
        while (pos + 3 <= size) {
            int type = buffer[pos] & 0xFF;
            int length = (buffer[pos + 1] & 0xFF) << 8 | (buffer[pos + 2] & 0xFF);
            if (pos + 3 + length > size) return false;
            last = type;
            pos += 3 + length;
        }
        return pos == size && last == END;
    }
}
