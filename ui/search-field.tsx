// Search input shared by TabletHome (expandable frosted-glass capsule) and DesktopTitleBar
// (borderless title-bar input anchored on the left, expanding smoothly from 200px to 300px on focus/input via spring layout animation with instant inline clear button and Ctrl+F / Ctrl+K focus; focus shows as a fill tone shift, never a ring).
import { effect, type InputRef, reduceMotion, untracked, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { t } from "../lib/i18n";
import { IconButton } from "./button";
import { glassSurfaceClass, glassSurfaceStyle } from "./glass";
import { Icon } from "./icon";
import { pressTransition } from "./interaction";
import { FORM } from "./layout";
import { SPRING } from "./motion";

/** The spring of expanding and collapsing a small box: slightly bouncy, settling in about 0.35 seconds (ui/motion). */
const EXPAND = { type: "spring", ...SPRING.box } as const;

export function SearchField(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Optional inline clear handler (defaults to `onChange("")`); on desktop also exits active Search cleanly. */
  onClear?: () => void;
  /** Expands width smoothly via spring layout animation (`200px ↔ 300px` on desktop; `144px ↔ flex-1` on tablet). */
  expanded: boolean;
  /** The user focused or tapped the field. */
  onExpand: () => void;
  /** Optional blur notification (used by desktop Escape handling). */
  onBlur?: () => void;
  /** The text on the capsule while collapsed (tablet). */
  label: string;
  /** The placeholder text. */
  placeholder: string;
  accessibilityLabel?: string;
  /** Optional ref receiving the underlying `InputRef` (used by desktop Ctrl+F / Ctrl+K shortcuts). */
  inputRef?: (node: InputRef) => void;
}) {
  const desktop = FORM === "desktop";
  let frame: ViewRef | undefined;
  let input: InputRef | undefined;
  let first = true;

  effect(() => {
    const expanded = props.expanded;
    if (first) {
      first = false;
      return;
    }
    untracked(() => {
      if (!reduceMotion()) frame?.animateLayout(EXPAND);
      if (!desktop && !expanded) input?.blur();
    });
  });

  const showClear = () => (desktop ? !!props.value : props.expanded && !!props.value);

  return (
    <View
      ref={(node) => (frame = node)}
      class={
        desktop
          ? // Borderless 36pt capsule (4pt vertical breathing room inside 44pt top bar): expands 200px -> 300px on focus/input, with smooth fill tone steps.
            "h-9 justify-center rounded-full bg-input/80 hover:bg-input focus-within:bg-accent"
          : `h-11 justify-center rounded-full ${glassSurfaceClass()}`
      }
      classList={{
        "w-[200px]": desktop && !props.expanded,
        "w-[300px]": desktop && props.expanded,
        "w-36": !desktop && !props.expanded,
        "flex-1": !desktop && props.expanded,
      }}
      style={desktop ? pressTransition() : glassSurfaceStyle({ interactive: true })}
    >
      <Input
        ref={(node) => {
          input = node;
          props.inputRef?.(node);
        }}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit()}
        onFocus={() => {
          if (desktop || !props.expanded) props.onExpand();
        }}
        onBlur={() => props.onBlur?.()}
        placeholder={desktop || props.expanded ? props.placeholder : props.label}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        returnKeyType="search"
        autoCorrect={false}
        class={
          desktop
            ? "h-9 rounded-full bg-transparent pl-10 text-[14px] text-foreground caret-highlight placeholder:text-muted-foreground"
            : "h-11 rounded-full bg-transparent pl-11 text-[17px] text-foreground caret-highlight placeholder:text-muted-foreground"
        }
        classList={{
          "pr-10": desktop && showClear(),
          "pr-3": desktop && !showClear(),
          "pr-11": !desktop && showClear(),
          "pr-4": !desktop && !showClear(),
        }}
      />
      <View class={`absolute inset-y-0 ${desktop ? "left-3" : "left-4"} justify-center`} style={{ pointerEvents: "none" }}>
        <Icon name="search" size="sm" tone="muted" />
      </View>
      <If when={showClear()}>
        <View class="absolute inset-y-0 right-0.5 justify-center">
          <IconButton
            icon="close"
            label={t("common.clear")}
            size="sm"
            onPress={() => (props.onClear ? props.onClear() : props.onChange(""))}
          />
        </View>
      </If>
    </View>
  );
}
