// Press feedback: a pressed control shrinks a little and eases back, all done natively without waiting for JS, and it does not shrink where the system asks for reduced animation.
import { reduceMotion, type ViewStyle } from "nsh";
import { transition } from "./motion";

/** The transition of the press and the state color change: a snappy tap curve (see ui/motion). */
export const PRESS_TRANSITION: ViewStyle = transition("transform, background-color, border-color, opacity", "snap");

/** The pressed style (for `activeStyle`), shrinking to 97% and empty under reduced animation. It is called in a binding to follow the system setting. */
const EMPTY_STYLE: ViewStyle = {};
const SINK_STYLE: ViewStyle = { transform: [{ scale: 0.97 }] };

export function pressSink(): ViewStyle {
  return reduceMotion() ? EMPTY_STYLE : SINK_STYLE;
}

/** The minimum side of a touch target (48dp on Android). */
const TOUCH_TARGET = 48;

/** The hitSlop needed to bring a control `height` points tall up to 48 points of tappable area. */
export function touchSlop(height: number): number {
  return Math.max(0, (TOUCH_TARGET - height) / 2);
}
