// Buttons, icon buttons and choice chips (always capsule shaped, a primary button being black text on light grey and one floating over a picture using frosted glass).
// The caller gives only the semantics (variant, size, state) and the content while `class` only serves the layout (width, flex, margins, alignment).
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { GlassBackdrop, GlassTint } from "./glass";
import { Icon, type IconName, type IconSize, type IconTone } from "./icon";
import { dismissKeyboard, PRESS_TRANSITION, pressSink, touchSlop } from "./interaction";
import { pending } from "./pending";
import { Spinner, type SpinnerTone } from "./spinner";
import { TABULAR } from "./typography";

/**
 * primary is the screen's single main action (play, continue playing) and secondary an ordinary one;
 * glass is an action over a picture and video one over the video (looking like glass without sampling behind it, see GlassTint);
 * ghost is a quiet inline action, toolbar a tinted navigation command and danger a destructive one.
 */
export type ButtonVariant = "primary" | "secondary" | "glass" | "video" | "ghost" | "toolbar" | "danger";

/** glass is a round button over a picture (back), video one over the video (the player controls, see GlassTint), scrim one over a dark full-screen scrim, secondary has a dark grey background and ghost a transparent one. */
export type IconButtonVariant = "glass" | "video" | "scrim" | "secondary" | "ghost" | "toolbar";

/** The heights: sm 36, md 44 and lg 50 points, with every tappable area at least 48 points. */
export type ButtonSize = "sm" | "md" | "lg";

const SURFACE_FRAME = {
  secondary: "bg-secondary active:bg-accent",
  glass: "active:bg-accent",
  // Pressing brightens it (translucent white) rather than using accent, which is an opaque dark grey in a dark theme and would look like a black flash over the video
  video: "active:bg-scrim-foreground/20",
  ghost: "hover:bg-secondary/60 active:bg-secondary",
  toolbar: "hover:bg-highlight/10 active:bg-highlight/15 active:opacity-70",
} as const;

const FRAME: Record<ButtonVariant, string> = {
  ...SURFACE_FRAME,
  primary: "bg-primary active:bg-primary/80",
  danger: "bg-destructive/15 active:bg-destructive/25",
};

const ICON_FRAME: Record<IconButtonVariant, string> = {
  ...SURFACE_FRAME,
  scrim: "border border-scrim-foreground/15 bg-scrim-foreground/15 active:bg-scrim-foreground/25",
};

interface VariantTokens {
  label: string;
  icon: IconTone;
  spinner: SpinnerTone;
}

const DEFAULT_TOKENS: VariantTokens = { label: "text-foreground", icon: "foreground", spinner: "foreground" };
const VARIANT_TOKENS: Partial<Record<ButtonVariant, VariantTokens>> = {
  primary: { label: "text-primary-foreground", icon: "on-primary", spinner: "on-primary" },
  toolbar: { label: "text-highlight", icon: "highlight", spinner: "foreground" },
  danger: { label: "text-destructive", icon: "destructive", spinner: "muted" },
};
const tokensOf = (v: ButtonVariant): VariantTokens => VARIANT_TOKENS[v] ?? DEFAULT_TOKENS;

const SIZE: Record<ButtonSize, { frame: string; label: string; icon: IconSize; height: number }> = {
  sm: { frame: "h-9 gap-1.5 px-4", label: "text-[15px]", icon: "sm", height: 36 },
  md: { frame: "h-11 gap-2 px-5", label: "text-[17px]", icon: "md", height: 44 },
  lg: { frame: "h-[50px] gap-2 px-6", label: "text-[17px]", icon: "md", height: 50 },
};

const ICON_BUTTON_SIZE: Record<ButtonSize, { frame: string; icon: IconSize; height: number }> = {
  sm: { frame: "size-9", icon: "md", height: 36 },
  md: { frame: "size-11", icon: "md", height: 44 },
  lg: { frame: "size-16", icon: "xl", height: 64 },
};

export interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** The icon before the label. */
  icon?: IconName;
  /** 0 to 1: a darker fill along the button's bottom from the left showing the progress ("继续播放 00:12:34"). */
  progress?: number;
  /** Unavailable: dimmed and ignoring taps. */
  disabled?: boolean;
  /**
   * The action it started is running: taps are ignored and it dims (clearly not tappable) with a spinner at the icon and the label replaced by busyLabel for at least MIN_BUSY,
   * so an operation finishing quickly (saving or testing a connection mostly takes under half a second) is still visible instead of flashing by.
   */
  busy?: boolean;
  /** The label shown while busy (see busy), such as "正在保存"; the label stays as it is without one. */
  busyLabel?: string;
  /** The screen reader text (label by default). */
  accessibilityLabel?: string;
  /** Only for the layout. */
  class?: string;
}

/** The spinner and busyLabel show for at least this long (ms). */
const MIN_BUSY = 600;
const CHIP_HIT_SLOP = touchSlop(36);
const NEVER_BUSY = () => false;

