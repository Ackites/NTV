package com.ntv.player;

import android.content.Context;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import java.util.TreeSet;
import org.json.JSONArray;

/**
 * Quality: when a source carries several picture levels (several bitrates in an HLS master playlist, several DASH representations) their heights are listed and chosen by the user's preference.
 *
 * <p>The preference (TSX's {@code quality} prop):
 * <ul>
 *   <li>{@code auto}: adaptive (the default), switching between levels by network speed and never above the screen's physical resolution (Media3's default behaviour);
 *   <li>{@code highest}: always the top level, regardless of the screen's resolution;
 *   <li>a height (such as {@code 720}): the highest level not above it, or the lowest level when all are above (Media3's default fallback beyond a constraint).
 * </ul>
 * The preference is written into the player's track selection parameters, so it applies across episodes, which is why a remembered 720p picks the closest level on the next video.
 * It uses only Media3's own constraints (maximum size, forcing the highest bitrate, the viewport) rather than overriding one track: an override lapses with the next episode while constraints do not.
 */
final class Quality {
    private Quality() {}

    /** The heights selectable in this episode (highest first, deduplicated, playable ones only); empty with a single level or no video, in which case the UI shows no quality. */
    static JSONArray heights(Tracks tracks) {
        TreeSet<Integer> heights = new TreeSet<>();
        for (Tracks.Group group : tracks.getGroups()) {
            if (group.getType() != C.TRACK_TYPE_VIDEO) continue;
            for (int i = 0; i < group.length; i++) {
                if (!group.isTrackSupported(i)) continue;
                Format format = group.getTrackFormat(i);
                if (format.height > 0) heights.add(format.height);
            }
        }
        JSONArray result = new JSONArray();
        if (heights.size() < 2) return result;
        for (Integer h : heights.descendingSet()) result.put(h);
        return result;
    }

    /** Sets the track selection parameters by preference; an unrecognized preference counts as auto. */
    static void apply(Context context, Player player, String preference) {
        TrackSelectionParameters.Builder params = player.getTrackSelectionParameters().buildUpon();
        int height = heightOf(preference);
        if ("highest".equals(preference)) {
            params.clearVideoSizeConstraints().clearViewportSizeConstraints().setForceHighestSupportedBitrate(true);
        } else if (height > 0) {
            // The highest level not above that height (forcing the highest bitrate picks within the constraints)
            params.setMaxVideoSize(Integer.MAX_VALUE, height).clearViewportSizeConstraints().setForceHighestSupportedBitrate(true);
        } else {
            params.clearVideoSizeConstraints().setViewportSizeToPhysicalDisplaySize(context, true)
                    .setForceHighestSupportedBitrate(false);
        }
        player.setTrackSelectionParameters(params.build());
    }

    private static int heightOf(String preference) {
        if (preference == null) return 0;
        try {
            return Math.max(0, Integer.parseInt(preference.trim()));
        } catch (NumberFormatException e) {
            return 0;
        }
    }
}
