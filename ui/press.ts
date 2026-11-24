// Press feedback: a pressed control shrinks a little and eases back, all done natively without waiting for JS, and it does not shrink where the system asks for reduced animation.
import { reduceMotion, type ViewStyle } from "nsh";

/** The transition of the press and the state color change: 150 ms, ease-out. */
export const PRESS_TRANSITION: ViewStyle = {
  transitionProperty: "transform, background-color, border-color, opacity",
  transitionDuration: 150,
  transitionTimingFunction: "ease-out",
};

/** The pressed style (for `activeStyle`), shrinking to 97% and empty under reduced animation. It is called in a binding to follow the system setting. */
export function pressSink(): ViewStyle {
  return reduceMotion() ? {} : { transform: [{ scale: 0.97 }] };
}

/** The minimum side of a touch target (48dp on Android). */
const TOUCH_TARGET = 48;

/** The hitSlop needed to bring a control `height` points tall up to 48 points of tappable area. */
export function touchSlop(height: number): number {
  return Math.max(0, (TOUCH_TARGET - height) / 2);
}
