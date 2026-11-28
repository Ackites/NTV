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
                    String detail = type == C.TRACK_TYPE_AUDIO ? audioDetail(format) : "";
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
        return (type == C.TRACK_TYPE_AUDIO ? "音轨 " : "字幕 ") + ordinal;
    }

    /** The audio track's codec and channels, such as "TrueHD 7.1" or "AAC 立体声"; an empty string when neither is known. */
    private static String audioDetail(Format format) {
        String codec = codecName(format.sampleMimeType);
        String channels = channelName(format.channelCount);
        if (codec.isEmpty()) return channels;
        return channels.isEmpty() ? codec : codec + " " + channels;
    }

    private static String codecName(String mime) {
        if (mime == null) return "";
        switch (mime) {
            case MimeTypes.AUDIO_AAC: return "AAC";
            case MimeTypes.AUDIO_MPEG: return "MP3";
            case MimeTypes.AUDIO_AC3: return "AC-3";
            case MimeTypes.AUDIO_E_AC3: return "E-AC-3";
            // E-AC-3 JOC (Dolby Atmos): a device without an Atmos decoder plays its 5.1 / 7.1 channels
            case MimeTypes.AUDIO_E_AC3_JOC: return "E-AC-3 Atmos";
            case MimeTypes.AUDIO_AC4: return "AC-4";
            case MimeTypes.AUDIO_TRUEHD: return "TrueHD";
            case MimeTypes.AUDIO_DTS: return "DTS";
            case MimeTypes.AUDIO_DTS_HD: return "DTS-HD";
            case MimeTypes.AUDIO_DTS_EXPRESS: return "DTS Express";
            case MimeTypes.AUDIO_DTS_X: return "DTS:X";
            case MimeTypes.AUDIO_FLAC: return "FLAC";
            case MimeTypes.AUDIO_ALAC: return "ALAC";
            case MimeTypes.AUDIO_OPUS: return "Opus";
            case MimeTypes.AUDIO_VORBIS: return "Vorbis";
            case MimeTypes.AUDIO_RAW:
            case MimeTypes.AUDIO_MLAW:
            case MimeTypes.AUDIO_ALAW: return "PCM";
            default: return "";
        }
    }

    /** The channels: mono, stereo, 5.1, 7.1 and the channel count for anything else; an empty string when unknown. */
    private static String channelName(int count) {
        switch (count) {
            case Format.NO_VALUE: return "";
            case 1: return "单声道";
            case 2: return "立体声";
            case 6: return "5.1";
            case 8: return "7.1";
            default: return count > 0 ? count + " 声道" : "";
        }
    }

    private static void put(JSONObject object, String key, Object value) {
        try {
            object.put(key, value);
        } catch (JSONException ignored) {
            // the key is non-null, so this cannot happen
        }
    }
}
