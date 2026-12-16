// Interaction primitives: restrained 150ms tactile transitions, keyboard dismissal, hit slop for touch targets, and the Pressable wrapper for artwork/cards.
// Desktop applies smooth tonal transitions (honoring `reduceMotion()`) without touch press-sink scale; phone and tablet retain full touch feedback.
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

const PRESS_STYLE: ViewStyle = transition("transform, background-color, border-color, opacity", "snap");
const NO_TRANSITION: ViewStyle = {};

/** Smooth 150ms tactile transition for hover, active, focus, border, and opacity shifts; instant under `reduceMotion()`. */
export function pressTransition(): ViewStyle {
  return reduceMotion() ? NO_TRANSITION : PRESS_STYLE;
}

/** Minimum tappable size (points) on touch devices (Android 48dp / iOS 44pt). */
const TOUCH_TARGET = 48;

/** Subtle scale down on touch press; disabled on desktop and when the system requests reduced motion. */
export function pressSink(): ViewStyle {
  return FORM === "desktop" || reduceMotion() ? NO_TRANSITION : { transform: [{ scale: 0.97 }] };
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
  testID?: string;
  hitSlop?: number;
  children: JSX.Element;
  /** Layout classes only. */
  class?: string;
}) {
  const desktop = FORM === "desktop";
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={desktop ? undefined : props.hitSlop}
      onPress={() => {
        dismissKeyboard();
        props.onPress();
      }}
      class={`rounded-(--radius) hover:opacity-90 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring ${props.class ?? ""}`}
      style={pressTransition()}
      activeStyle={pressSink()}
    >
      {props.children}
    </BaseButton>
  );
}
