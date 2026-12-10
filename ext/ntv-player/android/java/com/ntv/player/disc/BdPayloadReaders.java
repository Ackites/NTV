package com.ntv.player.disc;

import android.util.SparseArray;
import androidx.media3.common.C;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.extractor.TrackOutput;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.extractor.ts.PesReader;
import androidx.media3.extractor.ts.TsExtractor;
import androidx.media3.extractor.ts.TsPayloadReader;
import java.util.Arrays;

/**
 * Blu-ray M2TS stream types (HDMV numbers) → parsers. For Blu-ray only ({@link BluRayExtractors}): the same numbers mean something else in ordinary TS.
 *
 * <table>
 *   <tr><td>0x80</td><td>LPCM ({@link BdLpcmReader}; Media3 takes it for DigiCipher MPEG-2 video)</td></tr>
 *   <tr><td>0x81</td><td>AC-3 (built into Media3)</td></tr>
 *   <tr><td>0x82</td><td>DTS (built into Media3, needs the HDMV DTS switch turned on)</td></tr>
 *   <tr><td>0x83</td><td>TrueHD with AC-3 compatibility frames mixed in ({@link BdTrueHdReader})</td></tr>
 *   <tr><td>0x84, 0xA1</td><td>E-AC-3 and the E-AC-3 of a secondary audio track (parsed by Media3's E-AC-3)</td></tr>
 *   <tr><td>0x85, 0x86, 0xA2</td><td>DTS-HD HRA, DTS-HD MA and the DTS-HD of a secondary audio track (parsed by Media3's DTS-HD; 0x86 is SCTE-35 in ordinary TS)</td></tr>
 *   <tr><td>0x90</td><td>PGS bitmap subtitles ({@link BdPgsReader})</td></tr>
 *   <tr><td>0x91, 0x92</td><td>IG interactive menus and text subtitles: skipped</td></tr>
 * </table>
 * Video (H.264 0x1B, HEVC 0x24, MPEG-2 0x02) and the rest follow Media3's defaults. Media3 does not understand VC-1 (0xEA), so such a disc has sound only.
 */
public final class BdPayloadReaders implements TsPayloadReader.Factory {
    private final DefaultTsPayloadReaderFactory defaults = new DefaultTsPayloadReaderFactory(
            DefaultTsPayloadReaderFactory.FLAG_ENABLE_HDMV_DTS_AUDIO_STREAMS | DefaultTsPayloadReaderFactory.FLAG_IGNORE_SPLICE_INFO_STREAM);

    @Override
    public SparseArray<TsPayloadReader> createInitialPayloadReaders() {
        return defaults.createInitialPayloadReaders();
    }

    @Override
    public TsPayloadReader createPayloadReader(int streamType, TsPayloadReader.EsInfo esInfo) {
        switch (streamType) {
            case 0x80:
                return new PesReader(new BdLpcmReader(esInfo.language));
            case 0x83:
                return new PesReader(new BdTrueHdReader(esInfo.language));
            case 0x84:
            case 0xA1:
                return defaults.createPayloadReader(TsExtractor.TS_STREAM_TYPE_E_AC3, esInfo);
            case 0x85:
            case 0x86:
            case 0xA2:
                return defaults.createPayloadReader(TsExtractor.TS_STREAM_TYPE_DTS_HD, esInfo);
            case 0x90:
                return new PesReader(new BdPgsReader(esInfo.language));
            case 0x91:
            case 0x92:
                return null;
            default:
                return defaults.createPayloadReader(streamType, esInfo);
        }
    }

    /** Doubles {@code buf} when needed to fit at least {@code needed} bytes. */
    static byte[] ensure(byte[] buf, int needed) {
        return needed <= buf.length ? buf : Arrays.copyOf(buf, Math.max(buf.length * 2, needed));
    }

    /** Emits one keyframe sample from {@code data[0..size)} to {@code output}. */
    static void emit(TrackOutput output, ParsableByteArray view, byte[] data, int size, long timeUs) {
        view.reset(data, size);
        output.sampleData(view, size);
        output.sampleMetadata(timeUs, C.BUFFER_FLAG_KEY_FRAME, size, 0, null);
    }
}
