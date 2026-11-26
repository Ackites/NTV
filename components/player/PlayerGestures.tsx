// The player gesture layer: over the video and below the controls (touches on the controls' empty spots land here).
// A tap shows or hides the controls, a double tap plays or pauses and a long press speeds up for as long as it is held;
// Locked, only a tap counts (showing the unlock button) and the other gestures do nothing. It only reports gestures while the playback page holds the state.
import { PanResponder, signal, View } from "nsh";

/** Moving more than this many points makes it a swipe, otherwise it is a tap or a long press. */
const SLOP = 12;

/** Holding still this long makes it a long press (ms). */
const LONG_PRESS_MS = 500;

/** Two taps no further apart than this make a double tap (ms). */
const DOUBLE_TAP_MS = 300;

/** The most seconds a full width horizontal swipe stands for. */
const SEEK_SPAN_MAX = 180;

type Mode = "none" | "seek" | "brightness" | "volume" | "boost";

export function PlayerGestures(props: {
  locked: boolean;
  /** This episode's duration (seconds); no seeking while it is 0. */
  duration: number;
  onTap: () => void;
  onDoubleTap: () => void;
  onBoost: (on: boolean) => void;
  /** Seeking: the seconds relative to where it started, with `done` on release. */
  onSeek: (delta: number, done: boolean) => void;
  /** A vertical swipe: the change relative to where it started (up positive, a full screen height being 1), with `done` on release. */
  onLevel: (kind: "brightness" | "volume", delta: number, done: boolean) => void;
}) {
  const size = signal({ width: 1, height: 1 });
  let mode: Mode = "none";
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTap = 0;

  /** The seconds of a horizontal swipe: a full width standing for the smaller of this episode's duration and the limit. */
  const seekDelta = (dx: number) => (dx / size().width) * Math.min(props.duration, SEEK_SPAN_MAX);
  const levelDelta = (dy: number) => -dy / size().height;

  const finish = (dx: number, dy: number, cancelled: boolean) => {
    clearTimeout(pressTimer);
    const m = mode;
    mode = "none";
    if (m === "boost") props.onBoost(false);
    else if (m === "seek") props.onSeek(cancelled ? 0 : seekDelta(dx), true);
    else if (m === "brightness" || m === "volume") props.onLevel(m, levelDelta(dy), true);
    else if (!cancelled) {
      const now = Date.now();
      if (now - lastTap < DOUBLE_TAP_MS && !props.locked) {
        lastTap = 0;
        props.onDoubleTap();
      } else {
        lastTap = now;
        props.onTap();
      }
    }
  };

  const pan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      mode = "none";
      clearTimeout(pressTimer);
      if (props.locked) return;
      pressTimer = setTimeout(() => {
        if (mode !== "none") return;
        mode = "boost";
        props.onBoost(true);
      }, LONG_PRESS_MS);
    },
    onPanResponderMove: (_, g) => {
      if (props.locked || mode === "boost") return;
      if (mode === "none") {
        if (Math.abs(g.dx) < SLOP && Math.abs(g.dy) < SLOP) return;
        clearTimeout(pressTimer);
        if (Math.abs(g.dx) > Math.abs(g.dy)) mode = props.duration > 0 ? "seek" : "none";
        else mode = g.x0 < size().width / 2 ? "brightness" : "volume";
        if (mode === "none") return;
      }
      if (mode === "seek") props.onSeek(seekDelta(g.dx), false);
      else props.onLevel(mode as "brightness" | "volume", levelDelta(g.dy), false);
    },
    onPanResponderRelease: (_, g) => finish(g.dx, g.dy, false),
    onPanResponderTerminate: (_, g) => finish(g.dx, g.dy, true),
  });

  return (
    <View
      accessibilityLabel="播放画面"
      class="absolute inset-0"
      onLayout={(e) => {
        size.set({ width: Math.max(1, e.bounds.size.width), height: Math.max(1, e.bounds.size.height) });
      }}
      {...pan.panHandlers}
    />
  );
}
