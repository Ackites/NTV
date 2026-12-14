// Interaction primitives: soft-keyboard tap-through, native press feedback, 48dp touch targets and tappable content blocks.
import { type JSX, Keyboard, reduceMotion, type ViewStyle } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { transition } from "./motion";

/** With the keyboard up a tap goes to the tappable control inside the scroll view as usual and only a tap on empty space dismisses the keyboard. */
export const TAP_THROUGH = "handled" as const;

/** Dismisses the keyboard (doing nothing while no input is being typed in). */
export function dismissKeyboard() {
  Keyboard.dismiss();
}

/** The transition of the press and the state color change: a snappy tap curve (see ui/motion). */
export const PRESS_TRANSITION: ViewStyle = transition("transform, background-color, border-color, opacity", "snap");

const EMPTY_STYLE: ViewStyle = {};
const SINK_STYLE: ViewStyle = { transform: [{ scale: 0.97 }] };

/** The pressed style (for `activeStyle`), shrinking to 97% and empty under reduced animation. Called in a binding to follow the system setting. */
export function pressSink(): ViewStyle {
  return reduceMotion() ? EMPTY_STYLE : SINK_STYLE;
}

/** The minimum side of a touch target (48dp on Android). */
const TOUCH_TARGET = 48;

/** The hitSlop needed to bring a control `height` points tall up to 48 points of tappable area. */
export function touchSlop(height: number): number {
  return Math.max(0, (TOUCH_TARGET - height) / 2);
}

/** A tappable content block (a poster card and the like) giving only press feedback and the screen reader role, with its look decided by its children. */
export function Pressable(props: {
  onPress: () => void;
  accessibilityLabel?: string;
  hitSlop?: number;
  children: JSX.Element;
  /** Only for the layout. */
  class?: string;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={props.hitSlop}
      onPress={() => {
        dismissKeyboard();
        props.onPress();
      }}
      class={`active:opacity-80 ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      {props.children}
    </BaseButton>
  );
}
