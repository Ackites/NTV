// A tappable content block (a poster card and the like) giving only the press feedback and the screen reader role, with its look decided by its children.
import type { JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { PRESS_TRANSITION, pressSink } from "./press";

export function Pressable(props: {
  onPress: () => void;
  accessibilityLabel?: string;
  children: JSX.Element;
  /** Only for the layout. */
  class?: string;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.accessibilityLabel}
      onPress={() => props.onPress()}
      class={`active:opacity-80 ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      {props.children}
    </BaseButton>
  );
}
