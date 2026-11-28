package com.ntv.player;

import android.content.Context;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.exoplayer.hls.DefaultHlsExtractorFactory;
import androidx.media3.exoplayer.hls.HlsMediaSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.extractor.DefaultExtractorsFactory;
import io.github.peerless2012.ass.media.AssHandler;
import io.github.peerless2012.ass.media.kt.AssPlayerKt;
import io.github.peerless2012.ass.media.parser.AssSubtitleParserFactory;

/**
 * Builds the {@link MediaSource} of one episode for the player: the data source (headers, the download cache checked first, range transfers), ad stripping for HLS and ASS subtitles handed to libass.
 *
 * <p>Why ass-media's {@code buildWithAssSupport} is not used: it gives the player one uniform media source factory, while here every episode needs a data source built from its own headers
 * and HLS needs the ad stripping playlist parser, so its parts are used separately: an ASS track inside MKV goes to libass through
 * {@code AssMatroskaExtractor} ({@link AssPlayerKt#withAssMkvSupport}) while the parsers of the other subtitle formats stay as they are
 * ({@link AssSubtitleParserFactory} only takes over SSA / ASS).
 */
final class MediaSources {
    private final Context context;
    private final AssHandler ass;
    private final AssSubtitleParserFactory assParsers;

    MediaSources(Context context, AssHandler ass) {
        this.context = context;
        this.ass = ass;
        this.assParsers = new AssSubtitleParserFactory(ass);
    }

    MediaSource create(Media media) {
        MediaItem.Builder item = new MediaItem.Builder().setUri(media.url);
        boolean hls = media.isHls();
        if (hls) item.setMimeType(MimeTypes.APPLICATION_M3U8);
        // A single file is cached by its stable identity: a signed direct link differs every time, yet a downloaded episode is still read locally
        else item.setCustomCacheKey(media.key);
        // The download cache is checked first (a downloaded episode is read locally) and only otherwise does it go online
        CacheDataSource.Factory source = Http.cachedReadOnly(context, media);
        MediaSource.Factory factory = hls ? hls(source) : progressive(source);
        return factory.createMediaSource(item.build());
    }

    /**
     * HLS uses the ad stripping playlist parser ({@link AdFilter}). When the master playlist declares no CLOSED-CAPTIONS Media3 assumes by default that the TS holds
     * a CEA-608 closed caption track and lists it; resource sites almost never have one, so listing it only gives a nameless "字幕 1" that shows nothing when selected, hence it is turned off (declared ones are still listed).
     */
    private static MediaSource.Factory hls(CacheDataSource.Factory source) {
        return new HlsMediaSource.Factory(source)
                .setPlaylistParserFactory(new AdFilter())
                .setExtractorFactory(new DefaultHlsExtractorFactory(/* payloadReaderFactoryFlags= */ 0, /* exposeCea608WhenMissingDeclarations= */ false));
    }

    private MediaSource.Factory progressive(CacheDataSource.Factory source) {
        return new DefaultMediaSourceFactory(source, AssPlayerKt.withAssMkvSupport(new DefaultExtractorsFactory(), assParsers, ass))
                .setSubtitleParserFactory(assParsers);
    }
}
