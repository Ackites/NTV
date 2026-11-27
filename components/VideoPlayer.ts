// The TSX declaration of the `ntv.player` native player component (ext/ntv-player, Media3 ExoPlayer on Android).
// The props match set_prop in ext/ntv-player/src/android.rs and the events match emit in NtvPlayerView.java.
// Commands: ref.command("seek", seconds), ref.command("selectTrack", { type, id }) (an empty subtitle id turns them off)
// and ref.command("brightness", 0 to 1, a negative value following the system again) plus ref.command("volume", 0 to 1).
// Background playback: a session hooks up the system media session and foreground service (the media notification, lock screen control and playback in the background with the screen off);
// actions on the notification and the headphone buttons, and the system stopping it (another app making a sound, headphones unplugged) all come back as media events for the playback page to carry out.
import { nativeComponent } from "nsh";

/** The aspect: fit shows the whole picture, fill covers and crops and 16:9 / 4:3 show it whole in that ratio. */
export type ResizeMode = "fit" | "fill" | "16:9" | "4:3";

export interface VideoPlayerProps {
  src: string;
  headers?: Record<string, string>;
  /** false by default: autoplay once loaded. */
  paused?: boolean;
  /** The playback speed, 1 by default, kept across episodes. */
  rate?: number;
  resizeMode?: ResizeMode;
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
  /** connecting, loading, playing, paused, stopped, error. */
  state: string;
  position: number;
  duration: number;
  deviceName: string;
}

/** The actions of the notification, the lock screen and the headphone buttons: play, pause, seek (to second position), skip (by delta seconds either way) and next (the next episode). */
export type MediaAction =
  | { action: "play" }
  | { action: "pause" }
  | { action: "seek"; position: number }
  | { action: "skip"; delta: number }
  | { action: "next" };

/** One audio track or subtitle: the id is only valid within this episode. */
export interface Track {
  id: string;
  label: string;
  selected: boolean;
}

export interface VideoPlayerEvents {
  loadStart: Record<string, never>;
  load: { duration: number; size: { width: number; height: number } };
  progress: { currentTime: number; duration: number };
  buffer: { isBuffering: boolean };
  /** code: ExoPlayer's error code name (such as ERROR_CODE_IO_BAD_HTTP_STATUS); status: the HTTP status code, when there is one. */
  error: { message: string; code?: string; status?: number };
  end: Record<string, never>;
  tracks: { audio: Track[]; text: Track[]; textOff: boolean };
  cues: { text: string };
  /** The current brightness and volume (0 to 1), reported on creation and after every adjustment. */
  levels: { brightness: number; volume: number };
  media: MediaAction;
}

export const VideoPlayer = nativeComponent<VideoPlayerProps, VideoPlayerEvents>("ntv.player", {
  props: ["src", "headers", "paused", "rate", "resizeMode", "session", "cast"],
  events: ["loadStart", "load", "progress", "buffer", "error", "end", "tracks", "cues", "levels", "media"],
});
