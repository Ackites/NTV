// Buttons, icon buttons and choice chips (always capsule shaped, a primary button being black text on light grey and one floating over a picture using frosted glass).
// The caller gives only the semantics (variant, size, state) and the content while `class` only serves the layout (width, flex, margins, alignment).
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { glassPressReactive, glassSurfaceClass, glassSurfaceStyle, GlassTint } from "./glass";
import { Icon, type IconName, type IconSize, type IconTone } from "./icon";
import { dismissKeyboard, focusRingClass, pressSink, pressTransition, touchSlop, tvFocusStyle } from "./interaction";
import { FORM } from "./layout";
import { DURATION } from "./motion";
import { pending } from "./pending";
import { GAP, PAD_X, PAD_Y } from "./spacing";
import { Spinner, type SpinnerTone } from "./spinner";
import { TABULAR } from "./typography";

/**
 * primary is the screen's single main action (play, continue playing) and secondary an ordinary one;
 * glass is an action over a picture and video one over the video (looking like glass without sampling behind it, see GlassTint);
 * ghost is a quiet neutral inline or top-bar command and danger a destructive one.
 */
export type ButtonVariant = "primary" | "secondary" | "glass" | "video" | "ghost" | "danger";

/** glass is a round button over a picture (back), video one over the video (the player controls, see GlassTint), scrim one over a dark full-screen scrim, secondary has a dark grey background and ghost a neutral transparent one (for top bars and inline actions). */
export type IconButtonVariant = "glass" | "video" | "scrim" | "secondary" | "ghost";

/** The heights: sm 36, md 44 and lg 50 points, with every tappable area at least 48 points. */
export type ButtonSize = "sm" | "md" | "lg";

const SURFACE_FRAME = {
  secondary: "bg-secondary hover:bg-accent/80 active:bg-accent",
  glass: "hover:bg-foreground/10 active:bg-foreground/15",
  // Pressing brightens it (translucent white) rather than using accent, which is an opaque dark grey in a dark theme and would look like a black flash over the video
  video: "hover:bg-scrim-foreground/15 active:bg-scrim-foreground/25",
  ghost: FORM === "desktop" ? "hover:bg-foreground/5 active:bg-foreground/9" : "hover:bg-secondary/60 active:bg-secondary",
} as const;

const FRAME: Record<ButtonVariant, string> = {
  ...SURFACE_FRAME,
  primary: "bg-primary hover:bg-primary/90 active:bg-primary/80",
  danger: "bg-destructive/15 hover:bg-destructive/20 active:bg-destructive/25",
};

const ICON_FRAME: Record<IconButtonVariant, string> = {
  ...SURFACE_FRAME,
  scrim: "border border-scrim-foreground/15 bg-scrim-foreground/15 hover:bg-scrim-foreground/20 active:bg-scrim-foreground/25",
};

interface VariantTokens {
  label: string;
  icon: IconTone;
  spinner: SpinnerTone;
}

const DEFAULT_TOKENS: VariantTokens = { label: "text-foreground", icon: "foreground", spinner: "foreground" };
const VARIANT_TOKENS: Partial<Record<ButtonVariant, VariantTokens>> = {
  primary: { label: "text-primary-foreground", icon: "on-primary", spinner: "on-primary" },
  danger: { label: "text-destructive", icon: "destructive", spinner: "muted" },
};
const tokensOf = (v: ButtonVariant): VariantTokens => VARIANT_TOKENS[v] ?? DEFAULT_TOKENS;

const SIZE: Record<ButtonSize, { frame: string; label: string; icon: IconSize; height: number }> =
  FORM === "desktop"
    ? {
        // Desktop buttons hug their label (see ButtonRow); comfortable 32/36/40pt 4pt-aligned steps with sensible minimum widths.
        sm: { frame: `h-8 min-w-16 ${GAP.tight} ${PAD_X.element}`, label: "text-[13px]", icon: "sm", height: 32 },
        md: { frame: `h-9 min-w-20 ${GAP.compact} ${PAD_X.container}`, label: "text-[14px]", icon: "sm", height: 36 },
        lg: { frame: `h-10 min-w-24 ${GAP.compact} ${PAD_X.section}`, label: "text-[15px]", icon: "md", height: 40 },
      }
    : {
        sm: { frame: `h-9 ${GAP.compact} ${PAD_X.container}`, label: "text-[15px]", icon: "sm", height: 36 },
        md: { frame: `h-11 ${GAP.compact} ${PAD_X.container}`, label: "text-[17px]", icon: "md", height: 44 },
        lg: { frame: `h-[50px] ${GAP.compact} ${PAD_X.section}`, label: "text-[17px]", icon: "md", height: 50 },
      };

