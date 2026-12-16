// The containers and lists (grouped lists): dark grey rounded groups, dividers running from the text to the content's right edge, colored icon tiles, badges and empty states.
import { type JSX, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "./icon";
import { focusRingClass, pressTransition } from "./interaction";
import { FORM, innerRadius, isTv } from "./layout";
import { GAP, LAYOUT_SPACE, PAD, PAD_X, PAD_Y, SPACE } from "./spacing";
import { TabBarSpacer } from "./tab-layout";
import { TABULAR } from "./typography";

/** A card: a dark grey background and the theme's radii, with `padded` adding container padding (16pt). */
export function Card(props: { children: JSX.Element; padded?: boolean; class?: string; testID?: string }) {
  return (
    <View
      testID={props.testID}
      class={`overflow-hidden rounded-(--radius) bg-card ${props.padded ? LAYOUT_SPACE.cardPadding : ""} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

/**
 * A row separator:
 * - Phone/tablet: 1px hairline whose right end lines up with row content (`inset` starts under text past `IconTile`).
 * - Desktop: omitted so grouped card rows sit flush edge-to-edge without hairline noise or inner moats.
 */
export function Separator(props: { inset?: boolean }) {
  if (FORM === "desktop" || isTv()) return null;
  return <View class={`mr-4 h-px bg-border ${props.inset ? "ml-[60px]" : "ml-4"}`} />;
}

/** Renders `each` inside a card or list: flush full-bleed rows on desktop/TV (no hairlines or inner gap moat), `Separator` hairlines on phone/tablet. */
export function DividedList<T>(props: {
  each: readonly T[];
  key?: "index" | ((item: T, index: number) => unknown);
  inset?: boolean;
  children: (item: () => T, index: () => number) => JSX.Element;
}) {
  if (FORM === "desktop" || isTv()) {
    return (
      <View>
        <Each of={props.each} key={props.key}>
          {(item, index) => <View>{props.children(item, index)}</View>}
        </Each>
      </View>
    );
  }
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

/** Semantic tile background classes shared by `IconTile` and desktop Settings category badges. */
export const TILE_BG: Record<TileColor, string> = {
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

/**
 * Leading icon badge for list rows:
 * - Desktop: macOS/iOS-style semantic colored concentric tile (`TILE_BG[color]` + crisp white `on-scrim` glyph) when active,
 *   and quiet monochrome `bg-secondary` + muted glyph when `color === "gray"` so unconfigured/inactive items stay calm.
 * - Phone/tablet: colored rounded tile with white icon (iOS Settings idiom).
 */
export function IconTile(props: { icon: IconName; color: TileColor }) {
  if (FORM === "desktop") {
    const inactive = () => props.color === "gray";
    return (
      <View
        testID="desktop-icon-tile"
        class={`size-7 items-center justify-center ${inactive() ? "bg-secondary" : TILE_BG[props.color]}`}
        style={{ borderRadius: innerRadius("radius", SPACE.tight) }}
      >
        <Icon name={props.icon} size="sm" tone={inactive() ? "muted" : "on-scrim"} />
      </View>
    );
  }
  return (
    // Inner radius = card's --radius minus the row's inset (nested corners stay concentric)
    <View class={`size-7 items-center justify-center ${TILE_BG[props.color]}`} style={{ borderRadius: innerRadius("radius", SPACE.tight) }}>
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
  selected?: boolean;
  disabled?: boolean;
}

/** One row of a grouped list: 52pt minimum on touch devices, full-bleed 44pt row on desktop with translucent hover wash (suppressing disclosure chevrons unless explicitly requested). */
export function ListItem(props: ListItemProps) {
  const desktop = FORM === "desktop";
  const tv = isTv();
  const row = desktop
    ? `min-h-11 flex-row items-center ${LAYOUT_SPACE.rowColumns} ${PAD_X.container} ${PAD_Y.compact}`
    : `min-h-[52px] flex-row items-center ${LAYOUT_SPACE.rowColumns} ${PAD_X.container} ${PAD_Y.compact}`;
  const showChevron = () => !!props.onPress && (desktop || tv ? props.chevron === true : props.chevron !== false);
  const body = () => (
    <>
      {props.leading}
      <View class={`min-w-0 flex-1 ${LAYOUT_SPACE.titleLockup}`}>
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
      <If when={showChevron()}>
        <Icon name="forward" size="sm" tone="muted" />
      </If>
    </>
  );
  const onPress = props.onPress;
  if (!onPress) return <View class={row}>{body()}</View>;
  return (
    <BaseButton
      selected={props.selected}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onPress={() => onPress()}
      class={`${row} ${desktop ? "focus-visible:ring-2 focus-visible:ring-ring" : tv ? `${focusRingClass()} focus-visible:bg-foreground/10` : "focus-visible:bg-highlight/15"} disabled:opacity-40`}
      classList={
        desktop || tv
          ? {
              "bg-foreground/8": !!props.selected,
              "hover:bg-foreground/4 active:bg-foreground/8": !props.selected,
            }
          : {
              "bg-accent/80": !!props.selected,
              "hover:bg-secondary/60 active:bg-accent": !props.selected,
            }
      }
      style={pressTransition()}
    >
      {body()}
    </BaseButton>
  );
}

/** A group: muted header aligned with the card's left edge over a full-bleed rounded `bg-card` container. */
export function ListSection(props: { title?: string; children: JSX.Element; class?: string }) {
  return (
    <View class={`${LAYOUT_SPACE.labelToBody} ${props.class ?? ""}`}>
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
    // Vertical 2pt (`PAD_Y.micro`) is a documented optical exception for compact 12pt status badges.
    <View class={`rounded-[5px] ${PAD_X.compact} ${PAD_Y.micro} ${look().frame} ${props.class ?? ""}`}>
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
  /** A button or two: in the default size they sit below the title (one centered row on desktop, stacked on touch); in mini they sit at the row's right. */
  children?: JSX.Element;
  /** Compact single-row layout for tight spaces. */
  mini?: boolean;
}) {
  if (props.mini) {
    return (
      <View class={`flex-row items-center ${GAP.element} ${PAD_X.container} ${PAD_Y.element}`}>
        <View class="size-9 items-center justify-center rounded-full bg-secondary">
          <Icon name={props.icon} size="sm" tone="muted" />
        </View>
        <Text class="flex-1 text-[15px] text-muted-foreground line-clamp-1">{props.title}</Text>
        {props.children}
      </View>
    );
  }
  return (
    <View class={`items-center justify-center ${GAP.element} ${PAD.region}`}>
      <Icon name={props.icon} size="xl" tone="muted" />
      <Text class="text-[20px] font-semibold text-foreground text-center">{props.title}</Text>
      <If when={props.description}>
        {(description) => <Text class="text-[15px] text-muted-foreground text-center">{description()}</Text>}
      </If>
      {/* No empty block without actions: an empty block would take a gap too and push everything up.
          Desktop actions hug their labels in one centered row; touch layouts stack them at the widest one's width. */}
      <If when={props.children}>
        {(children) => (
          <View class={FORM === "desktop" || isTv() ? `flex-row flex-wrap items-center justify-center ${LAYOUT_SPACE.actionRow} pt-2` : "pt-2"}>
            {children()}
          </View>
        )}
      </If>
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
