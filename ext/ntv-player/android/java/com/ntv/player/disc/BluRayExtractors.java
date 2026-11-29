package com.ntv.player.disc;

import android.net.Uri;
import androidx.media3.common.util.TimestampAdjuster;
import androidx.media3.extractor.Extractor;
import androidx.media3.extractor.ExtractorsFactory;
import androidx.media3.extractor.text.SubtitleParser;
import androidx.media3.extractor.ts.TsExtractor;
import java.util.List;
import java.util.Map;

/**
 * The extractor: when this episode is a Blu-ray (M2TS, ISO, detected by {@link DiscDataSource.Probe} while the data source opens) only the Blu-ray TS parsing is used
 * ({@link BdPayloadReaders}, the data source having turned the source packets into 188 byte TS) and otherwise the original extractor takes over.
 * Media3 creates the extractor only after opening the data source ({@link #createExtractors(Uri, Map)}), so the detection has a result by then.
 */
public final class BluRayExtractors implements ExtractorsFactory {
    private final ExtractorsFactory fallback;
    private final DiscDataSource.Probe probe;
    private SubtitleParser.Factory subtitleParsers;
    private boolean transcodeText = true;

    /** `subtitleParsers`: PGS subtitles are parsed into Cues as they are read (like every other subtitle). */
    public BluRayExtractors(ExtractorsFactory fallback, DiscDataSource.Probe probe, SubtitleParser.Factory subtitleParsers) {
        this.fallback = fallback;
        this.probe = probe;
        this.subtitleParsers = subtitleParsers;
    }

    @Override
    public ExtractorsFactory experimentalSetTextTrackTranscodingEnabled(boolean enabled) {
        transcodeText = enabled;
        fallback.experimentalSetTextTrackTranscodingEnabled(enabled);
        return this;
    }

    @Override
    public ExtractorsFactory setSubtitleParserFactory(SubtitleParser.Factory factory) {
        subtitleParsers = factory;
        fallback.setSubtitleParserFactory(factory);
        return this;
    }

    @Override
    public Extractor[] createExtractors() {
        return fallback.createExtractors();
    }

    @Override
    public Extractor[] createExtractors(Uri uri, Map<String, List<String>> responseHeaders) {
        if (!probe.isDisc()) return fallback.createExtractors(uri, responseHeaders);
        int flags = transcodeText ? 0 : TsExtractor.FLAG_EMIT_RAW_SUBTITLE_DATA;
        return new Extractor[] {
            new TsExtractor(TsExtractor.MODE_SINGLE_PMT, flags, subtitleParsers, new TimestampAdjuster(0),
                    new BdPayloadReaders(), TsExtractor.DEFAULT_TIMESTAMP_SEARCH_BYTES)
        };
    }
}
