// Expandable search box shared by TabletHome (floating frosted-glass capsule) and DesktopShell
// (compact title-bar input supporting programmatic focus via `inputRef` for Ctrl+F / Ctrl+K).
import { effect, type InputRef, reduceMotion, untracked, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { t } from "../lib/i18n";
import { IconButton } from "./button";
import { GlassBackdrop } from "./glass";
import { Icon } from "./icon";
import { FORM } from "./layout";
import { SPRING } from "./motion";

/** The spring of expanding and collapsing a small box: slightly bouncy, settling in about 0.35 seconds (ui/motion). */
const EXPAND = { type: "spring", ...SPRING.box } as const;

export function SearchField(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Expanded it fills the rest of its row and collapsed it is a capsule of fixed width. */
  expanded: boolean;
  /** The user focused or tapped the collapsed field. */
  onExpand: () => void;
  /** The text on the capsule while collapsed. */
  label: string;
  /** The placeholder once expanded. */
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
      if (!desktop && !reduceMotion()) frame?.animateLayout(EXPAND);
      if (!expanded) input?.blur();
    });
  });

  return (
    <View
      ref={(node) => (frame = node)}
      class={
        desktop
          ? "h-8 justify-center rounded-full border border-border bg-input/80 hover:bg-input focus-within:border-ring"
          : "h-11 justify-center rounded-full"
      }
      classList={{
        "w-64": desktop && !props.expanded,
        "w-36": !desktop && !props.expanded,
        "flex-1": props.expanded,
      }}
    >
      <If when={!desktop}>
        <GlassBackdrop />
      </If>
      <Input
        ref={(node) => {
          input = node;
          props.inputRef?.(node);
        }}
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
        class={
          desktop
            ? "h-8 rounded-full bg-transparent pl-9 text-[14px] text-foreground caret-highlight placeholder:text-muted-foreground"
            : "h-11 rounded-full bg-transparent pl-11 text-[17px] text-foreground caret-highlight placeholder:text-muted-foreground"
        }
        classList={{
          "pr-9": desktop && props.expanded && !!props.value,
          "pr-3": desktop && !(props.expanded && !!props.value),
          "pr-11": !desktop && props.expanded && !!props.value,
          "pr-4": !desktop && !(props.expanded && !!props.value),
        }}
      />
      <View class={`absolute inset-y-0 ${desktop ? "left-3" : "left-4"} justify-center`} style={{ pointerEvents: "none" }}>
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
