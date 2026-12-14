// Choice controls: Toggle switch, SegmentedControl, and SelectRow (anchored popover on desktop, bottom sheet on mobile).
// `nsh/base`'s Switch, Tabs, and Select own keyboard navigation, accessibility roles, and selection state.
import { Text, View } from "nsh";
import { Select, Switch, Tab, Tabs } from "nsh/base";
import { Icon } from "./icon";
import { PRESS_TRANSITION, touchSlop } from "./interaction";
import { FORM } from "./layout";
import { createSelector } from "./selector";
import { BOTTOM_LIST, SHEET_BACKDROP } from "./sheet";
import { TABULAR } from "./typography";

/** Capsule switch whose track turns success-green when enabled (compact on desktop, 51x31pt on touch). */
export function Toggle(props: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }) {
  const desktop = FORM === "desktop";
  return (
    <Switch
      checked={props.checked}
      onChange={(e) => props.onChange(e.checked)}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      hitSlop={desktop ? 0 : 8}
      class="rounded-full focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
      trackClass={
        desktop
          ? "h-[22px] w-[38px] justify-center rounded-full bg-secondary checked:bg-success transition-colors"
          : "h-[31px] w-[51px] justify-center rounded-full bg-secondary checked:bg-success transition-colors"
      }
      thumbClass={
        desktop
          ? "size-[18px] translate-x-0.5 rounded-full bg-scrim-foreground checked:translate-x-[18px] transition-transform"
          : "size-[27px] translate-x-0.5 rounded-full bg-scrim-foreground checked:translate-x-[22px] transition-transform"
      }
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
  const desktop = FORM === "desktop";
  const selected = createSelector(() => props.selected);
  const hit = touchSlop(desktop ? 28 : 36);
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
            hitSlop={hit > 0 ? { top: hit, bottom: hit } : undefined}
            class={`${desktop ? "min-h-7 py-1" : "min-h-9 py-1.5"} min-w-0 flex-1 items-center justify-center rounded-full hover:bg-foreground/5 active:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring`}
            style={PRESS_TRANSITION}
          >
            <Text
              class={`max-w-full ${desktop ? "text-[13px]" : "text-sm"} text-center text-foreground line-clamp-1`}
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

/** Choose-one row: anchored dropdown popup on desktop, bottom option sheet on phone and tablet. */
export function SelectRow(props: {
  label: string;
  value: string;
  options: readonly ChoiceOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const desktop = FORM === "desktop";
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
      placement={desktop ? "bottom" : undefined}
      align={desktop ? "end" : undefined}
      offset={desktop ? 4 : undefined}
      backdropClass={desktop ? "bg-transparent" : SHEET_BACKDROP}
      popupClass={
        desktop
          ? "min-w-48 max-h-[60%] rounded-(--radius) border border-border bg-popover p-1 shadow-lg"
          : `max-h-[70%] ${BOTTOM_LIST}`
      }
      itemClass={
        desktop
          ? "min-h-8 justify-center rounded-md px-3 text-[14px] text-popover-foreground hover:bg-accent focus:bg-accent selected:text-highlight"
          : "min-h-[52px] justify-center px-4 text-[17px] text-foreground focus:bg-accent selected:text-highlight"
      }
      trigger={
        <View
          class={`${desktop ? "min-h-10 gap-2.5 px-3.5 py-1.5" : "min-h-[52px] gap-3 px-4 py-2.5"} flex-row items-center hover:bg-secondary/60 active:bg-accent focus-visible:bg-highlight/15 disabled:opacity-40`}
          style={PRESS_TRANSITION}
        >
          <Text class={`flex-1 ${desktop ? "text-[14px]" : "text-[17px]"} text-foreground line-clamp-1`}>{props.label}</Text>
          <Text class={`shrink ${desktop ? "text-[13px]" : "text-[17px]"} text-muted-foreground line-clamp-1`} style={TABULAR}>
            {chosen()}
          </Text>
          <Icon name="chevron-down" size="sm" tone="muted" />
        </View>
      }
    />
  );
}
