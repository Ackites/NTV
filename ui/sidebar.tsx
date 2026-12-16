// Sidebar primitives shared by the tablet's iPad-style "我的" column (colored IconTiles) and the desktop's
// borderless navigation sidebar (monochrome browse icons + pinned bottom Settings) and two-column Settings category rail
// (compact macOS-style colored badges). Desktop rails delegate selection indicator motion to `nsh/base`'s native
// `<Tabs orientation="vertical">` UI-thread `.follow()` spring so sliding across any distance or nested section never
// stalls or gets interrupted by JS layout re-reports.
import { context, type JSX, Text, View, windowSize } from "nsh";
import { Button as BaseButton, Tab, Tabs } from "nsh/base";
import { t } from "../lib/i18n";
import { Icon, type IconName } from "./icon";
import { pressTransition } from "./interaction";
import { FORM } from "./layout";
import { GAP, LAYOUT_SPACE, PAD_X, PAD_Y } from "./spacing";
import { Badge, type BadgeVariant, IconTile, TILE_BG, type TileColor } from "./surface";
import { TABULAR } from "./typography";

const InSidebarRail = context<boolean>(false);

/**
 * Primary sidebar width (points, reactive on resize/rotation):
 * - Desktop: 18% of the window clamped to 216..240pt (subordinate to the content workspace).
 * - Tablet: 36% of the screen clamped to 300..340pt (iPad split-view Settings proportion).
 */
export function sidebarWidth(): number {
  const w = windowSize().width;
  if (FORM === "desktop") return Math.round(Math.min(240, Math.max(216, w * 0.18)));
  return Math.round(Math.min(340, Math.max(300, w * 0.36)));
}

/** Width (points) of the desktop two-column Settings category column inside the right content pane. */
export function desktopSettingsWidth(): number {
  const w = windowSize().width;
  return Math.round(Math.min(248, Math.max(216, w * 0.19)));
}

/**
 * Desktop sidebar container backed by `nsh/base`'s native vertical `<Tabs>` indicator (`View::follow`), gliding smoothly
 * on the UI thread across direct children, flex spacers, and nested `SidebarSection`s while snapping on first mount,
 * relayout, visibility changes, and under `reduceMotion()`.
 */
export function SidebarRail(props: {
  children: JSX.Element;
  class?: string;
  /** Horizontal inset classes aligning the vertical indicator pill with the rail's horizontal padding (default `inset-x-2`). */
  indicatorInset?: string;
  accessibilityLabel?: string;
  testID?: string;
}) {
  if (FORM !== "desktop") {
    return (
      <View testID={props.testID} class={props.class}>
        {props.children}
      </View>
    );
  }
  const inset = props.indicatorInset ?? "inset-x-2";
  return (
    <InSidebarRail.Provider value={true}>
      <Tabs
        testID={props.testID}
        orientation="vertical"
        accessibilityLabel={props.accessibilityLabel}
        indicatorClass={`${inset} rounded-[8px] bg-accent/80`}
        class={props.class}
      >
        {props.children}
      </Tabs>
    </InSidebarRail.Provider>
  );
}

