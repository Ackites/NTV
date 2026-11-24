// The caller gives only the semantics (variant, size, state) and the content while `class` only serves the layout (width, flex, margins, alignment).
import { Text } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName, type IconSize, type IconTone } from "./icon";
import { PRESS_TRANSITION, pressSink, touchSlop } from "./press";
import { Spinner, type SpinnerTone } from "./spinner";

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";

export type ButtonSize = "sm" | "md" | "lg";

const FRAME: Record<ButtonVariant, string> = {
  primary: "bg-primary active:bg-primary/85",
  secondary: "bg-secondary active:bg-accent",
  outline: "border border-border active:bg-accent",
  ghost: "active:bg-accent",
  danger: "bg-destructive/10 active:bg-destructive/20",
};

const LABEL: Record<ButtonVariant, string> = {
  primary: "text-primary-foreground",
  secondary: "text-secondary-foreground",
  outline: "text-foreground",
  ghost: "text-foreground",
  danger: "text-destructive",
};

const ICON_TONE: Record<ButtonVariant, IconTone> = {
  primary: "on-primary",
  secondary: "foreground",
  outline: "foreground",
  ghost: "foreground",
  danger: "destructive",
};

const SPINNER_TONE: Record<ButtonVariant, SpinnerTone> = {
  primary: "on-primary",
  secondary: "primary",
  outline: "primary",
  ghost: "primary",
  danger: "muted",
};

const SIZE: Record<ButtonSize, { frame: string; label: string; icon: IconSize; height: number }> = {
  sm: { frame: "h-9 gap-1.5 px-3", label: "text-sm", icon: "sm", height: 36 },
  md: { frame: "h-11 gap-2 px-4", label: "text-base", icon: "md", height: 44 },
  lg: { frame: "h-13 gap-2 px-5", label: "text-lg", icon: "md", height: 52 },
};

export interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** The icon before the label. */
  icon?: IconName;
  disabled?: boolean;
  busy?: boolean;
  /** The screen reader text (label by default). */
  accessibilityLabel?: string;
  /** Only for the layout. */
  class?: string;
}

const DISABLED_FRAME = "bg-muted";
const DISABLED_LABEL = "text-muted-foreground";
const tinted = (variant: ButtonVariant) => variant === "primary" || variant === "danger";

export function Button(props: ButtonProps) {
  const variant = () => props.variant ?? "primary";
  const size = () => SIZE[props.size ?? "md"];
  const neutralDisabled = () => !!props.disabled && tinted(variant());
  const frame = () => (neutralDisabled() ? DISABLED_FRAME : `${FRAME[variant()]} disabled:opacity-50`);
  const label = () => (neutralDisabled() ? DISABLED_LABEL : LABEL[variant()]);
  const iconTone = (): IconTone => (neutralDisabled() ? "muted" : ICON_TONE[variant()]);
  return (
    <BaseButton
      disabled={props.disabled}
      busy={props.busy}
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={touchSlop(size().height)}
      onPress={() => {
        if (!props.busy) props.onPress();
      }}
      class={`flex-row items-center justify-center rounded-(--radius) ${frame()} ${size().frame} ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <If
        when={props.busy}
        else={<If when={props.icon}>{(name) => <Icon name={name()} size={size().icon} tone={iconTone()} />}</If>}
      >
        <Spinner size="sm" tone={SPINNER_TONE[variant()]} />
      </If>
      <Text class={`font-medium line-clamp-1 ${label()} ${size().label}`}>{props.label}</Text>
    </BaseButton>
  );
}

export type IconButtonVariant = "ghost" | "secondary" | "primary" | "overlay";

const ICON_FRAME: Record<IconButtonVariant, string> = {
  ghost: "active:bg-accent",
  secondary: "bg-secondary active:bg-accent",
  primary: "bg-primary active:bg-primary/85",
  overlay: "bg-scrim active:bg-scrim/80",
};

const ICON_BUTTON_TONE: Record<IconButtonVariant, IconTone> = {
  ghost: "foreground",
  secondary: "foreground",
  primary: "on-primary",
  overlay: "on-scrim",
};

const ICON_BUTTON_SIZE: Record<ButtonSize, { frame: string; icon: IconSize; height: number }> = {
  sm: { frame: "size-9", icon: "md", height: 36 },
  md: { frame: "size-11", icon: "md", height: 44 },
  lg: { frame: "size-13", icon: "lg", height: 52 },
};

/** A round button holding only an icon, with `label` its required screen reader text. */
export function IconButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  variant?: IconButtonVariant;
  size?: ButtonSize;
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
      class={`items-center justify-center rounded-full disabled:opacity-50 ${ICON_FRAME[variant()]} ${size().frame} ${props.class ?? ""}`}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <Icon name={props.icon} size={size().icon} tone={props.tone ?? ICON_BUTTON_TONE[variant()]} />
    </BaseButton>
  );
}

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
      class={`h-9 min-w-16 items-center justify-center rounded-(--radius) border px-3.5 disabled:opacity-40 ${props.class ?? ""}`}
      classList={{
        "border-primary bg-primary/10": !!props.selected,
        "border-border active:bg-accent": !props.selected,
      }}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <Text
        class="text-sm line-clamp-1"
        classList={{ "font-medium text-primary": !!props.selected, "text-foreground": !props.selected }}
      >
        {props.label}
      </Text>
    </BaseButton>
  );
}
