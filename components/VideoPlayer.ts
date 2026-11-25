// The TSX declaration of the `ntv.player` native player component (ext/ntv-player, Media3 ExoPlayer on Android).
// The props match set_prop in ext/ntv-player/src/android.rs and the events match emit in NtvPlayerView.java.
import { nativeComponent } from "nsh";

export interface VideoPlayerProps {
  src: string;
  headers?: Record<string, string>;
  /** false by default: autoplay once loaded. */
  paused?: boolean;
}

export interface VideoPlayerEvents {
  loadStart: Record<string, never>;
  load: { duration: number; size: { width: number; height: number } };
  progress: { currentTime: number; duration: number };
  buffer: { isBuffering: boolean };
  /** code: ExoPlayer's error code name (such as ERROR_CODE_IO_BAD_HTTP_STATUS); status: the HTTP status code, when there is one. */
  error: { message: string; code?: string; status?: number };
  end: Record<string, never>;
}

export const VideoPlayer = nativeComponent<VideoPlayerProps, VideoPlayerEvents>("ntv.player", {
  props: ["src", "headers", "paused"],
  events: ["loadStart", "load", "progress", "buffer", "error", "end"],
});
