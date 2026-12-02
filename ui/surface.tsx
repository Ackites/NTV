// The containers and lists (grouped lists): dark grey rounded groups, dividers running from the text to the content's right edge, colored icon tiles, badges and empty states.
import { type JSX, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "./icon";
import { PRESS_TRANSITION } from "./press";
import { TabBarSpacer } from "./tab-layout";

/** A card: a dark grey background and the theme's radii, with `padded` adding padding. */
export function Card(props: { children: JSX.Element; padded?: boolean; class?: string }) {
  return (
    <View class={`overflow-hidden rounded-(--radius) bg-card ${props.padded ? "p-4" : ""} ${props.class ?? ""}`}>
      {props.children}
    </View>
  );
}

/** A thin divider: its right end lines up with the row's content (not reaching the card's edge) and `inset` starts its left end at the row's text (for rows with an icon tile). */
export function Separator(props: { inset?: boolean }) {
  return <View class={`mr-4 h-px bg-border ${props.inset ? "ml-[60px]" : "ml-4"}`} />;
}

/** The icon tile's color. */
export type TileColor = "orange" | "red" | "pink" | "purple" | "indigo" | "blue" | "teal" | "green" | "gray";

const TILE_BG: Record<TileColor, string> = {
  orange: "bg-tile-orange",
  red: "bg-tile-red",
  pink: "bg-tile-pink",
  purple: "bg-tile-purple",
  indigo: "bg-tile-indigo",
  blue: "bg-tile-blue",
  teal: "bg-tile-teal",
  green: "bg-tile-green",
  gray: "bg-tile-gray",
};

/** A colored rounded tile with a white icon before a list row (the SMB / FTP icons of the settings page). */
export function IconTile(props: { icon: IconName; color: TileColor }) {
  return (
    <View class={`size-7 items-center justify-center rounded-[7px] ${TILE_BG[props.color]}`}>
      <Icon name={props.icon} size="sm" />
    </View>
  );
}

export interface ListItemProps {
  title: string;
  subtitle?: string;
  /** The left content, usually an `IconTile`. */
  leading?: JSX.Element;
  /** The right content: a value, a switch, a badge, a button and so on. */
  trailing?: JSX.Element;
  /** Tappable, decided at creation and never changing afterwards. */
  onPress?: () => void;
  /** Shows an arrow at the right when tappable (the default). */
  chevron?: boolean;
  /** A destructive row with its title in the danger color. */
  destructive?: boolean;
  disabled?: boolean;
}

/** One row of a grouped list, at least 52 points tall. */
export function ListItem(props: ListItemProps) {
  const row = "min-h-[52px] flex-row items-center gap-3 px-4 py-2.5";
  const body = () => (
    <>
      {props.leading}
      <View class="flex-1 gap-0.5">
        <Text
          class="text-[17px] line-clamp-1"
          classList={{ "text-destructive": !!props.destructive, "text-foreground": !props.destructive }}
        >
          {props.title}
        </Text>
        <If when={props.subtitle}>
          {(subtitle) => <Text class="text-[13px] text-muted-foreground line-clamp-2">{subtitle()}</Text>}
        </If>
      </View>
      {props.trailing}
      <If when={props.onPress && props.chevron !== false}>
        <Icon name="forward" size="sm" tone="muted" />
      </If>
    </>
  );
  const onPress = props.onPress;
  if (!onPress) return <View class={row}>{body()}</View>;
  return (
    <BaseButton
      disabled={props.disabled}
      onPress={() => onPress()}
      class={`${row} active:bg-accent disabled:opacity-40`}
      style={PRESS_TRANSITION}
    >
      {body()}
    </BaseButton>
  );
}

/** A group: a grey header (aligned with the card's left edge without indenting, leaving 4 points of padding like a form field's label) over a dark grey rounded card, with the caller placing a `Separator` between rows. */
export function ListSection(props: { title?: string; children: JSX.Element; class?: string }) {
  return (
    <View class={`gap-1.5 ${props.class ?? ""}`}>
      <If when={props.title}>{(title) => <Text class="px-1 text-[15px] text-muted-foreground">{title()}</Text>}</If>
      <Card>{props.children}</Card>
    </View>
  );
}

/** neutral is ordinary information, outline a label such as a rating or a quality ("TV-14"), highlight an emphasis and the rest the state colors. */
export type BadgeVariant = "neutral" | "outline" | "highlight" | "success" | "warning" | "danger";

const BADGE: Record<BadgeVariant, { frame: string; label: string }> = {
  neutral: { frame: "bg-secondary", label: "text-muted-foreground" },
  outline: { frame: "border border-muted-foreground", label: "text-muted-foreground" },
  highlight: { frame: "bg-highlight/20", label: "text-highlight" },
  success: { frame: "bg-success/20", label: "text-success" },
  warning: { frame: "bg-warning/20", label: "text-warning" },
  danger: { frame: "bg-destructive/20", label: "text-destructive" },
};

/** A badge: a short label ("HD", "更新至8集", "不可播放") whose alignment the caller decides. */
export function Badge(props: { label: string; variant?: BadgeVariant; class?: string }) {
  const look = () => BADGE[props.variant ?? "neutral"];
  return (
    <View class={`rounded-[5px] px-1.5 py-px ${look().frame} ${props.class ?? ""}`}>
      <Text class={`text-[12px] font-semibold line-clamp-1 ${look().label}`}>{props.label}</Text>
    </View>
  );
}

/** An empty state: an icon, a title, a caption and optional actions (children). */
export function Empty(props: {
  icon: IconName;
  title: string;
  /** Information only (an error reason, say), without instructions or feature descriptions. */
  description?: string;
  children?: JSX.Element;
}) {
  return (
    <View class="items-center justify-center gap-3 p-8">
      <View class="size-16 items-center justify-center rounded-full bg-secondary">
        <Icon name={props.icon} size="lg" tone="muted" />
      </View>
      <Text class="text-[20px] font-semibold text-foreground text-center">{props.title}</Text>
      <If when={props.description}>
        {(description) => <Text class="text-[15px] text-muted-foreground text-center">{description()}</Text>}
      </If>
      {/* No empty block without actions: an empty block would take a gap too and push everything up */}
      <If when={props.children}>{(children) => <View class="pt-2">{children()}</View>}</If>
    </View>
  );
}

/**
 * Fills the remaining space and centers its content (a page's empty state, a spinner) in the available area.
 * The bottom first keeps clear of the system gesture bar or navigation bar (the safe area) and a phone tab root page (`tabBar`) then of the floating bottom bar,
 * since otherwise the centering covers the whole content area including the part that is covered and looks too low.
 */
export function Centered(props: { tabBar?: boolean; children: JSX.Element }) {
  return (
    <View class="flex-1">
      <View class="flex-1 items-center justify-center">{props.children}</View>
      <If when={props.tabBar} else={<View class="pb-[env(safe-area-inset-bottom)]" />}>
        <TabBarSpacer />
      </If>
    </View>
  );
}