function ButtonChrome(props: { variant: ButtonVariant | IconButtonVariant }) {
  return (
    <>
      <If when={props.variant === "glass"}>
        <GlassBackdrop />
      </If>
      <If when={props.variant === "video"}>
        <GlassTint />
      </If>
    </>
  );
}

/** A capsule button with text. */
export function Button(props: ButtonProps) {
  /** Shows the spinner and busyLabel: skip signal/effect/cleanup setup when `busy` is not passed. */
  const showBusy = "busy" in props ? pending(() => !!props.busy, 0, MIN_BUSY) : NEVER_BUSY;
  const variant = () => props.variant ?? "primary";
  const look = () => tokensOf(variant());
  const size = () => SIZE[props.size ?? "md"];
  const progress = () => Math.min(1, Math.max(0, props.progress ?? 0));
  return (
    <BaseButton
      disabled={props.disabled}
      busy={props.busy}
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={touchSlop(size().height)}
      onPress={() => {
        if (props.busy) return;
        dismissKeyboard();
        props.onPress();
      }}
      class={`flex-row items-center justify-center overflow-hidden rounded-full focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 ${showBusy() ? "opacity-60" : ""} ${FRAME[variant()]} ${size().frame} ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <ButtonChrome variant={variant()} />
      <If when={progress() > 0}>
        <View
          class="absolute inset-y-0 left-0 bg-primary-foreground/15"
          style={{ width: `${progress() * 100}%`, pointerEvents: "none" }}
        />
      </If>
      <If
        when={showBusy()}
        else={<If when={props.icon}>{(name) => <Icon name={name()} size={size().icon} tone={look().icon} />}</If>}
      >
        <Spinner size="sm" tone={look().spinner} />
      </If>
      <Text class={`min-w-0 shrink line-clamp-1 ${variant() === "toolbar" ? "font-medium" : "font-semibold"} ${look().label} ${size().label}`}>
        {showBusy() && props.busyLabel ? props.busyLabel : props.label}
      </Text>
    </BaseButton>
  );
}

/** A round button holding only an icon, with `label` its required screen reader text. */
export function IconButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  variant?: IconButtonVariant;
  size?: ButtonSize;
  /** The icon's tone, white by default, with highlight for states such as favorited. */
  tone?: IconTone;
  disabled?: boolean;
  class?: string;
}) {
  const variant = () => props.variant ?? "ghost";
  const size = () => ICON_BUTTON_SIZE[props.size ?? "md"];
  return (
    <BaseButton
      disabled={props.disabled}
      accessibilityLabel={props.label}
      hitSlop={touchSlop(size().height)}
      onPress={() => props.onPress()}
      class={`items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 ${ICON_FRAME[variant()]} ${size().frame} ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <ButtonChrome variant={variant()} />
      <Icon
        name={props.icon}
        size={variant() === "toolbar" ? "lg" : size().icon}
        tone={props.tone ?? (variant() === "toolbar" ? "highlight" : "foreground")}
      />
    </BaseButton>
  );
}

/** Inline alternatives to long-press sorting. An unpinned item has index -1. */
export function ReorderButtons(props: {
  index: number;
  total: number;
  upLabel: string;
  downLabel: string;
  onMove: (direction: "up" | "down") => void;
}) {
  return (
    <>
      <If when={props.index > 0}>
        <IconButton icon="chevron-up" label={props.upLabel} onPress={() => props.onMove("up")} />
      </If>
      <If when={props.index >= 0 && props.index < props.total - 1}>
        <IconButton icon="chevron-down" label={props.downLabel} onPress={() => props.onMove("down")} />
      </If>
    </>
  );
}

/** A secondary command beneath Play. The whole cell is tappable, not just its glyph. */
export function ActionButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  accessibilityLabel?: string;
  disabled?: boolean;
}) {
  return (
    <BaseButton
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onPress={() => props.onPress()}
      class="min-h-12 min-w-12 max-w-24 flex-1 items-center justify-center gap-1 rounded-(--radius) py-1 hover:bg-secondary/60 active:bg-secondary focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <Icon name={props.icon} size="lg" />
      <Text class="max-w-full text-[13px] text-center text-muted-foreground line-clamp-1">{props.label}</Text>
    </BaseButton>
  );
}

/** A selectable capsule chip for "choose one" items such as episodes, lines and categories: light background with black text when selected and dark grey with white text otherwise. */
export function Chip(props: {
  label: string;
  onPress: () => void;
  selected?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  class?: string;
}) {
  return (
    <BaseButton
      selected={props.selected}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={CHIP_HIT_SLOP}
      onPress={() => props.onPress()}
      class={`min-h-9 min-w-12 items-center justify-center rounded-full px-3.5 py-1.5 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35 ${props.class ?? ""}`}
      classList={{
        "bg-primary active:bg-primary/80": !!props.selected,
        "bg-secondary hover:bg-accent/80 active:bg-accent": !props.selected,
      }}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <Text
        class="text-[15px] line-clamp-1"
        style={TABULAR}
        classList={{ "font-semibold text-primary-foreground": !!props.selected, "text-foreground": !props.selected }}
      >
        {props.label}
      </Text>
    </BaseButton>
  );
}
