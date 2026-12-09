// Buttons, icon buttons and choice chips (always capsule shaped, a primary button being black text on light grey and one floating over a picture using frosted glass).
// The caller gives only the semantics (variant, size, state) and the content while `class` only serves the layout (width, flex, margins, alignment).
import { cleanup, effect, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { GlassBackdrop, GlassTint } from "./glass";
import { Icon, type IconName, type IconSize, type IconTone } from "./icon";
import { dismissKeyboard } from "./keyboard";
import { PRESS_TRANSITION, pressSink, touchSlop } from "./press";
import { Spinner, type SpinnerTone } from "./spinner";
import { TABULAR } from "./typography";

/**
 * primary is the screen's single main action (play, continue playing) and secondary an ordinary one;
 * glass is an action over a picture and video one over the video (looking like glass without sampling behind it, see GlassTint);
 * ghost is a light inline action and danger a destructive one.
 */
export type ButtonVariant = "primary" | "secondary" | "glass" | "video" | "ghost" | "danger";

/** The heights: sm 36, md 44 and lg 50 points, with every tappable area at least 48 points. */
export type ButtonSize = "sm" | "md" | "lg";

const FRAME: Record<ButtonVariant, string> = {
  primary: "bg-primary active:bg-primary/80",
  secondary: "bg-secondary active:bg-accent",
  glass: "active:bg-accent",
  // Pressing brightens it (translucent white) rather than using accent, which is an opaque dark grey in a dark theme and would look like a black flash over the video
  video: "active:bg-scrim-foreground/20",
  ghost: "active:bg-secondary",
  danger: "bg-destructive/15 active:bg-destructive/25",
};

const LABEL: Record<ButtonVariant, string> = {
  primary: "text-primary-foreground",
  secondary: "text-foreground",
  glass: "text-foreground",
  video: "text-foreground",
  ghost: "text-foreground",
  danger: "text-destructive",
};

const ICON_TONE: Record<ButtonVariant, IconTone> = {
  primary: "on-primary",
  secondary: "foreground",
  glass: "foreground",
  video: "foreground",
  ghost: "foreground",
  danger: "destructive",
};

const SPINNER_TONE: Record<ButtonVariant, SpinnerTone> = {
  primary: "on-primary",
  secondary: "foreground",
  glass: "foreground",
  video: "foreground",
  ghost: "foreground",
  danger: "muted",
};

const SIZE: Record<ButtonSize, { frame: string; label: string; icon: IconSize; height: number }> = {
  sm: { frame: "h-9 gap-1.5 px-4", label: "text-[15px]", icon: "sm", height: 36 },
  md: { frame: "h-11 gap-2 px-5", label: "text-[17px]", icon: "md", height: 44 },
  lg: { frame: "h-[50px] gap-2 px-6", label: "text-[17px]", icon: "md", height: 50 },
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

/** A capsule button with text. */
export function Button(props: ButtonProps) {
  /** Shows the spinner and busyLabel: skip signal/effect/cleanup setup when `busy` is not passed. */
  let showBusy: () => boolean = NEVER_BUSY;
  if ("busy" in props) {
    const busyState = signal(false);
    let since = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    cleanup(() => clearTimeout(timer));
    effect(() => {
      const busy = !!props.busy;
      untracked(() => {
        clearTimeout(timer);
        if (busy) {
          if (!busyState()) since = Date.now();
          busyState.set(true);
          return;
        }
        const left = MIN_BUSY - (Date.now() - since);
        if (left <= 0) busyState.set(false);
        else timer = setTimeout(() => busyState.set(false), left);
      });
    });
    showBusy = busyState;
  }
  const variant = () => props.variant ?? "primary";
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
      class={`flex-row items-center justify-center overflow-hidden rounded-full disabled:opacity-40 ${showBusy() ? "opacity-60" : ""} ${FRAME[variant()]} ${size().frame} ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <If when={variant() === "glass"}>
        <GlassBackdrop />
      </If>
      <If when={variant() === "video"}>
        <GlassTint />
      </If>
      <If when={progress() > 0}>
        <View
          class="absolute inset-y-0 left-0 bg-primary-foreground/15"
          style={{ width: `${progress() * 100}%`, pointerEvents: "none" }}
        />
      </If>
      <If
        when={showBusy()}
        else={<If when={props.icon}>{(name) => <Icon name={name()} size={size().icon} tone={ICON_TONE[variant()]} />}</If>}
      >
        <Spinner size="sm" tone={SPINNER_TONE[variant()]} />
      </If>
      <Text class={`font-semibold line-clamp-1 ${LABEL[variant()]} ${size().label}`}>{showBusy() && props.busyLabel ? props.busyLabel : props.label}</Text>
    </BaseButton>
  );
}

/** glass is a round button over a picture (back, more), video one over the video (the player controls, see GlassTint), secondary has a dark grey background and ghost a transparent one. */
export type IconButtonVariant = "glass" | "video" | "secondary" | "ghost";

const ICON_FRAME: Record<IconButtonVariant, string> = {
  glass: "active:bg-accent",
  // Pressing brightens it (translucent white) rather than using accent, which is an opaque dark grey in a dark theme and would look like a black flash over the video
  video: "active:bg-scrim-foreground/20",
  secondary: "bg-secondary active:bg-accent",
  ghost: "active:bg-secondary",
};

const ICON_BUTTON_SIZE: Record<ButtonSize, { frame: string; icon: IconSize; height: number }> = {
  sm: { frame: "size-9", icon: "md", height: 36 },
  md: { frame: "size-11", icon: "md", height: 44 },
  lg: { frame: "size-16", icon: "xl", height: 64 },
};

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
      class={`items-center justify-center rounded-full disabled:opacity-40 ${ICON_FRAME[variant()]} ${size().frame} ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <If when={variant() === "glass"}>
        <GlassBackdrop />
      </If>
      <If when={variant() === "video"}>
        <GlassTint />
      </If>
      <Icon name={props.icon} size={size().icon} tone={props.tone ?? "foreground"} />
    </BaseButton>
  );
}

/**
 * An action button: a dark grey round icon with a small line of text below (the row of round buttons under the detail page's play button), the icon and text tappable as a whole.
 * `label` is the small text below (and the default screen reader text). An `active` one (favorited, say) has its text in the accent color while the icon stays white:
 * the state comes from the icon's shape (filled or outlined) and the text, keeping one icon color across the row.
 */
export function ActionButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  accessibilityLabel?: string;
  active?: boolean;
  disabled?: boolean;
  class?: string;
}) {
  return (
    <BaseButton
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onPress={() => props.onPress()}
      class={`w-16 items-center gap-1.5 disabled:opacity-40 ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <View class="size-12 items-center justify-center rounded-full bg-secondary">
        <Icon name={props.icon} size="md" />
      </View>
      <Text
        class="text-[12px] text-center line-clamp-1"
        classList={{ "text-highlight": !!props.active, "text-muted-foreground": !props.active }}
      >
        {props.label}
      </Text>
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
      class={`h-9 min-w-16 items-center justify-center rounded-full px-4 disabled:opacity-35 ${props.class ?? ""}`}
      classList={{
        "bg-primary": !!props.selected,
        "bg-secondary active:bg-accent": !props.selected,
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
