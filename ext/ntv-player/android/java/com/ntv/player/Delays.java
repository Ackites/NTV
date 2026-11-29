package com.ntv.player;

import android.os.Handler;
import androidx.media3.common.C;
import androidx.media3.exoplayer.ExoPlaybackException;
import androidx.media3.exoplayer.ForwardingRenderer;
import androidx.media3.exoplayer.Renderer;
import androidx.media3.exoplayer.RenderersFactory;
import androidx.media3.exoplayer.audio.AudioRendererEventListener;
import androidx.media3.exoplayer.metadata.MetadataOutput;
import androidx.media3.exoplayer.text.TextOutput;
import androidx.media3.exoplayer.video.VideoRendererEventListener;
import io.github.peerless2012.ass.media.render.AssRenderer;
import java.util.function.LongSupplier;

/**
 * Subtitle and audio delay: a wrapper around the renderers that only shifts the playback position they are given ({@link ForwardingRenderer}), leaving the source and the clock alone.
 *
 * <ul>
 *   <li>Subtitle delay d (positive meaning subtitles appear later): the subtitle renderer takes subtitles at "position − d". Both text and bitmap subtitles (TextRenderer)
 *       and the ASS drawn by libass (ass-media's {@link AssRenderer} draws at the position it is given) are wrapped;
 *   <li>audio delay d (positive meaning the sound comes later): the sound is the player's master clock and cannot be shifted, so the picture gives way to it — the video renderer renders at "position + d"
 *       (catching up forwards by dropping frames and waiting backwards by holding frames).
 * </ul>
 * The offsets are set on the UI thread and read on the playback thread (volatile). A larger subtitle delay makes the subtitle renderer go back for subtitles already dropped, so the caller seeks once to restart.
 */
final class Delays implements RenderersFactory {
    private final RenderersFactory delegate;
    private volatile long subtitleUs;
    private volatile long audioUs;

    Delays(RenderersFactory delegate) {
        this.delegate = delegate;
    }

    /** The subtitle delay (seconds, positive meaning subtitles appear later). It returns whether the subtitle render position went back (which needs one seek to fetch the subtitles again). */
    boolean setSubtitle(double seconds) {
        long next = Math.round(seconds * C.MICROS_PER_SECOND);
        boolean back = next > subtitleUs;
        subtitleUs = next;
        return back;
    }

    /** The audio delay (seconds, positive meaning the sound comes later). */
    void setAudio(double seconds) {
        audioUs = Math.round(seconds * C.MICROS_PER_SECOND);
    }

    @Override
    public Renderer[] createRenderers(Handler eventHandler, VideoRendererEventListener video, AudioRendererEventListener audio,
            TextOutput text, MetadataOutput metadata) {
        Renderer[] renderers = delegate.createRenderers(eventHandler, video, audio, text, metadata);
        for (int i = 0; i < renderers.length; i++) renderers[i] = wrap(renderers[i]);
        return renderers;
    }

    private Renderer wrap(Renderer renderer) {
        if (renderer.getTrackType() == C.TRACK_TYPE_TEXT || renderer instanceof AssRenderer) {
            return new Shifted(renderer, () -> -subtitleUs);
        }
        if (renderer.getTrackType() == C.TRACK_TYPE_VIDEO) return new Shifted(renderer, () -> audioUs);
        return renderer;
    }

    /** Adds the offset to the position when rendering (microseconds). */
    private static final class Shifted extends ForwardingRenderer {
        private final LongSupplier offsetUs;

        Shifted(Renderer renderer, LongSupplier offsetUs) {
            super(renderer);
            this.offsetUs = offsetUs;
        }

        @Override
        public void render(long positionUs, long elapsedRealtimeUs) throws ExoPlaybackException {
            super.render(positionUs + offsetUs.getAsLong(), elapsedRealtimeUs);
        }
    }
}