/** A group: bold header on tablet Settings, compact muted label on desktop sidebar/settings. */
export function SidebarSection(props: { title: string; children: JSX.Element }) {
  const desktop = FORM === "desktop";
  return (
    // Sibling items sit 4pt apart (`GAP.tight`); header `pb-1` + `gap-1` yields 8pt (`SPACE.compact`) from heading to first item.
    <View class={GAP.tight}>
      <Text
        role="header"
        class={
          desktop
            ? `${PAD_X.element} pb-1 text-[12px] font-semibold text-muted-foreground`
            : `${PAD_X.element} pb-1 text-[22px] font-bold text-foreground`
        }
      >
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

/**
 * Navigation item row:
 * - Desktop: monochrome `<Icon>` glyph (`16pt` centered in a `20pt` lane to keep the `52pt` sidebar label spine exact)
 *   when `color` is omitted (main browse sidebar), or a compact macOS-style `24pt` rounded-`[6px]` colored badge (`TILE_BG[color]`
 *   + white `on-scrim` glyph) when `color` is provided (Settings category rail). Renders as a native `<Tab>` inside
 *   `SidebarRail` so the indicator glides on the UI thread with smooth 150ms hover/active washes.
 * - Tablet: colored IconTile, 17pt label, and muted trailing caption.
 */
export function SidebarItem(props: {
  icon: IconName;
  color?: TileColor;
  title: string;
  value?: string;
  badge?: string;
  badgeVariant?: BadgeVariant;
  dot?: boolean;
  selected: boolean;
  onPress: () => void;
}) {
  const desktop = FORM === "desktop";
  const inRail = desktop && InSidebarRail();
  const a11ySuffix = () => props.badge ?? props.value;
  const label = () =>
    a11ySuffix() ? t("common.label_value", { label: props.title, value: a11ySuffix()! }) : props.title;

  const content = () => (
    <>
      <If when={desktop} else={<IconTile icon={props.icon} color={props.color ?? "gray"} />}>
        <If
          when={props.color}
          else={
            <View testID={`sidebar-icon-${props.icon}`} class="w-5 items-center justify-center">
              <Icon name={props.icon} size="sm" tone={props.selected ? "foreground" : "muted"} />
            </View>
          }
        >
          {(color) => (
            <View
              testID={`sidebar-tile-${props.icon}`}
              class={`size-6 items-center justify-center rounded-[6px] ${TILE_BG[color()]}`}
            >
              <Icon name={props.icon} size="sm" tone="on-scrim" />
            </View>
          )}
        </If>
      </If>
      <Text
        class={`flex-1 ${desktop ? "text-[14px]" : "text-[17px]"} text-foreground line-clamp-1`}
        classList={{ "font-semibold": desktop && props.selected }}
      >
        {props.title}
      </Text>
      <If when={props.dot && !props.badge}>
        <View class="size-2 rounded-full bg-highlight" />
      </If>
      <If when={props.badge}>
        {(badge) => <Badge label={badge()} variant={props.badgeVariant ?? "highlight"} />}
      </If>
      <If when={!props.badge && props.value}>
        {(value) => (
          <Text
            class={`max-w-28 ${desktop ? "text-[12px]" : "text-[15px]"} text-muted-foreground line-clamp-1`}
            style={TABULAR}
          >
            {value()}
          </Text>
        )}
      </If>
    </>
  );

  if (inRail) {
    return (
      <Tab
        selected={props.selected}
        accessibilityLabel={label()}
        onPress={() => props.onPress()}
        class={`min-h-9 ${LAYOUT_SPACE.rowColumns} flex-row items-center rounded-[8px] ${PAD_X.element} ${PAD_Y.tight} focus-visible:ring-2 focus-visible:ring-ring`}
        classList={{
          "hover:bg-foreground/4 active:bg-foreground/8": !props.selected,
        }}
        style={pressTransition()}
      >
        {content()}
      </Tab>
    );
  }

  return (
    <BaseButton
      selected={props.selected}
      accessibilityLabel={label()}
      onPress={() => props.onPress()}
      class={`${desktop ? `min-h-9 ${LAYOUT_SPACE.rowColumns} rounded-[8px] ${PAD_X.element} ${PAD_Y.tight}` : `min-h-12 ${LAYOUT_SPACE.rowColumns} rounded-[12px] ${PAD_X.element} ${PAD_Y.compact}`} flex-row items-center focus-visible:ring-2 focus-visible:ring-ring`}
      classList={
        desktop
          ? {
              "bg-accent/80": props.selected,
              "hover:bg-foreground/4 active:bg-foreground/8": !props.selected,
            }
          : { "bg-accent": props.selected, "hover:bg-secondary/70 active:bg-secondary": !props.selected }
      }
      style={pressTransition()}
    >
      {content()}
    </BaseButton>
  );
}
