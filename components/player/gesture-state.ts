// The playback page's gesture state: the relative changes PlayerGestures reports become target values (position, brightness, volume) that drive the player and the hint (GestureHud).
// The starting point is taken once as the gesture starts: a seek from the current position and a brightness or volume change from what the player last reported. Keyboard volume changes go through here too (with the same hint).
import { signal } from "nsh";
import type { Hud } from "./GestureHud";

/** How long (ms) the hint stays after a gesture ends. */
const HUD_LINGER = 600;

export function gestureState(deps: {
  time: () => number;
  duration: () => number;
  /** The brightness and volume the player last reported (0 to 1). */
  levels: () => { brightness: number; volume: number };
  /** The preview position while dragging (the progress bar following it), null once done. */
  preview: (seconds: number | null) => void;
  /** Released: seek here. */
  commitSeek: (seconds: number) => void;
  setLevel: (kind: "brightness" | "volume", value: number) => void;
}) {
  const hud = signal<Hud | null>(null);
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let seekBase: number | null = null;
  let levelBase: number | null = null;

  const show = (next: Hud) => {
    clearTimeout(hideTimer);
    hud.set(next);
  };
  const linger = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => hud.set(null), HUD_LINGER);
  };
  const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);

  return {
    hud: () => hud(),
    /** Seeking: delta seconds relative to the start, seeking on release (a delta of 0 counting as a cancel). */
    seek(delta: number, done: boolean) {
      if (seekBase === null) seekBase = deps.time();
      const duration = deps.duration();
      const target = clamp(seekBase + delta, duration);
      show({ kind: "seek", target, delta: target - seekBase, duration });
      if (!done) {
        deps.preview(target);
        return;
      }
      seekBase = null;
      deps.preview(null);
      if (delta !== 0) deps.commitSeek(target);
      linger();
    },
    /** Brightness and volume: delta relative to the start (a full screen height being 1). */
    level(kind: "brightness" | "volume", delta: number, done: boolean) {
      if (levelBase === null) levelBase = deps.levels()[kind];
      const value = clamp(levelBase + delta, 1);
      deps.setLevel(kind, value);
      show({ kind, value });
      if (done) {
        levelBase = null;
        linger();
      }
    },
    /** One keyboard (↑ / ↓) step: delta added to what the player last reported, with the hint going away shortly. */
    nudge(kind: "brightness" | "volume", delta: number) {
      const value = clamp(deps.levels()[kind] + delta, 1);
      deps.setLevel(kind, value);
      show({ kind, value });
      linger();
    },
    /** The long press speed up hint. */
    boost(rate: number | null) {
      if (rate === null) linger();
      else show({ kind: "boost", rate });
    },
    dispose() {
      clearTimeout(hideTimer);
    },
  };
}
