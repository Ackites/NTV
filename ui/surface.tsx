// The containers and lists (grouped lists): dark grey rounded groups, dividers running from the text to the content's right edge, colored icon tiles, badges and empty states.
import { type JSX, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "./icon";
import { FORM, innerRadius } from "./layout";
import { PRESS_TRANSITION } from "./interaction";
import { TabBarSpacer } from "./tab-layout";
import { TABULAR } from "./typography";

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
  const insetClass = FORM === "desktop" ? "ml-[48px]" : "ml-[60px]";
  return <View class={`mr-4 h-px bg-border ${props.inset ? insetClass : "ml-4"}`} />;
}

/** Renders `each` inside a card or list with a `Separator` between consecutive rows. */
export function DividedList<T>(props: {
  each: readonly T[];
  key?: "index" | ((item: T, index: number) => unknown);
  inset?: boolean;
  children: (item: () => T, index: () => number) => JSX.Element;
}) {
  return (
    <Each of={props.each} key={props.key}>
      {(item, index) => (
        <View>
          <If when={index() > 0}>
            <Separator inset={props.inset} />
          </If>
          {props.children(item, index)}
        </View>
      )}
    </Each>
  );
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
    // Inner radius = card's --radius minus the row's inset (nested corners stay concentric)
    <View class={`${FORM === "desktop" ? "size-6" : "size-7"} items-center justify-center ${TILE_BG[props.color]}`} style={{ borderRadius: innerRadius("radius", 4) }}>
      <Icon name={props.icon} size="sm" tone="on-scrim" />
    </View>
  );
}

export interface ListItemProps {
  title: string;
  accessibilityLabel?: string;
  subtitle?: string;
  /** A short setting or count on the trailing edge of a navigation row. */
  value?: string;
  /** The left content, usually an `IconTile`. */
  leading?: JSX.Element;
  /** The right content: a value, a switch, a badge, a button and so on. */
  trailing?: JSX.Element;
  /** Tappable, decided at creation and never changing afterwards. */
  onPress?: () => void;
  /** Shows an arrow at the right when tappable (the default). */
  chevron?: boolean;
  disabled?: boolean;
}

/** One row of a grouped list: 52pt minimum on touch devices, 40pt compact on desktop. */
export function ListItem(props: ListItemProps) {
  const desktop = FORM === "desktop";
  const row = desktop ? "min-h-10 flex-row items-center gap-2.5 px-3.5 py-1.5" : "min-h-[52px] flex-row items-center gap-3 px-4 py-2.5";
  const body = () => (
    <>
      {props.leading}
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${desktop ? "text-[14px]" : "text-[17px]"} text-foreground`} classList={{ "line-clamp-1": !props.value, "line-clamp-2": !!props.value }}>{props.title}</Text>
        <If when={props.subtitle}>
          {/* A row's caption is where the counts, sizes and states live, so its digits are equal width (ui/typography's TABULAR) */}
          {(subtitle) => <Text class={`${desktop ? "text-[12px]" : "text-[13px]"} text-muted-foreground line-clamp-2`} style={TABULAR}>{subtitle()}</Text>}
        </If>
      </View>
      <If when={props.value}>
        {(value) => (
          <Text class={`max-w-[45%] ${desktop ? "text-[13px]" : "text-[15px]"} text-right text-muted-foreground line-clamp-2`} style={TABULAR}>{value()}</Text>
        )}
      </If>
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
      accessibilityLabel={props.accessibilityLabel}
      onPress={() => onPress()}
      class={`${row} hover:bg-secondary/60 active:bg-accent focus-visible:bg-highlight/15 disabled:opacity-40`}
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
      <If when={props.title}>{(title) => <Text role="header" class="px-1 text-[13px] font-medium text-muted-foreground">{title()}</Text>}</If>
      <Card>{props.children}</Card>
    </View>
  );
}

/** neutral is ordinary information, outline a label such as a rating or a quality ("TV-14"), highlight a scarce informational emphasis, and success/warning/danger the semantic state colors. */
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
      {/* Badges mostly carry numbers (a rating, an episode count, a title count) and sit in a column: equal-width digits keep them from jittering as they update */}
      <Text class={`text-[12px] font-semibold line-clamp-1 ${look().label}`} style={TABULAR}>
        {props.label}
      </Text>
    </View>
  );
}

/**
 * An empty state.
 *
 * - **Default** (no `mini`): a full-page pattern — a plain symbol, 20 pt title, optional description and actions.
 *   For entire pages and large areas.
 * - **Mini** (`mini`): a single horizontal row — small icon, title and optional action. For sidebars, panel sections and
 *   anything too narrow for the full pattern. Never shows a description; pass children as the inline action button.
 */
export function Empty(props: {
  icon: IconName;
  title: string;
  /** Information only (an error reason, say), without instructions or feature descriptions. Only shown in the default size. */
  description?: string;
  /** A button or two: in the default size they stack below the title; in mini they sit at the row's right. */
  children?: JSX.Element;
  /** Compact single-row layout for tight spaces. */
  mini?: boolean;
}) {
  if (props.mini) {
    return (
      <View class="flex-row items-center gap-3 px-4 py-3">
        <View class="size-9 items-center justify-center rounded-full bg-secondary">
          <Icon name={props.icon} size="sm" tone="muted" />
        </View>
        <Text class="flex-1 text-[15px] text-muted-foreground line-clamp-1">{props.title}</Text>
        {props.children}
      </View>
    );
  }
  return (
    <View class="items-center justify-center gap-3 p-8">
      <Icon name={props.icon} size="xl" tone="muted" />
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
 * The bottom keeps clear of the system gesture bar or navigation bar (the safe area) and, on a phone tab root page (`tabBar`),
 * of the floating bottom bar, since otherwise the centering would cover the whole content area including the part that is covered.
 *
 * The centering is **optical**, not geometric: the free space above and below is split 42 / 58 rather than evenly. Two things make exact centering read as
 * sitting low: the page's content area starts below the status bar and the top bar (so its middle is already below the screen's middle), and a block whose
 * mass is a small icon over one line of text looks lower than it is when placed on the exact middle. The result lands a little above the screen's middle,
 * which is where it looks centered.
 */
const FLEX_42 = { flexGrow: 42 } as const;
const FLEX_58 = { flexGrow: 58 } as const;

export function Centered(props: { tabBar?: boolean; children: JSX.Element }) {
  return (
    <View class="flex-1">
      {/* Weighted spacers rather than one centered box: the ratio is what puts the block above the middle */}
      <View style={FLEX_42} />
      <View class="items-center px-4">{props.children}</View>
      <View style={FLEX_58} />
      <If when={props.tabBar} else={<View class="pb-[env(safe-area-inset-bottom)]" />}>
        <TabBarSpacer />
      </If>
    </View>
  );
}
