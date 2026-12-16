// The TSX declaration of the `ntv.player` native player component (ext/ntv-player, unified LGPL libmpv on Android).
// The props match set_prop in ext/ntv-player/src/android.rs and the events match emit in NtvPlayerView.java.
// media is this episode (URL, headers, transfer settings): the same key with only a new URL or headers is a renewal, where the player does not reload but carries on;
// an expired range transfer link sends expired and the playback page resolves a new URL and hands back media with the same key.
// Commands: ref.command("seek", seconds), ref.command("selectTrack", { type, id }) (type is "audio" | "text" | "secondary-text" | "video"; an empty subtitle id turns that slot off),
// ref.command("addSubtitles", subtitles) (dynamically appends external subtitles without reloading playback),
// ref.command("captureCover", { key }) (captures the current video frame into persistent cover storage under `key` and emits `onCoverCaptured`),
// and ref.command("brightness", 0 to 1, a negative value following the system again) plus ref.command("volume", 0 to 1).
// Background playback: a session hooks up the system media session and foreground service (the media notification, lock screen control and playback in the background with the screen off);
// actions on the notification and the headphone buttons, and the system stopping it (another app making a sound, headphones unplugged) all come back as media events for the playback page to carry out.
// Subtitles are drawn natively (bitmap subtitles, the source's styling) and TSX only gives the height to keep clear (subtitleInset).
import { nativeComponent } from "nsh";
import type { CastState, PlayMedia } from "ntv-player";
import type { AudioPassthrough, DecoderMode, Quality, ResizeMode, TrackPrefs } from "../store/player-prefs";

export interface VideoPlayerProps {
  /** This episode; null stops it. */
  media: PlayMedia | null;
  /** false by default: autoplay once loaded. */
  paused?: boolean;
  /** The playback speed, 1 by default, kept across episodes. */
  rate?: number;
  resizeMode?: ResizeMode;
  /** Video decoding mode: "auto" (hardware with software fallback, default) or "software" (forced CPU decode). */
  decoderMode?: DecoderMode;
  /** The height (points) subtitles keep clear of the component's bottom edge, making room for the progress bar while the controls show; 0 by default, no avoidance. */
  subtitleInset?: number;
  /** The subtitle and audio delay (seconds, positive meaning later, ±10); 0 by default, kept across episodes. */
  subtitleDelay?: number;
  audioDelay?: number;
  /** The quality preference (when the source has several levels); auto by default, kept across episodes. */
  quality?: Quality;
  /** The font size multiplier and background of text subtitles (bitmap subtitles and ASS are unaffected). */
  subtitleStyle?: { scale: number; box: boolean };
  /** Language auto-selection preferences for audio, primary subtitle, and secondary subtitle tracks. */
  trackPrefs?: TrackPrefs;
  /** Enables dynamic range compression (`dynaudnorm`) for night-mode audio leveling; false by default. */
  audioNightMode?: boolean;
  /** Audio bitstream passthrough preference (`off` / `auto` / `custom` with selected codecs). */
  audioPassthrough?: AudioPassthrough;
  /** The now-playing information (shown in the media notification and on the lock screen); null means none, so the notification goes away and there is no background playback. */
  session?: PlaybackInfo | null;
  /** The casting TV's state, shown in the notification and on the lock screen and controlling the TV; null for local playback. */
  cast?: CastInfo | null;
}

export interface PlaybackInfo {
  title: string;
  /** The line · the episode name. */
  subtitle: string;
  hasNext: boolean;
}

export interface CastInfo {
  state: CastState;
  position: number;
  duration: number;
  deviceName: string;
  speed?: number;
}

/** The actions of the notification, the lock screen and the headphone buttons: play, pause, seek (to second position), skip (by delta seconds either way) and next (the next episode). */
export type MediaAction =
  | { action: "play" }
  | { action: "pause" }
  | { action: "seek"; position: number }
  | { action: "skip"; delta: number }
  | { action: "next" };

/** Target track slot for `ref.command("selectTrack", { type, id })`. */
export type TrackSelectKind = "audio" | "text" | "secondary-text" | "video";

/** Arguments passed to `ref.command("selectTrack", args)`. */
export interface SelectTrackArgs {
  type: TrackSelectKind;
  id: string;
}

/** Arguments passed to `ref.command("captureCover", args)` to persist the current video frame as a cover. */
export interface CaptureCoverArgs {
  key: string;
}

/** Result emitted by `onCoverCaptured` after a `captureCover` command finishes. */
export interface CoverCapturedEvent {
  key: string;
  ok: boolean;
  error?: string;
}

