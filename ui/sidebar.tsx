// The left column of a split page (a tablet's "我的", styled after an iPad's settings): grouped lists with bold headers on a slightly lighter background,
// with the selected item on a slightly lighter background. The caller holds the selection (usually the route of the column's first page).
import { type JSX, Text, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { PRESS_TRANSITION } from "./interaction";
import { IconTile, type TileColor } from "./surface";
import type { IconName } from "./icon";
import { t } from "../lib/i18n";

/**
 * The column's width (points, subscribed where read and changing on rotation): 36% of the screen, between 300 and 340 (340 being an iPad split view's default).
 * It is 340 sideways while an upright tablet gets a narrower one, leaving the right column more room.
 */
export function sidebarWidth(): number {
  return Math.round(Math.min(340, Math.max(300, windowSize().width * 0.36)));
}

/** A group: a bold header over a column of rows (with `SidebarItem` drawing the dividers itself). */
export function SidebarSection(props: { title: string; children: JSX.Element }) {
  return (
    <View class="gap-1">
      <Text class="px-3 pb-1 text-[22px] font-bold text-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

/** A row: a colored icon tile, the name and a grey value at the right (the plugin in use, a count), with a background when selected. */
export function SidebarItem(props: {
  icon: IconName;
  color: TileColor;
  title: string;
  value?: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <BaseButton
      selected={props.selected}
      accessibilityLabel={props.value ? t("common.label_value", { label: props.title, value: props.value }) : props.title}
      onPress={() => props.onPress()}
      class="min-h-12 flex-row items-center gap-3 rounded-[12px] px-3 py-2"
      classList={{ "bg-accent": props.selected, "active:bg-secondary": !props.selected }}
      style={PRESS_TRANSITION}
    >
      <IconTile icon={props.icon} color={props.color} />
      <Text class="flex-1 text-[17px] text-foreground line-clamp-1">{props.title}</Text>
      <If when={props.value}>
        {(value) => <Text class="max-w-32 text-[15px] text-muted-foreground line-clamp-1">{value()}</Text>}
      </If>
    </BaseButton>
  );
}
