// The TSX declaration of the `ntv.player` native player component (ext/ntv-player, Media3 ExoPlayer on Android).
// The props match set_prop in ext/ntv-player/src/android.rs and the events match emit in NtvPlayerView.java.
// Commands: ref.command("seek", seconds), ref.command("selectTrack", { type, id }) (an empty subtitle id turns them off)
// and ref.command("brightness", 0 to 1, a negative value following the system again) plus ref.command("volume", 0 to 1).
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
}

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
}

export const VideoPlayer = nativeComponent<VideoPlayerProps, VideoPlayerEvents>("ntv.player", {
  props: ["src", "headers", "paused", "rate", "resizeMode"],
  events: ["loadStart", "load", "progress", "buffer", "error", "end", "tracks", "cues", "levels"],
});
