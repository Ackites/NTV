import { type JSX, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "./icon";
import { PRESS_TRANSITION } from "./press";

export function Card(props: { children: JSX.Element; padded?: boolean; class?: string }) {
  return (
    <View
      class={`overflow-hidden rounded-(--radius) border border-border bg-card ${props.padded ? "p-4" : ""} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export function Separator(props: { inset?: boolean }) {
  return <View class={`h-px bg-border ${props.inset ? "ml-4" : ""}`} />;
}

export interface ListItemProps {
  title: string;
  subtitle?: string;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  /** Tappable, decided at creation and never changing afterwards. */
  onPress?: () => void;
  chevron?: boolean;
  /** A destructive row with its title in the danger color. */
  destructive?: boolean;
  disabled?: boolean;
}

export function ListItem(props: ListItemProps) {
  const row = "min-h-14 flex-row items-center gap-3 px-4 py-2.5";
  const body = () => (
    <>
      {props.leading}
      <View class="flex-1 gap-0.5">
        <Text
          class="text-base line-clamp-1"
          classList={{ "text-destructive": !!props.destructive, "text-foreground": !props.destructive }}
        >
          {props.title}
        </Text>
        <If when={props.subtitle}>
          {(subtitle) => <Text class="text-sm text-muted-foreground line-clamp-2">{subtitle()}</Text>}
        </If>
      </View>
      <If
        when={props.trailing}
        else={
          <If when={props.onPress && props.chevron !== false}>
            <Icon name="forward" size="sm" tone="muted" />
          </If>
        }
      >
        {props.trailing}
      </If>
    </>
  );
  const onPress = props.onPress;
  if (!onPress) return <View class={row}>{body()}</View>;
  return (
    <BaseButton
      disabled={props.disabled}
      onPress={() => onPress()}
      class={`${row} active:bg-accent disabled:opacity-50`}
      style={PRESS_TRANSITION}
    >
      {body()}
    </BaseButton>
  );
}

export function ListSection(props: { title?: string; children: JSX.Element; class?: string }) {
  return (
    <View class={`gap-2 ${props.class ?? ""}`}>
      <If when={props.title}>
        {(title) => <Text class="px-1 text-sm font-medium text-muted-foreground">{title()}</Text>}
      </If>
      <Card>{props.children}</Card>
    </View>
  );
}

export type BadgeVariant = "neutral" | "primary" | "success" | "warning" | "danger";

const BADGE: Record<BadgeVariant, { frame: string; label: string }> = {
  neutral: { frame: "bg-muted", label: "text-muted-foreground" },
  primary: { frame: "bg-primary/15", label: "text-primary" },
  success: { frame: "bg-success/15", label: "text-success" },
  warning: { frame: "bg-warning/15", label: "text-warning" },
  danger: { frame: "bg-destructive/15", label: "text-destructive" },
};

export function Badge(props: { label: string; variant?: BadgeVariant; class?: string }) {
  const look = () => BADGE[props.variant ?? "neutral"];
  return (
    <View class={`rounded-full px-2 py-0.5 ${look().frame} ${props.class ?? ""}`}>
      <Text class={`text-xs font-medium line-clamp-1 ${look().label}`}>{props.label}</Text>
    </View>
  );
}

/** An empty state: an icon, a title, a caption and optional actions (children). */
export function Empty(props: {
  icon: IconName;
  title: string;
  description?: string;
  children?: JSX.Element;
  class?: string;
}) {
  return (
    <View class={`items-center justify-center gap-3 p-8 ${props.class ?? ""}`}>
      <View class="size-14 items-center justify-center rounded-full bg-muted">
        <Icon name={props.icon} size="lg" tone="muted" />
      </View>
      <Text class="text-base font-medium text-foreground text-center">{props.title}</Text>
      <If when={props.description}>
        {(description) => <Text class="text-sm text-muted-foreground text-center">{description()}</Text>}
      </If>
      {props.children}
    </View>
  );
}
