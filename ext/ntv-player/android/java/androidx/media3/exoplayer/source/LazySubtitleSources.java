package androidx.media3.exoplayer.source;

import androidx.media3.common.Format;

/**
 * NTV: makes an external subtitle's media source expose "one known track, loaded only when selected" (the Media3-internal
 * {@link ProgressiveMediaSource.Factory#enableLazyLoadingWithSingleTrack}).
 *
 * <p>Why this lives in Media3's package: this is exactly what {@link DefaultMediaSourceFactory} does for a {@code SubtitleConfiguration} — the subtitle source does not fetch the file first,
 * it is fetched only once selected, and a subtitle that cannot be fetched or parsed is simply dropped by Media3 while playback goes on; otherwise one 404 subtitle would make the whole episode fail.
 * The episode's main media source (HLS has to use the ad stripping playlist parser) can only be built by hand, so DefaultMediaSourceFactory cannot be used, and this method is package visible,
 * hence this one forwarder in the same package (on Android all of an app's classes share one class loader, so classes in a same-named package can reach each other's package members).
 * The Media3 version is pinned (android/maven); should an upgrade change this method's signature, compiling the glue reports it.
 */
public final class LazySubtitleSources {
    private LazySubtitleSources() {}

    /** Makes a media source built by {@code factory} hold only the track {@code trackId} with the format {@code format}, loaded once selected. */
    public static ProgressiveMediaSource.Factory singleTrack(ProgressiveMediaSource.Factory factory, int trackId, Format format) {
        return factory.enableLazyLoadingWithSingleTrack(trackId, format);
    }
}
