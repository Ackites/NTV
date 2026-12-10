// The choice controls: a switch (an iOS style capsule track with a round knob) and a "choose one" row (a row of a grouped list whose options pop up from the bottom on a tap).
// nsh/base's Switch and Select handle pressing, the keyboard, the screen reader and the selected state while the look lives here.
import { Text, View } from "nsh";
import { Select, Switch } from "nsh/base";
import { Icon } from "./icon";
import { PRESS_TRANSITION } from "./interaction";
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
