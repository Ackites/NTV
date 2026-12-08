// An expandable search box (at the top of a tablet's home page): collapsed it is a glass capsule (a magnifier and "搜索") that expands in place into a long input with the keyboard up on a tap.
//
// - The input is always there (the capsule is not swapped for one): tapping the capsule taps the input itself, which calls `onExpand` when focused, and the caller holds whether it is expanded.
// - The width change uses a native layout animation (`ViewRef.animateLayout`): the capsule's box springs open and closed and the siblings it pushes (the buttons on the right) move with it
//   without a frame in JS, landing at once where the system asks for reduced animation.
// - Collapsing (`expanded` becoming false) takes the focus from the input and dismisses the keyboard.
import { effect, type InputRef, reduceMotion, untracked, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { IconButton } from "./button";
import { GlassBackdrop } from "./glass";
import { Icon } from "./icon";
import { SPRING } from "./motion";
import { t } from "../lib/i18n";

/** The spring of expanding and collapsing a small box: slightly bouncy, settling in about 0.35 seconds (ui/motion). */
const EXPAND = { type: "spring", ...SPRING.box } as const;

export function SearchField(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Expanded it fills the rest of its row and collapsed it is a capsule of fixed width. */
  expanded: boolean;
  /** The user tapped the collapsed capsule (the input got the focus). */
  onExpand: () => void;
  /** The text on the capsule while collapsed. */
  label: string;
  /** The placeholder once expanded. */
  placeholder: string;
  accessibilityLabel?: string;
}) {
  let frame: ViewRef | undefined;
  let input: InputRef | undefined;
  let first = true;
  // The expanded state changed: this round's layout change is animated (committed in the same round) and collapsing gives up the focus
  effect(() => {
    const expanded = props.expanded;
    if (first) {
      first = false;
      return;
    }
    untracked(() => {
      if (!reduceMotion()) frame?.animateLayout(EXPAND);
      if (!expanded) input?.blur();
    });
  });
  return (
    <View
      ref={(node) => (frame = node)}
      class="h-11 justify-center rounded-full"
      classList={{ "w-36": !props.expanded, "flex-1": props.expanded }}
    >
      <GlassBackdrop />
      <Input
        ref={(node) => (input = node)}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit()}
        onFocus={() => {
          if (!props.expanded) props.onExpand();
        }}
        placeholder={props.expanded ? props.placeholder : props.label}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        returnKeyType="search"
        autoCorrect={false}
        class="h-11 rounded-full bg-transparent pl-11 text-[17px] text-foreground caret-highlight placeholder:text-muted-foreground"
        classList={{ "pr-11": props.expanded && !!props.value, "pr-4": !(props.expanded && !!props.value) }}
      />
      <View class="absolute inset-y-0 left-4 justify-center" style={{ pointerEvents: "none" }}>
        <Icon name="search" size="sm" tone="muted" />
      </View>
      <If when={props.expanded && props.value}>
        <View class="absolute inset-y-0 right-1 justify-center">
          <IconButton icon="close" label={t("common.clear")} size="sm" onPress={() => props.onChange("")} />
        </View>
      </If>
    </View>
  );
}
