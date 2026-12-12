// The choice controls: a switch (an iOS style capsule track with a round knob) and a "choose one" row (a row of a grouped list whose options pop up from the bottom on a tap).
// nsh/base's Switch and Select handle pressing, the keyboard, the screen reader and the selected state while the look lives here.
import { Text, View } from "nsh";
import { Select, Switch, Tab, Tabs } from "nsh/base";
import { Icon } from "./icon";
import { PRESS_TRANSITION, touchSlop } from "./interaction";
import { createSelector } from "./selector";
import { BOTTOM_LIST, SHEET_BACKDROP } from "./sheet";
import { TABULAR } from "./typography";

/** A switch of 51×31 points whose track turns accent colored when on. `label` is what the screen reader says is being switched. */
export function Toggle(props: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <Switch
      checked={props.checked}
      onChange={(e) => props.onChange(e.checked)}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      hitSlop={8}
      class="disabled:opacity-40"
      trackClass="h-[31px] w-[51px] justify-center rounded-full bg-secondary checked:bg-highlight transition-colors"
      thumbClass="size-[27px] translate-x-0.5 rounded-full bg-highlight-foreground checked:translate-x-[22px] transition-transform"
    />
  );
}

/** Two to four mutually exclusive views. Tabs owns the indicator, arrow keys and selected state announcement. */
export function SegmentedControl<T extends string>(props: {
  label: string;
  items: readonly { id: T; label: string }[];
  selected: T;
  onSelect: (id: T) => void;
}) {
  const selected = createSelector(() => props.selected);
  const hit = touchSlop(36);
  return (
    <Tabs
      orientation="horizontal"
      accessibilityLabel={props.label}
      class="min-w-0 flex-1 flex-row rounded-full bg-foreground/10 p-0.5"
      indicatorClass="inset-y-0.5 rounded-full bg-segment"
    >
      <Each of={props.items} key={(item) => item.id}>
        {(item) => (
          <Tab
            selected={selected(item().id)}
            accessibilityLabel={item().label}
            onPress={() => props.onSelect(item().id)}
            hitSlop={{ top: hit, bottom: hit }}
            class="min-h-9 min-w-0 flex-1 items-center justify-center rounded-full py-1.5 hover:bg-foreground/5 active:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring"
            style={PRESS_TRANSITION}
          >
            <Text
              class="max-w-full text-sm text-center text-foreground line-clamp-1"
              classList={{ "font-semibold": selected(item().id) }}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
            >
              {item().label}
            </Text>
          </Tab>
        )}
      </Each>
    </Tabs>
  );
}

/** One option: the stored value and the display name. */
export interface ChoiceOption {
  value: string;
  label: string;
}

/** A "choose one" row with the name on the left and the current option on the right; a tap pops the options up from the bottom with the current one in the accent color. */
export function SelectRow(props: {
  label: string;
  value: string;
  options: readonly ChoiceOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const chosen = () => props.options.find((o) => o.value === props.value)?.label ?? "";
  return (
    <Select
      items={props.options.map((o) => ({ value: o.value, title: o.label }))}
      value={props.value}
      onChange={(e) => {
        if (e.value !== null && e.value !== props.value) props.onChange(e.value);
      }}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      backdropClass={SHEET_BACKDROP}
      popupClass={`max-h-[70%] ${BOTTOM_LIST}`}
      itemClass="min-h-[52px] justify-center px-4 text-[17px] text-foreground focus:bg-accent selected:text-highlight"
      trigger={
        <View class="min-h-[52px] flex-row items-center gap-3 px-4 py-2.5 active:bg-accent disabled:opacity-40" style={PRESS_TRANSITION}>
          <Text class="flex-1 text-[17px] text-foreground line-clamp-1">{props.label}</Text>
          <Text class="shrink text-[17px] text-muted-foreground line-clamp-1" style={TABULAR}>{chosen()}</Text>
          <Icon name="chevron-down" size="sm" tone="muted" />
        </View>
      }
    />
  );
}
