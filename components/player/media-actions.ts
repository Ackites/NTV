// Actions on the notification bar, the lock screen and the headphone buttons (the player's media events) reach the playback page, changing the local player for local playback and controlling the TV while casting.
// The playback page provides a MediaTarget depending on whether it is casting and this only turns an action into a call on it (with seeks kept within this episode).
import type { MediaAction } from "../VideoPlayer";

/** What the actions apply to: the local player or the TV. */
export interface MediaTarget {
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  /** The current position and the duration (seconds), 0 while the duration is unknown. */
  position(): number;
  duration(): number;
  hasNext(): boolean;
  next(): void;
}

export function applyMediaAction(e: MediaAction, target: MediaTarget) {
  switch (e.action) {
    case "play":
      target.play();
      break;
    case "pause":
      target.pause();
      break;
    case "seek":
      target.seek(clamp(e.position, target.duration()));
      break;
    case "skip":
      // No seek while the duration is unknown (nothing loaded yet)
      if (target.duration() > 0) target.seek(clamp(target.position() + e.delta, target.duration()));
      break;
    case "next":
      if (target.hasNext()) target.next();
      break;
  }
}

/** Kept within [0, duration] and, while the duration is unknown, only kept from going below 0. */
function clamp(seconds: number, duration: number) {
  const s = Math.max(seconds, 0);
  return duration > 0 ? Math.min(s, duration) : s;
}
