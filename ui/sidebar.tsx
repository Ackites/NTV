// The left column of a split page (a tablet's "我的", styled after an iPad's settings): grouped lists with bold headers on a slightly lighter background,
// with the selected item on a slightly lighter background. The caller holds the selection (usually the route of the column's first page).
import { type JSX, Text, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { PRESS_TRANSITION } from "./interaction";
import { FORM } from "./layout";
import { IconTile, type TileColor } from "./surface";
import type { IconName } from "./icon";
import { t } from "../lib/i18n";

/**
 * The sidebar's width (points, reactive on resize/rotation):
 * - Desktop: 22% of the window clamped to 220..256pt (subordinate to the content workspace).
 * - Tablet: 36% of the screen clamped to 300..340pt (iPad split-view Settings proportion).
 */
export function sidebarWidth(): number {
  const w = windowSize().width;
  if (FORM === "desktop") return Math.round(Math.min(256, Math.max(220, w * 0.22)));
  return Math.round(Math.min(340, Math.max(300, w * 0.36)));
}

/** A group: bold header on tablet Settings, compact section label on desktop sidebar. */
export function SidebarSection(props: { title: string; children: JSX.Element }) {
  const desktop = FORM === "desktop";
  return (
    <View class={desktop ? "gap-0.5" : "gap-1"}>
      <Text
        class={
          desktop
            ? "px-2.5 pb-1 text-[12px] font-semibold text-muted-foreground"
            : "px-3 pb-1 text-[22px] font-bold text-foreground"
        }
      >
        {props.title}
      </Text>
      {props.children}
    </View>
  );
}

/** A row: a colored icon tile, the name and a muted value at the right, with hover, focus ring, and selected background. */
export function SidebarItem(props: {
  icon: IconName;
  color: TileColor;
  title: string;
  value?: string;
  selected: boolean;
  onPress: () => void;
}) {
  const desktop = FORM === "desktop";
  return (
    <BaseButton
      selected={props.selected}
      accessibilityLabel={props.value ? t("common.label_value", { label: props.title, value: props.value }) : props.title}
      onPress={() => props.onPress()}
      class={`${desktop ? "min-h-9 gap-2.5 rounded-[8px] px-2.5 py-1.5" : "min-h-12 gap-3 rounded-[12px] px-3 py-2"} flex-row items-center focus-visible:ring-2 focus-visible:ring-ring`}
      classList={{ "bg-accent": props.selected, "hover:bg-secondary/70 active:bg-secondary": !props.selected }}
      style={PRESS_TRANSITION}
    >
      <IconTile icon={props.icon} color={props.color} />
      <Text class={`flex-1 ${desktop ? "text-[14px]" : "text-[17px]"} text-foreground line-clamp-1`}>{props.title}</Text>
      <If when={props.value}>
        {(value) => <Text class={`max-w-28 ${desktop ? "text-[12px]" : "text-[15px]"} text-muted-foreground line-clamp-1`}>{value()}</Text>}
      </If>
    </BaseButton>
  );
}