const ICON_BUTTON_SIZE: Record<ButtonSize, { frame: string; icon: IconSize; height: number }> =
  FORM === "desktop"
    ? {
        sm: { frame: "size-8", icon: "sm", height: 32 },
        md: { frame: "size-9", icon: "md", height: 36 },
        lg: { frame: "size-14", icon: "xl", height: 56 },
      }
    : {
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
  /** Optional tone override for the leading icon (defaults to the variant's icon token). */
  iconTone?: IconTone;
  /** 0 to 1: a darker fill along the button's bottom from the left showing the progress ("继续播放 00:12:34"). */
  progress?: number;
  /** Unavailable: dimmed and ignoring taps. */
  disabled?: boolean;
  /** Disable repeat presses immediately. Only longer work needs a visible spinner. */
  busy?: boolean;
  /** Optional label beside the spinner, e.g. "正在保存". */
  busyLabel?: string;
  /** The screen reader text (label by default). */
  accessibilityLabel?: string;
  /** Only for the layout. */
  class?: string;
}

/** Visual feedback is delayed, never the command or its accessibility state. */
function busyIndicator(props: { busy?: boolean }) {
  return "busy" in props ? pending(() => !!props.busy, DURATION.press, 0) : NEVER_BUSY;
}
const NEVER_BUSY = () => false;

function ButtonChrome(props: { variant: ButtonVariant | IconButtonVariant }) {
  return (
    <If when={props.variant === "video"}>
      <GlassTint />
    </If>
  );
}

/** Merges native interactive Liquid Glass style onto the control when `variant === "glass"`. */
function buttonSurfaceStyle(isGlass: boolean) {
  return isGlass ? { ...pressTransition(), ...glassSurfaceStyle({ interactive: true }) } : pressTransition();
}

/** Skips press-sink scaling when native interactive Liquid Glass owns the press swell on Android 13+ / iOS 26+. */
function buttonActiveStyle(isGlass: boolean) {
  return isGlass && glassPressReactive() ? undefined : pressSink();
}

/** A capsule button with text. */
export function Button(props: ButtonProps) {
  const showBusy = busyIndicator(props);
  const variant = () => props.variant ?? "primary";
  const look = () => tokensOf(variant());
  const size = () => SIZE[props.size ?? "md"];
  const progress = () => Math.min(1, Math.max(0, props.progress ?? 0));
  const labelClass = () => `min-w-0 shrink line-clamp-1 font-semibold ${look().label} ${size().label}`;

  return (
    <BaseButton
      disabled={props.disabled}
      busy={props.busy}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      hitSlop={touchSlop(size().height)}
      onPress={() => {
        if (props.busy) return;
        dismissKeyboard();
        props.onPress();
      }}
      class={`flex-row items-center justify-center overflow-hidden rounded-full ${focusRingClass()} disabled:opacity-40 ${showBusy() ? "opacity-60" : ""} ${variant() === "glass" ? glassSurfaceClass() : ""} ${FRAME[variant()]} ${size().frame} ${props.class ?? ""}`}
      style={buttonSurfaceStyle(variant() === "glass")}
      activeStyle={buttonActiveStyle(variant() === "glass")}
      focusVisibleStyle={tvFocusStyle("control")}
    >
      <ButtonChrome variant={variant()} />
      <If when={progress() > 0}>
        <View
          class="absolute inset-y-0 left-0 bg-primary-foreground/15"
          style={{ width: `${progress() * 100}%`, pointerEvents: "none" }}
        />
      </If>
      {/* The idle content continues to size the button. Progress never pushes a sibling. */}
      <If when={props.icon}>
        {(name) => (
          <View classList={{ "opacity-0": showBusy() }}>
            <Icon name={name()} size={size().icon} tone={props.iconTone ?? look().icon} />
          </View>
        )}
      </If>
      <Text class={labelClass()} classList={{ "opacity-0": showBusy() }} accessibilityElementsHidden={showBusy()}>
        {props.label}
      </Text>
      <If when={showBusy()}>
        <View class={`absolute inset-0 flex-row items-center justify-center ${GAP.compact} ${PAD_X.compact}`} style={{ pointerEvents: "none" }}>
          <Spinner size="sm" tone={look().spinner} />
          <If when={props.busyLabel}>{(label) => <Text class={labelClass()}>{label()}</Text>}</If>
        </View>
      </If>
    </BaseButton>
  );
}

