package com.ntv.player;

import android.content.Context;
import android.graphics.Color;
import android.util.TypedValue;
import android.view.accessibility.CaptioningManager;
import androidx.media3.common.text.Cue;
import androidx.media3.ui.CaptionStyleCompat;
import androidx.media3.ui.SubtitleView;
import java.util.List;

/**
 * The subtitle layer: Media3's {@link SubtitleView}, stacked on the picture in the same rectangle ({@link NtvPlayerView}'s picture container).
 *
 * <p>Subtitles are drawn natively rather than by TSX: bitmap subtitles (Blu-ray PGS, DVD VobSub, DVB) are images placed by their position and scale within the picture
 * and text subtitles keep the source's styling (bold, italic, color, position). The picture rectangle is the subtitles' coordinate system, so bitmap subtitles are neither distorted nor misplaced.
 *
 * <p>The style: white text with a black outline and no background by default (readable over a bright picture), switchable to a translucent black background ({@link #setStyle});
 * the font size follows the picture height (5%), never below 16dp, multiplied by the system's caption size setting and the size the user chose. It only affects text subtitles:
 * bitmap subtitles are images from the source and ASS is drawn by libass from its script.
 * Bottom avoidance: TSX gives the height to keep clear of the component's bottom edge (making room for the progress bar while the controls show), which becomes a bottom margin inside the picture.
 */
final class Subtitles {
    /** The font size as a share of the picture height (Media3 defaults to 5.33%, which is small on a phone's small portrait picture, hence the floor). */
    private static final float TEXT_SIZE_FRACTION = 0.05f;
    private static final float MIN_TEXT_SIZE_DP = 16;
    /** The distance (dp) between the subtitles and the picture's bottom edge when no avoidance is needed. */
    private static final float MIN_BOTTOM_DP = 16;

    private final SubtitleView view;
    private final float density;
    private final float fontScale;
    /** The height (px) TSX asks to keep clear of the component's bottom edge. */
    private int insetPx;
    private int frameHeight;
    private int gapBelow;
    /** The font size multiplier the user chose (the "subtitle size" in the playback settings). */
    private float scale = 1f;
    private boolean box;

    Subtitles(Context context) {
        view = new SubtitleView(context);
        density = context.getResources().getDisplayMetrics().density;
        CaptioningManager captioning = context.getSystemService(CaptioningManager.class);
        fontScale = captioning != null && captioning.isEnabled() ? captioning.getFontScale() : 1f;
        applyColors();
    }

    /** The font size multiplier (0.5 to 2) and the background: {@code box} gives a translucent black background, otherwise a black outline. */
    void setStyle(double scale, boolean box) {
        float next = (float) Math.max(0.5, Math.min(2, scale));
        if (next == this.scale && box == this.box) return;
        this.scale = next;
        this.box = box;
        applyColors();
        apply();
    }

    private void applyColors() {
        view.setStyle(box
                ? new CaptionStyleCompat(Color.WHITE, 0xB3000000, Color.TRANSPARENT,
                        CaptionStyleCompat.EDGE_TYPE_NONE, Color.TRANSPARENT, /* typeface= */ null)
                : new CaptionStyleCompat(Color.WHITE, Color.TRANSPARENT, Color.TRANSPARENT,
                        CaptionStyleCompat.EDGE_TYPE_OUTLINE, Color.BLACK, /* typeface= */ null));
    }

    SubtitleView view() {
        return view;
    }

    void setCues(List<Cue> cues) {
        view.setCues(cues);
    }

    /** The height (dp) to keep clear of the component's bottom edge; 0 means no avoidance. */
    void setInset(double dp) {
        int next = (int) Math.round(Math.max(0, dp) * density);
        if (next == insetPx) return;
        insetPx = next;
        apply();
    }

    /** The picture rectangle changed: its height and how far its bottom edge is from the component's (the letterbox bars of a whole-picture mode). */
    void layout(int frameHeight, int gapBelow) {
        if (frameHeight == this.frameHeight && gapBelow == this.gapBelow) return;
        this.frameHeight = frameHeight;
        this.gapBelow = gapBelow;
        apply();
    }

    private void apply() {
        if (frameHeight <= 0) return;
        float size = Math.max(MIN_TEXT_SIZE_DP * density, frameHeight * TEXT_SIZE_FRACTION) * fontScale * scale;
        view.setFixedTextSize(TypedValue.COMPLEX_UNIT_PX, size);
        // The bar below the picture already clears part of it, so only the shortfall is added, keeping at least MIN_BOTTOM_DP from the picture's bottom edge
        float bottom = Math.max(MIN_BOTTOM_DP * density, insetPx - gapBelow);
        view.setBottomPaddingFraction(Math.min(0.5f, bottom / frameHeight));
    }
}