/** One audio track or subtitle: the id is only valid within this episode. */
export interface Track {
  id: string;
  label: string;
  selected: boolean;
  /** Whether this subtitle track supports secondary dual-subtitle rendering (`secondary-sid`, text-only in mpv). */
  secondarySupported?: boolean;
  /** Whether this subtitle track is currently active in the secondary slot (`secondary-sid`). */
  secondarySelected?: boolean;
}

/** Classification for container chapters recognized as opening/intro or ending/outro segments. */
export type ChapterKind = "intro" | "outro";

/** One chapter marker parsed from container metadata (`chapter-list`), sorted ascending by `time`. */
export interface Chapter {
  /** Chapter title when provided by the container. */
  title?: string;
  /** Start timestamp in seconds (>= 0). */
  time: number;
  /** Optional intro/outro classification when the title matches standard OP/ED markers. */
  kind?: ChapterKind;
}

/** The video information (the "info" in the playback settings): an unknown number is 0 and an unknown text an empty string. */
export interface StreamInfo {
  video: {
    width: number;
    height: number;
    frameRate: number;
    codec: string;
    /** SDR, HDR10, HLG and Dolby Vision (possibly with its profile, such as "杜比视界 P8"). */
    range: string;
    bitDepth: number;
    /** Bits per second. */
    bitrate: number;
    decoder: string;
  } | null;
  audio: {
    codec: string;
    channels: string;
    sampleRate: number;
    bitrate: number;
    decoder: string;
    /** Whether libmpv is actively outputting an IEC 61937 bitstream passthrough stream (`spdif-*`). */
    passthrough?: boolean;
  } | null;
  droppedFrames: number;
  /** The HDR the screen supports (Dolby Vision, HDR10, HLG, HDR10+); empty when none. */
  displayHdr: string[];
  /** HDMI/digital passthrough codecs detected on the host (e.g. `["AC-3", "E-AC-3", "DTS"]`); empty when unavailable/unprobed. */
  audioPassthroughCapabilities?: string[];
}

/** OpenSubtitles 64-bit hash of the current seekable single-file stream (first 64 KiB + last 64 KiB + byte length). */
export interface VideoHash {
  /** 16-character lowercase hexadecimal OpenSubtitles hash. */
  hash: string;
  /** Exact file length in bytes. */
  size: number;
}

export interface VideoPlayerEvents {
  loadStart: Record<string, never>;
  load: { duration: number; size: { width: number; height: number } };
  progress: { currentTime: number; duration: number };
  buffer: { isBuffering: boolean };
  /** code: normalized playback error code (such as ERROR_CODE_IO_BAD_HTTP_STATUS); status: the HTTP status code, when there is one. */
  /** `reason`: a reason the player can show the user directly (an SMB login failure, say), sometimes preferred for display. */
  error: { message: string; code?: string; status?: number; reason?: string };
  end: Record<string, never>;
  /** A track change (after loading or switching): the audio and subtitle lists, with textOff/secondaryTextOff for each subtitle slot, and video holding the selectable heights (highest first, empty with a single level). */
  tracks: { audio: Track[]; text: Track[]; textOff: boolean; secondaryTextOff: boolean; video: number[] };
  /** Video chapter markers parsed from container metadata (`chapter-list`), cleared to empty on new episode load or stop. */
  chapters: { chapters: Chapter[] };
  /** The formats playing, the decoders, the dropped frames and the screen's HDR capabilities, reported on change (an empty one comes first after a new episode). */
  info: StreamInfo;
  /** The current brightness and volume (0 to 1), reported on creation and after every adjustment. */
  levels: { brightness: number; volume: number };
  media: MediaAction;
  /** An expired link (of a renewable range transfer): resolve a new URL and hand back media with the same key. */
  expired: Record<string, never>;
  /** OpenSubtitles 64-bit media hash emitted asynchronously once a seekable single-file stream opens. */
  videoHash: VideoHash;
  /** Result of a `captureCover` command saving the active video frame to persistent cover storage. */
  coverCaptured: CoverCapturedEvent;
}

export const VideoPlayer = nativeComponent<VideoPlayerProps, VideoPlayerEvents>("ntv.player", {
  props: [
    "media",
    "paused",
    "rate",
    "resizeMode",
    "decoderMode",
    "subtitleInset",
    "subtitleDelay",
    "audioDelay",
    "quality",
    "subtitleStyle",
    "trackPrefs",
    "audioNightMode",
    "audioPassthrough",
    "session",
    "cast",
  ],
  events: [
    "loadStart",
    "load",
    "progress",
    "buffer",
    "error",
    "end",
    "tracks",
    "chapters",
    "info",
    "levels",
    "media",
    "expired",
    "videoHash",
    "coverCaptured",
  ],
});