/** A round button holding only an icon, with `label` its required screen reader text. */
export function IconButton(props: {
  icon: IconName;
  label: string;
  /** Optional richer desktop tooltip text (defaults to `label`, keeping `accessibilityLabel` concise). */
  tooltipText?: string;
  onPress: () => void;
  variant?: IconButtonVariant;
  size?: ButtonSize;
  /** The icon's tone, white by default, with highlight for states such as favorited. */
  tone?: IconTone;
  disabled?: boolean;
  busy?: boolean;
  class?: string;
}) {
  const desktop = FORM === "desktop";
  const showBusy = busyIndicator(props);
  const variant = () => props.variant ?? "ghost";
  const size = () => ICON_BUTTON_SIZE[props.size ?? "md"];
  return (
    <BaseButton
      disabled={props.disabled}
      busy={props.busy}
      accessibilityLabel={props.label}
      tooltip={
        desktop ? (
          <View class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
            <Text class="text-[12px] text-popover-foreground">{props.tooltipText ?? props.label}</Text>
          </View>
        ) : undefined
      }
      hitSlop={touchSlop(size().height)}
      onPress={() => !props.busy && props.onPress()}
      class={`items-center justify-center rounded-full ${focusRingClass()} disabled:opacity-40 ${variant() === "glass" ? glassSurfaceClass() : ""} ${ICON_FRAME[variant()]} ${size().frame} ${props.class ?? ""}`}
      style={buttonSurfaceStyle(variant() === "glass")}
      activeStyle={buttonActiveStyle(variant() === "glass")}
      focusVisibleStyle={tvFocusStyle("control")}
    >
      <ButtonChrome variant={variant()} />
      <If when={!showBusy()} else={<Spinner size="sm" />}>
        <Icon name={props.icon} size={size().icon} tone={props.tone ?? "foreground"} />
      </If>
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
  const desktop = FORM === "desktop";
  return (
    <BaseButton
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onPress={() => props.onPress()}
      class={`${desktop ? "min-h-10 min-w-10 hover:bg-foreground/5 active:bg-foreground/9" : "min-h-12 min-w-12 hover:bg-secondary/60 active:bg-secondary"} max-w-24 flex-1 items-center justify-center gap-1 rounded-(--radius) py-1 ${focusRingClass()} disabled:opacity-40`}
      style={pressTransition()}
      activeStyle={pressSink()}
      focusVisibleStyle={tvFocusStyle("control")}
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
      hitSlop={touchSlop(36)}
      onPress={() => props.onPress()}
      class={`${FORM === "desktop" ? `min-h-8 min-w-12 ${PAD_X.container} ${PAD_Y.tight}` : `min-h-9 min-w-12 ${PAD_X.container} ${PAD_Y.compact}`} items-center justify-center rounded-full ${focusRingClass()} disabled:opacity-35 ${props.class ?? ""}`}
      classList={{
        "bg-primary hover:bg-primary/90 active:bg-primary/80": !!props.selected,
        "bg-secondary hover:bg-accent/80 active:bg-accent": !props.selected,
      }}
      style={pressTransition()}
      activeStyle={pressSink()}
      focusVisibleStyle={tvFocusStyle("control")}
    >
      <Text
        class={`${FORM === "desktop" ? "text-[14px]" : "text-[15px]"} line-clamp-1`}
        style={TABULAR}
        classList={{ "font-semibold text-primary-foreground": !!props.selected, "text-foreground": !props.selected }}
      >
        {props.label}
      </Text>
    </BaseButton>
  );
}
