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
  let nudgeSeekBase: number | null = null;
  let lastSeekSec = Number.NaN;
  let lastSeekDeltaSec = Number.NaN;
  let levelBase: number | null = null;
  let lastLevelKind: "brightness" | "volume" | null = null;
  let lastLevelPct = -1;

  const show = (next: Hud) => {
    clearTimeout(hideTimer);
    if (next.kind !== "seek") nudgeSeekBase = null;
    hud.set(next);
  };
  const linger = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      nudgeSeekBase = null;
      hud.set(null);
    }, HUD_LINGER);
  };
  const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);

  return {
    hud: () => hud(),
    /** Seeking: delta seconds relative to the start, seeking on release (a delta of 0 counting as a cancel). */
    seek(delta: number, done: boolean) {
      if (seekBase === null) seekBase = deps.time();
      const duration = deps.duration();
      const target = clamp(seekBase + delta, duration);
      const actualDelta = target - seekBase;
      const targetSec = Math.floor(target);
      const deltaSec = Math.trunc(actualDelta);
      // Quantize drag previews and HUD updates to whole seconds (matching GestureHud's integer display).
      if (done || targetSec !== lastSeekSec || deltaSec !== lastSeekDeltaSec) {
        lastSeekSec = targetSec;
        lastSeekDeltaSec = deltaSec;
        show({ kind: "seek", target, delta: actualDelta, duration });
        if (!done) deps.preview(target);
      }
      if (!done) return;
      seekBase = null;
      lastSeekSec = Number.NaN;
      lastSeekDeltaSec = Number.NaN;
      deps.preview(null);
      if (delta !== 0) deps.commitSeek(target);
      linger();
    },
    /** Brightness and volume: delta relative to the start (a full screen height being 1). */
    level(kind: "brightness" | "volume", delta: number, done: boolean) {
      if (levelBase === null) levelBase = deps.levels()[kind];
      const pct = Math.round(clamp(levelBase + delta, 1) * 100);
      // Quantize to 1% integer steps to eliminate redundant native Binder IPCs and HUD redraws during drags.
      if (kind !== lastLevelKind || pct !== lastLevelPct) {
        lastLevelKind = kind;
        lastLevelPct = pct;
        const value = pct / 100;
        deps.setLevel(kind, value);
        show({ kind, value });
      }
      if (done) {
        levelBase = null;
        lastLevelKind = null;
        lastLevelPct = -1;
        linger();
      }
    },
    /** One keyboard (↑ / ↓) step: delta added to what the player last reported, with the hint going away shortly. */
    nudge(kind: "brightness" | "volume", delta: number) {
      const value = Math.round(clamp(deps.levels()[kind] + delta, 1) * 100) / 100;
      deps.setLevel(kind, value);
      show({ kind, value });
      linger();
    },
    /** One remote/keyboard seek step (Android TV hidden-controls D-pad Left/Right): accumulates delta across rapid presses. */
    nudgeSeek(from: number, target: number, duration: number) {
      if (nudgeSeekBase === null) nudgeSeekBase = from;
      show({ kind: "seek", target, delta: target - nudgeSeekBase, duration });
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
