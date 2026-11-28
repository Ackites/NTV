// with the selected item on a slightly lighter background. The caller holds the selection (usually the route of the column's first page).
import { type JSX, Text, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { PRESS_TRANSITION, pressSink } from "./press";
import { IconTile, type TileColor } from "./surface";
import type { IconName } from "./icon";

/**
 * The column's width (points, subscribed where read and changing on rotation): 36% of the screen, between 300 and 340 (340 being an iPad split view's default).
 */
export function sidebarWidth(): number {
  return Math.round(Math.min(340, Math.max(300, windowSize().width * 0.36)));
}

export function SidebarCard(props: {
  icon: IconName;
  color: TileColor;
  title: string;
  caption: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <BaseButton
      selected={props.selected}
      accessibilityLabel={`${props.title}，${props.caption}`}
      onPress={() => props.onPress()}
      class="flex-1 gap-2 rounded-(--radius) border border-border p-2.5"
      classList={{ "bg-accent": props.selected, "bg-secondary active:bg-accent": !props.selected }}
      style={PRESS_TRANSITION}
      activeStyle={pressSink()}
    >
      <IconTile icon={props.icon} color={props.color} />
      <View class="gap-0.5">
        <Text class="text-[15px] font-semibold text-foreground line-clamp-1">{props.title}</Text>
        <Text class="text-[13px] text-muted-foreground line-clamp-1">{props.caption}</Text>
      </View>
    </BaseButton>
  );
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
      accessibilityLabel={props.value ? `${props.title}，${props.value}` : props.title}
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
