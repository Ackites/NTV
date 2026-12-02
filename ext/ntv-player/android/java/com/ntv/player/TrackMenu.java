package com.ntv.player;

import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Audio tracks and subtitles: the player's current tracks are turned into a list for TSX and switched by the id TSX picks.
 *
 * <p>A track id is "group index:track index" (the position in {@link Player#getCurrentTracks()}) and is only valid within one load;
 * the list is reported again on every track change. Subtitles can be turned off (an empty id).
 *
 * <p>Only playable tracks are listed: audio tracks such as TrueHD and DTS that the system decoders cannot handle are decoded by the FFmpeg extension, so they are listed too.
 * An audio track's name carries its codec and channels ("英语 · TrueHD 7.1"): discs often have several tracks in one language and these tell them apart.
 */
final class TrackMenu {
    private TrackMenu() {}

    /** {@code { audio: [{id, label, selected}], text: [...], textOff: boolean }}. */
    static JSONObject describe(Tracks tracks) {
        JSONArray audio = new JSONArray();
        JSONArray text = new JSONArray();
        boolean textSelected = false;
        int index = 0;
        for (Tracks.Group group : tracks.getGroups()) {
            int type = group.getType();
            if (type == C.TRACK_TYPE_AUDIO || type == C.TRACK_TYPE_TEXT) {
                JSONArray target = type == C.TRACK_TYPE_AUDIO ? audio : text;
                for (int i = 0; i < group.length; i++) {
                    if (!group.isTrackSupported(i)) continue;
                    boolean selected = group.isTrackSelected(i);
                    if (type == C.TRACK_TYPE_TEXT && selected) textSelected = true;
                    JSONObject item = new JSONObject();
                    put(item, "id", index + ":" + i);
                    Format format = group.getTrackFormat(i);
                    String label = label(format, target.length() + 1, type);
                    String detail = type == C.TRACK_TYPE_AUDIO ? Codecs.audio(format) : "";
                    put(item, "label", detail.isEmpty() ? label : label + " · " + detail);
                    put(item, "selected", selected);
                    target.put(item);
                }
            }
            index++;
        }
        JSONObject result = new JSONObject();
        put(result, "audio", audio);
        put(result, "text", text);
        put(result, "textOff", !textSelected);
        return result;
    }

    /** Switches to the track `id` names; with `type` "text" and an empty id the subtitles are turned off. An invalid id changes nothing. */
    static void select(Player player, String type, String id) {
        int trackType = "text".equals(type) ? C.TRACK_TYPE_TEXT : C.TRACK_TYPE_AUDIO;
        TrackSelectionParameters.Builder params = player.getTrackSelectionParameters().buildUpon();
        if (id == null || id.isEmpty()) {
            if (trackType != C.TRACK_TYPE_TEXT) return;
            player.setTrackSelectionParameters(
                    params.clearOverridesOfType(C.TRACK_TYPE_TEXT).setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build());
            return;
        }
        String[] parts = id.split(":");
        if (parts.length != 2) return;
        try {
            int groupIndex = Integer.parseInt(parts[0]);
            int trackIndex = Integer.parseInt(parts[1]);
            Tracks.Group group = player.getCurrentTracks().getGroups().get(groupIndex);
            if (group.getType() != trackType || trackIndex < 0 || trackIndex >= group.length) return;
            player.setTrackSelectionParameters(params
                    .setTrackTypeDisabled(trackType, false)
                    .setOverrideForType(new TrackSelectionOverride(group.getMediaTrackGroup(), trackIndex))
                    .build());
        } catch (RuntimeException ignored) {
            // The tracks changed (a new episode) or the id is malformed: nothing is switched
        }
    }

    /** The track name: its own label first, then the Chinese name of the language, then "CC" for a closed caption (CEA-608 / 708) and finally "音轨 N" / "字幕 N". */
    private static String label(Format format, int ordinal, int type) {
        if (format.label != null && !format.label.trim().isEmpty()) return format.label.trim();
        String lang = format.language;
        if (lang != null && !lang.isEmpty() && !"und".equals(lang)) {
            String name = Locale.forLanguageTag(lang).getDisplayName(Locale.SIMPLIFIED_CHINESE);
            if (!name.isEmpty()) return name;
        }
        if (MimeTypes.APPLICATION_CEA608.equals(format.sampleMimeType) || MimeTypes.APPLICATION_CEA708.equals(format.sampleMimeType)) {
            return "CC";
        }
        return type == C.TRACK_TYPE_AUDIO
                ? Texts.get("codec.audio_track", "number", ordinal)
                : Texts.get("codec.subtitle_track", "number", ordinal);
    }

    private static void put(JSONObject object, String key, Object value) {
        try {
            object.put(key, value);
        } catch (JSONException ignored) {
            // the key is non-null, so this cannot happen
        }
    }
}
