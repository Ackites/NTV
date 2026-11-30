package com.ntv.player;

import androidx.media3.common.C;
import androidx.media3.common.ColorInfo;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.exoplayer.ExoPlaybackException;
import java.util.Locale;

/** The conventional spellings of codecs, channels and HDR, shared by track names ({@link TrackMenu}) and the video information ({@link MediaInfo}). Unrecognized ones are empty strings. */
final class Codecs {
    private Codecs() {}

    /** The audio track's codec and channels, such as "TrueHD 7.1" or "AAC 立体声"; an empty string when neither is known. */
    static String audio(Format format) {
        String codec = audioCodec(format.sampleMimeType);
        String channels = channels(format.channelCount);
        if (codec.isEmpty()) return channels;
        return channels.isEmpty() ? codec : codec + " " + channels;
    }

    /** The conventional spellings of common audio codecs. */
    static String audioCodec(String mime) {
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

    /** The conventional spellings of common video codecs. */
    static String videoCodec(String mime) {
        if (mime == null) return "";
        switch (mime) {
            case MimeTypes.VIDEO_H264: return "H.264";
            case MimeTypes.VIDEO_H265: return "HEVC";
            case MimeTypes.VIDEO_H266: return "H.266";
            case MimeTypes.VIDEO_AV1: return "AV1";
            case MimeTypes.VIDEO_VP9: return "VP9";
            case MimeTypes.VIDEO_VP8: return "VP8";
            case MimeTypes.VIDEO_DOLBY_VISION: return "杜比视界";
            case MimeTypes.VIDEO_MPEG2: return "MPEG-2";
            case MimeTypes.VIDEO_MP4V: return "MPEG-4";
            case MimeTypes.VIDEO_VC1: return "VC-1";
            case MimeTypes.VIDEO_H263: return "H.263";
            default: return "";
        }
    }

    /** The channels: mono, stereo, 5.1, 7.1 and the channel count for anything else; an empty string when unknown. */
    static String channels(int count) {
        switch (count) {
            case Format.NO_VALUE: return "";
            case 1: return "单声道";
            case 2: return "立体声";
            case 6: return "5.1";
            case 8: return "7.1";
            default: return count > 0 ? count + " 声道" : "";
        }
    }

    /**
     * The picture's dynamic range: Dolby Vision (with its profile, such as "杜比视界 P8" for the codec string dvhe.08.06), HDR10 (the PQ transfer function) and HLG, everything else SDR.
     * A source compatible with HDR10 such as Dolby Vision P8 plays as HDR10 on a device without a Dolby Vision decoder, and what is written here is the source itself.
     */
    static String dynamicRange(Format format) {
        String codecs = format.codecs == null ? "" : format.codecs.toLowerCase(Locale.ROOT);
        if (MimeTypes.VIDEO_DOLBY_VISION.equals(format.sampleMimeType) || codecs.matches("^(dvhe|dvh1|dav1|dvav|dva1)\\..*")) {
            String[] parts = codecs.split("\\.");
            if (parts.length > 1) {
                try {
                    return "杜比视界 P" + Integer.parseInt(parts[1]);
                } catch (NumberFormatException ignored) {
                    // The profile is written unconventionally: no profile is given
                }
            }
            return "杜比视界";
        }
        ColorInfo color = format.colorInfo;
        if (color != null && color.colorTransfer == C.COLOR_TRANSFER_ST2084) return "HDR10";
        if (color != null && color.colorTransfer == C.COLOR_TRANSFER_HLG) return "HLG";
        return "SDR";
    }

    /**
     * When the decoder cannot handle this video's profile (the codec, resolution or bit depth beyond what it declares, such as an 8-bit-only HEVC decoder meeting 4K 10-bit)
     * the reason for the user is "设备的解码器不支持这个视频（HEVC · 3840×2160 · 10-bit）"; other errors give null.
     */
    static String unsupportedVideo(PlaybackException error) {
        if (!(error instanceof ExoPlaybackException)) return null;
        ExoPlaybackException e = (ExoPlaybackException) error;
        Format format = e.rendererFormat;
        if (e.type != ExoPlaybackException.TYPE_RENDERER || format == null || e.rendererFormatSupport == C.FORMAT_HANDLED
                || !MimeTypes.isVideo(format.sampleMimeType)) {
            return null;
        }
        StringBuilder spec = new StringBuilder(videoCodec(format.sampleMimeType));
        if (format.width > 0 && format.height > 0) {
            if (spec.length() > 0) spec.append(" · ");
            spec.append(format.width).append('×').append(format.height);
        }
        int depth = bitDepth(format);
        if (depth > 0) {
            if (spec.length() > 0) spec.append(" · ");
            spec.append(depth).append("-bit");
        }
        return spec.length() == 0 ? "设备的解码器不支持这个视频" : "设备的解码器不支持这个视频（" + spec + "）";
    }

    /** The bit depth (such as 10); 0 when unknown. */
    static int bitDepth(Format format) {
        ColorInfo color = format.colorInfo;
        return color != null && color.isBitdepthValid() ? color.lumaBitdepth : 0;
    }
}
