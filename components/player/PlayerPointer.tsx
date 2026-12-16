// Desktop pointer layer over the video surface (replaces touch PlayerGestures when FORM === "desktop").
// Interaction model follows desktop media players:
// - single click toggles play/pause (delayed by DOUBLE_CLICK_MS so double-click toggles fullscreen cleanly without stutter);
// - double click toggles fullscreen;
// - mouse wheel adjusts volume (up = louder, down = quieter);
// - mouse movement wakes controls and resets auto-hide;
// - hides the pointer cursor when controls auto-hide in fullscreen.
import { cleanup, type MouseEvent, type PressEvent, View, type WheelEvent } from "nsh";
import { t } from "../../lib/i18n";

/** Delay (ms) separating single-click play/pause from a double-click fullscreen toggle. */
export const DESKTOP_DOUBLE_CLICK_MS = 250;

/** Volume delta per mouse-wheel notch (5%). */
export const WHEEL_VOLUME_STEP = 0.05;

/** Computes the signed volume delta for a desktop wheel tick (up = louder, down = quieter). */
export function wheelVolumeDelta(deltaY: number, deltaMode: WheelEvent["deltaMode"]): number {
  if (Math.abs(deltaY) < 0.01) return 0;
  const steps = deltaMode === "lines" ? Math.max(1, Math.min(4, Math.round(Math.abs(deltaY)))) : 1;
  return (deltaY < 0 ? 1 : -1) * WHEEL_VOLUME_STEP * steps;
}

/** Minimum pointer movement (points) to count as user activity waking controls. */
const MOVE_THRESHOLD = 2;

export function PlayerPointer(props: {
  /** Hides the mouse cursor while controls are auto-hidden in fullscreen. */
  hideCursor: boolean;
  /** Suppresses click/wheel actions when an error overlay covers the video. */
  disabled?: boolean;
  onTogglePaused: () => void;
  onToggleFullscreen: () => void;
  /** Relative volume change (-1..1). */
  onVolume: (delta: number) => void;
  /** Called on pointer activity so controls wake and restart their auto-hide timer. */
  onActivity: () => void;
}) {
  let clickTimer: ReturnType<typeof setTimeout> | undefined;
  let lastX = Number.NaN;
  let lastY = Number.NaN;

  cleanup(() => {
    clearTimeout(clickTimer);
    clickTimer = undefined;
  });

  const handlePress = (_e: PressEvent) => {
    props.onActivity();
    if (props.disabled) return;

    // Only a second click arriving inside the active disambiguation window counts as a double-click;
    // relying on OS `clickCount >= 2` would misfire on triple-clicks or on a second click after the timer already fired.
    if (clickTimer !== undefined) {
      clearTimeout(clickTimer);
      clickTimer = undefined;
      props.onToggleFullscreen();
      return;
    }

    clickTimer = setTimeout(() => {
      clickTimer = undefined;
      props.onTogglePaused();
    }, DESKTOP_DOUBLE_CLICK_MS);
  };

  const handleMouseMove = (e: MouseEvent) => {
    const dx = Number.isNaN(lastX) ? MOVE_THRESHOLD : Math.abs(e.position.x - lastX);
    const dy = Number.isNaN(lastY) ? MOVE_THRESHOLD : Math.abs(e.position.y - lastY);
    if (dx < MOVE_THRESHOLD && dy < MOVE_THRESHOLD) return;
    lastX = e.position.x;
    lastY = e.position.y;
    props.onActivity();
  };

  const handleWheel = (e: WheelEvent) => {
    if (props.disabled) return;
    const delta = wheelVolumeDelta(e.delta.y, e.deltaMode);
    if (delta === 0) return;
    props.onActivity();
    props.onVolume(delta);
  };

  const handleMouseLeave = () => {
    lastX = Number.NaN;
    lastY = Number.NaN;
  };

  return (
    <View
      testID="player-pointer"
      accessibilityLabel={t("player.picture")}
      class="absolute inset-0"
      style={{ cursor: props.hideCursor ? "none" : "default" }}
      onPress={handlePress}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      onWheel={handleWheel}
    />
  );
}
