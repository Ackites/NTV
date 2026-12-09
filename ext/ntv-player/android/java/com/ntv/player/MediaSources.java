package com.ntv.player;

import android.content.Context;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.exoplayer.hls.DefaultHlsExtractorFactory;
import androidx.media3.exoplayer.hls.HlsMediaSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.LazySubtitleSources;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.source.MergingMediaSource;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy;
import androidx.media3.extractor.DefaultExtractorsFactory;
import androidx.media3.extractor.Extractor;
import androidx.media3.extractor.ExtractorsFactory;
import androidx.media3.extractor.text.SubtitleExtractor;
import com.ntv.player.disc.BluRayExtractors;
import com.ntv.player.disc.DiscDataSource;
import com.ntv.player.disc.DiscException;
import java.util.ArrayList;
import java.util.List;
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
 *
 * <p>Every external subtitle ({@link Media#subtitles}) gets a media source holding only that subtitle, merged with the episode ({@link MergingMediaSource}),
 * the same for HLS as for a single file; it works as Media3's DefaultMediaSourceFactory does for a SubtitleConfiguration: parsed into subtitles when fetched
 * and exposing one known track fetched only once selected ({@link LazySubtitleSources}), so a subtitle that cannot be fetched or parsed is simply dropped by Media3 and playback goes on.
 * Subtitles are fetched over plain HTTP (with this episode's headers, dropping credentials across origins as well) and bypass both range transfers and the download cache.
 */
final class MediaSources {
    /** External subtitle track ids start here: ass-media requires them not to clash with the source's own track ids (it recognizes which ASS track is which by id). */
    private static final int EXTERNAL_ID_BASE = 1000;

    /**
     * Retrying on a load error: an unreadable disc format (a DVD ISO, an encrypted disc, a damaged image, {@link DiscException}) fails the same way however often it is retried,
     * so it is not retried and the reason is reported (DiscException is an IOException, which Media3 by default retries 3 times as a network error, probing and parsing the UDF again each time);
     * everything else follows Media3's defaults.
     */
    private static final LoadErrorHandlingPolicy LOAD_ERRORS = new DefaultLoadErrorHandlingPolicy() {
        @Override
        public long getRetryDelayMsFor(LoadErrorHandlingPolicy.LoadErrorInfo info) {
            return DiscException.reasonOf(info.exception) != null ? C.TIME_UNSET : super.getRetryDelayMsFor(info);
        }
    };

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
        // A resource site's m3u8 URL often carries query parameters or has no extension, so marking HLS and DASH explicitly is safer (DASH goes to the dash module through DefaultMediaSourceFactory)
        boolean hls = media.isHls();
        if (hls) item.setMimeType(MimeTypes.APPLICATION_M3U8);
        else if (media.isDash()) item.setMimeType(MimeTypes.APPLICATION_MPD);
        // A single file is cached by its stable identity: a signed direct link differs every time, yet a downloaded episode is still read locally
        else item.setCustomCacheKey(media.key);
        // The download cache is checked first (a downloaded episode is read locally) and only otherwise does it go online
        CacheDataSource.Factory source = Http.cachedReadOnly(context, media);
        MediaSource.Factory factory = hls ? hls(source) : progressive(source, media);
        MediaSource main = factory.createMediaSource(item.build());
        if (media.subtitles.isEmpty()) return main;
        List<MediaSource> all = new ArrayList<>();
        all.add(main);
        // A subtitle may be in an SMB share (next to the video) or online
        DataSource.Factory plain = Smb.or(media.headers, Http.http(media.headers));
        for (int i = 0; i < media.subtitles.size(); i++) {
            MediaSource subtitle = subtitle(plain, media.subtitles.get(i), EXTERNAL_ID_BASE + i);
            if (subtitle != null) all.add(subtitle);
        }
        return all.size() == 1 ? main : new MergingMediaSource(all.toArray(new MediaSource[0]));
    }

    /**
     * One external subtitle: its name and language become the track's label and language (the subtitle menu names it by them) and the parser is picked by format.
     * The format is always srt / ass / vtt ({@link Media.Subtitle} already filtered it) and each has a parser; should one be missing the subtitle is dropped (null is returned).
     */
    private MediaSource subtitle(DataSource.Factory source, Media.Subtitle subtitle, int id) {
        Format format = new Format.Builder()
                .setId(String.valueOf(id))
                .setSampleMimeType(subtitle.mimeType())
                .setLanguage(subtitle.language)
                .setLabel(subtitle.name)
                .build();
        if (!assParsers.supportsFormat(format)) return null;
        // Every load (retries included) needs a new parser
        ProgressiveMediaSource.Factory factory = new ProgressiveMediaSource.Factory(source,
                () -> new Extractor[] {new SubtitleExtractor(assParsers.create(format), /* format= */ null)});
        // The track looks like what the subtitle renderer gets after parsing (parsed into Media3 Cues with the original format recorded in codecs)
        Format track = format.buildUpon()
                .setSampleMimeType(MimeTypes.APPLICATION_MEDIA3_CUES)
                .setCodecs(format.sampleMimeType)
                .setCueReplacementBehavior(assParsers.getCueReplacementBehavior(format))
                .build();
        return LazySubtitleSources.singleTrack(factory, SubtitleExtractor.TRACK_ID, track)
                .createMediaSource(MediaItem.fromUri(subtitle.url));
    }

    /**
     * HLS uses the ad stripping playlist parser ({@link AdFilter}). When the master playlist declares no CLOSED-CAPTIONS Media3 assumes by default that the TS holds
     * a CEA-608 closed caption track and lists it; resource sites almost never have one, so listing it only gives a nameless "字幕 1" that shows nothing when selected, hence it is turned off (declared ones are still listed).
     */
    private static MediaSource.Factory hls(CacheDataSource.Factory source) {
        return new HlsMediaSource.Factory(source)
                .setAllowChunklessPreparation(true)
                .setPlaylistParserFactory(new AdFilter())
                .setExtractorFactory(new DefaultHlsExtractorFactory(/* payloadReaderFactoryFlags= */ 0, /* exposeCea608WhenMissingDeclarations= */ false));
    }

    /**
     * Single files and DASH: the default extractors, with MKV swapped for the one handing ASS tracks to libass. Blu-ray M2TS and ISO are turned into standard TS at the data source layer
     * ({@link DiscDataSource}, which reads ordinary files as they are) and the extractor follows into the TS parsing that knows the Blu-ray stream types ({@link BluRayExtractors}).
     * The outermost layer makes Dolby Vision profile 7 (discs, REMUXes) that the device cannot decode play as HEVC HDR10 ({@link DolbyVisionFallback}).
     */
    private MediaSource.Factory progressive(CacheDataSource.Factory source, Media media) {
        DiscDataSource.Factory disc = new DiscDataSource.Factory(source, media.url, media.key);
        ExtractorsFactory extractors = new DolbyVisionFallback(new BluRayExtractors(
                AssPlayerKt.withAssMkvSupport(new DefaultExtractorsFactory(), assParsers, ass), disc.probe(), assParsers), context);
        return new DefaultMediaSourceFactory(disc, extractors)
                .setSubtitleParserFactory(assParsers)
                .setLoadErrorHandlingPolicy(LOAD_ERRORS);
    }
}
