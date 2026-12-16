// Sidebar primitives shared by:
// - Tablet: iPad-style "我的" column (colored IconTiles).
// - Desktop: borderless navigation sidebar (monochrome browse icons + pinned bottom Settings) and two-column Settings category rail
//   (compact macOS-style colored badges).
// - TV: 10-foot overscan-safe borderless navigation rail (`208pt`) and Settings category rail with 3pt bright D-pad focus rings.
// Desktop and TV rails delegate selection indicator motion to `nsh/base`'s native `<Tabs orientation="vertical">` UI-thread
// `.follow()` spring so sliding across any distance or nested section never stalls or gets interrupted by JS layout re-reports.
import { context, type JSX, Text, View, windowSize } from "nsh";
import { Button as BaseButton, Tab, Tabs } from "nsh/base";
import { t } from "../lib/i18n";
import { Icon, type IconName } from "./icon";
import { focusRingClass, pressTransition } from "./interaction";
import { FORM, isTv } from "./layout";
import { GAP, LAYOUT_SPACE, PAD_X, PAD_Y } from "./spacing";
import { Badge, type BadgeVariant, IconTile, TILE_BG, type TileColor } from "./surface";
import { TABULAR } from "./typography";

const InSidebarRail = context<boolean>(false);

/** Fixed 10-foot left navigation rail width on TV (points). */
const TV_SIDEBAR_WIDTH = 208;

/**
 * Primary sidebar width (points, reactive on resize/rotation):
 * - TV: fixed 208pt 10-foot left navigation rail.
 * - Desktop: 18% of the window clamped to 216..240pt (subordinate to the content workspace).
 * - Tablet: 36% of the screen clamped to 300..340pt (iPad split-view Settings proportion).
 */
export function sidebarWidth(): number {
  if (isTv()) return TV_SIDEBAR_WIDTH;
  const w = windowSize().width;
  if (FORM === "desktop") return Math.round(Math.min(240, Math.max(216, w * 0.18)));
  return Math.round(Math.min(340, Math.max(300, w * 0.36)));
}

/** Width (points) of the desktop/TV two-column Settings category column inside the right content pane. */
export function desktopSettingsWidth(): number {
  const w = windowSize().width;
  if (isTv()) return Math.round(Math.min(232, Math.max(200, w * 0.22)));
  return Math.round(Math.min(248, Math.max(216, w * 0.19)));
}

/**
 * Desktop & TV sidebar container backed by `nsh/base`'s native vertical `<Tabs>` indicator (`View::follow`), gliding smoothly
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
  const tv = isTv();
  if (FORM !== "desktop" && !tv) {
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
        indicatorClass={`${inset} ${tv ? "rounded-[10px] bg-accent/90" : "rounded-[8px] bg-accent/80"}`}
        class={props.class}
      >
        {props.children}
      </Tabs>
    </InSidebarRail.Provider>
  );
}

/** A group: bold header on tablet Settings, compact muted label on desktop and TV sidebar/settings. */
export function SidebarSection(props: { title: string; children: JSX.Element }) {
  const desktop = FORM === "desktop";
  const tv = isTv();
  return (
    // Sibling items sit 4pt apart (`GAP.tight`); header `pb-1` + `gap-1` yields 8pt (`SPACE.compact`) from heading to first item.
    <View class={GAP.tight}>
      <Text
        role="header"
        class={
          desktop
            ? `${PAD_X.element} pb-1 text-[12px] font-semibold text-muted-foreground`
            : tv
              ? `${PAD_X.element} pb-1 text-[13px] font-semibold text-muted-foreground`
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
 *   + white `on-scrim` glyph) when `color` is provided (Settings category rail).
 * - TV: spacious 10-foot `min-h-11` (`44pt`) row with `16px` text, monochrome rail icons or colored Settings badges,
 *   and crisp 3pt bright D-pad focus ring (`focus-visible:ring-[3px] focus-visible:ring-foreground`).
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
  const tv = isTv();
  const railStyle = desktop || tv;
  const inRail = railStyle && InSidebarRail();
  const a11ySuffix = () => props.badge ?? props.value;
  const label = () =>
    a11ySuffix() ? t("common.label_value", { label: props.title, value: a11ySuffix()! }) : props.title;

  const content = () => (
    <>
      <If when={railStyle} else={<IconTile icon={props.icon} color={props.color ?? "gray"} />}>
        <If
          when={props.color}
          else={
            <View testID={`sidebar-icon-${props.icon}`} class="w-5 items-center justify-center">
              <Icon name={props.icon} size={tv ? "md" : "sm"} tone={props.selected ? "foreground" : "muted"} />
            </View>
          }
        >
          {(color) => (
            <View
              testID={`sidebar-tile-${props.icon}`}
              class={`${tv ? "size-7 rounded-[7px]" : "size-6 rounded-[6px]"} items-center justify-center ${TILE_BG[color()]}`}
            >
              <Icon name={props.icon} size="sm" tone="on-scrim" />
            </View>
          )}
        </If>
      </If>
      <Text
        class={`flex-1 ${desktop ? "text-[14px]" : tv ? "text-[16px]" : "text-[17px]"} text-foreground line-clamp-1`}
        classList={{ "font-semibold": railStyle && props.selected }}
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
            class={`max-w-28 ${desktop ? "text-[12px]" : tv ? "text-[13px]" : "text-[15px]"} text-muted-foreground line-clamp-1`}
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
        class={`${tv ? `min-h-11 rounded-[10px] ${PAD_X.element} ${PAD_Y.compact}` : `min-h-9 rounded-[8px] ${PAD_X.element} ${PAD_Y.tight}`} ${LAYOUT_SPACE.rowColumns} flex-row items-center ${focusRingClass()}`}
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
      class={`${desktop ? `min-h-9 ${LAYOUT_SPACE.rowColumns} rounded-[8px] ${PAD_X.element} ${PAD_Y.tight}` : `min-h-12 ${LAYOUT_SPACE.rowColumns} rounded-[12px] ${PAD_X.element} ${PAD_Y.compact}`} flex-row items-center ${focusRingClass()}`}
      classList={
        railStyle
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
