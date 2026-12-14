// Interaction primitives: press motion, keyboard dismissal, hit slop for touch targets, and the Pressable wrapper for artwork/cards.
import { Keyboard, type JSX, reduceMotion, type ViewStyle } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FORM } from "./layout";
import { transition } from "./motion";

/** Passed to scrollable lists so a tap on a card or row runs immediately without first needing a tap to dismiss the keyboard. */
export const TAP_THROUGH = "handled" as const;

/** Dismisses the software keyboard (no-op on desktops). */
export function dismissKeyboard() {
  Keyboard.dismiss();
}

/** Smooth transition for press wash, hover wash, border, and press sink scale. */
export const PRESS_TRANSITION: ViewStyle = transition("transform, background-color, border-color, opacity", "snap");

/** Minimum tappable size (points) on touch devices (Android 48dp / iOS 44pt). */
const TOUCH_TARGET = 48;

/** Subtle scale down on press, disabled when the system requests reduced motion. */
export function pressSink(): ViewStyle {
  return reduceMotion() ? {} : { transform: [{ scale: 0.97 }] };
}

/** Extra hit slop bringing a control up to 48pt on touch devices; 0 on desktop pointer targets. */
export function touchSlop(height: number): number {
  if (FORM === "desktop") return 0;
  return Math.max(0, (TOUCH_TARGET - height) / 2);
}

/** A pressable content block (poster card, backdrop tile, text action) with hover, focus ring, press feedback, and accessible role. */
export function Pressable(props: {
  onPress: () => void;
  accessibilityLabel?: string;
  hitSlop?: number;
  children: JSX.Element;
  /** Layout classes only. */
  class?: string;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={FORM === "desktop" ? undefined : props.hitSlop}
      onPress={() => {
        dismissKeyboard();
        props.onPress();
      }}
      class={`rounded-(--radius) hover:opacity-90 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      {props.children}
    </BaseButton>
  );
}
