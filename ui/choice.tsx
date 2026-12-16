// Choice controls: Toggle switch, SegmentedControl (with native sliding indicator across desktop, tablet, and phone),
// and SelectRow (anchored popover with subtle scale+fade on desktop, bottom sheet on mobile).
// `nsh/base`'s Switch, Tabs, and Select own keyboard navigation, accessibility roles, and selection state.
import { reduceMotion, Text, View, type ViewStyle } from "nsh";
import { Select, Switch, Tab, Tabs } from "nsh/base";
import { Icon } from "./icon";
import { focusRingClass, pressTransition, touchSlop } from "./interaction";
import { FORM, isTv } from "./layout";
import { transition } from "./motion";
import { createSelector } from "./selector";
import { BOTTOM_LIST, SHEET_BACKDROP } from "./sheet";
import { LAYOUT_SPACE, PAD, PAD_X, PAD_Y } from "./spacing";
import { TABULAR } from "./typography";

const SWITCH_COLOR_TRANSITION: ViewStyle = transition("background-color", "snap");
const SWITCH_THUMB_TRANSITION: ViewStyle = transition("transform", "snap");

const POPUP_ENTER_STYLE: ViewStyle = {
  ...transition("opacity, transform", "enter"),
  transformOrigin: "top right",
};
const POPUP_STARTING_STYLE: ViewStyle = {
  opacity: 0,
  transform: [{ scale: 0.97 }],
};
const POPUP_ENDING_STYLE: ViewStyle = {
  ...POPUP_STARTING_STYLE,
  ...transition("opacity, transform", "exit"),
};

/** Capsule switch whose track turns success-green when enabled (compact 38×22pt on desktop, 51×31pt on touch; honors `reduceMotion()`). */
export function Toggle(props: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }) {
  const desktop = FORM === "desktop";
  return (
    <Switch
      checked={props.checked}
      onChange={(e) => props.onChange(e.checked)}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      hitSlop={desktop || isTv() ? 0 : 8}
      class={`rounded-full ${focusRingClass()} disabled:opacity-40`}
      trackClass={
        desktop
          ? "h-[22px] w-[38px] justify-center rounded-full bg-secondary checked:bg-success"
          : "h-[31px] w-[51px] justify-center rounded-full bg-secondary checked:bg-success transition-colors"
      }
      trackStyle={desktop && !reduceMotion() ? SWITCH_COLOR_TRANSITION : undefined}
      thumbClass={
        desktop
          ? "size-[18px] translate-x-0.5 rounded-full bg-scrim-foreground checked:translate-x-[18px]"
          : "size-[27px] translate-x-0.5 rounded-full bg-scrim-foreground checked:translate-x-[22px] transition-transform"
      }
      thumbStyle={desktop && !reduceMotion() ? SWITCH_THUMB_TRANSITION : undefined}
    />
  );
}

/**
 * Two to five mutually exclusive views or filters. `Tabs` owns arrow keys, focus, selection announcement,
 * and the native UI-thread sliding selection pill (`indicatorClass`, automatically snapping under `reduceMotion()`).
 * - Desktop: comfortable 32pt height, hugs tab labels (`self-start`) by default (pass `hug={false}` to stretch), sliding active pill.
 * - Phone/tablet: full-width 36pt touch layout with sliding active pill.
 */
export function SegmentedControl<T extends string>(props: {
  label: string;
  items: readonly { id: T; label: string }[];
  selected: T;
  onSelect: (id: T) => void;
  /** Desktop only: hug tab label widths (true by default on desktop; pass false to stretch evenly across the row). */
  hug?: boolean;
  /** Optional testID on the desktop `Tabs` capsule container. */
  testID?: string;
}) {
  const desktop = FORM === "desktop";
  const selected = createSelector(() => props.selected);
  const hug = () => desktop && props.hug !== false;
  const hit = touchSlop(desktop ? 32 : 36);
  return (
    <Tabs
      testID={desktop ? (props.testID ?? "segmented-control") : undefined}
      orientation="horizontal"
      accessibilityLabel={props.label}
      // 2pt (`PAD.micro`) optical rim inside the capsule track so the sliding active pill clears the outer frame cleanly.
      class={`min-w-0 ${hug() ? "self-start" : "flex-1"} flex-row rounded-full bg-foreground/10 ${PAD.micro}`}
      indicatorClass="inset-y-0.5 rounded-full bg-segment"
    >
      <Each of={props.items} key={(item) => item.id}>
        {(item) => (
          <Tab
            selected={selected(item().id)}
            accessibilityLabel={item().label}
            onPress={() => props.onSelect(item().id)}
            hitSlop={hit > 0 ? { top: hit, bottom: hit } : undefined}
            class={`${desktop ? (hug() ? `min-h-8 ${PAD_X.container} ${PAD_Y.tight}` : `min-h-8 min-w-0 flex-1 ${PAD_Y.tight}`) : `min-h-9 min-w-0 flex-1 ${PAD_Y.compact}`} items-center justify-center rounded-full ${focusRingClass()}`}
            classList={{
              "hover:bg-foreground/5 active:bg-foreground/10": !selected(item().id),
            }}
            style={pressTransition()}
          >
            <Text
              class={`max-w-full ${desktop ? "text-[13px]" : "text-sm"} text-center line-clamp-1`}
              classList={{
                "font-semibold text-foreground": selected(item().id),
                "text-foreground/75": desktop && !selected(item().id),
                "text-foreground": !desktop && !selected(item().id),
              }}
              adjustsFontSizeToFit={!hug()}
              minimumFontScale={hug() ? undefined : 0.85}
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

/** Choose-one row: anchored dropdown popup with subtle scale+fade (`0.97 -> 1`, instant under `reduceMotion()`) on desktop, bottom sheet on phone and tablet. */
export function SelectRow(props: {
  label: string;
  value: string;
  options: readonly ChoiceOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const desktop = FORM === "desktop";
  const tv = isTv();
  const popover = desktop || tv;
  const chosen = () => props.options.find((o) => o.value === props.value)?.label ?? "";
  const animatePopup = () => popover && !reduceMotion();
  return (
    <Select
      items={props.options.map((o) => ({ value: o.value, title: o.label }))}
      value={props.value}
      onChange={(e) => {
        if (e.value !== null && e.value !== props.value) props.onChange(e.value);
      }}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      placement={popover ? "bottom" : undefined}
      align={popover ? "end" : undefined}
      offset={popover ? 4 : undefined}
      margin={popover ? 24 : undefined}
      backdropClass={popover ? "bg-transparent" : SHEET_BACKDROP}
      popupClass={
        popover
          ? `${tv ? "w-52" : "w-44"} max-h-[60%] rounded-(--radius) border border-border bg-popover ${PAD.tight} shadow-lg`
          : `max-h-[70%] ${BOTTOM_LIST}`
      }
      popupStyle={animatePopup() ? POPUP_ENTER_STYLE : undefined}
      popupStartingStyle={animatePopup() ? POPUP_STARTING_STYLE : undefined}
      popupEndingStyle={animatePopup() ? POPUP_ENDING_STYLE : undefined}
      itemClass={
        desktop
          ? `min-h-8 justify-center rounded-[8px] ${PAD_X.element} text-[14px] text-popover-foreground hover:bg-foreground/6 focus:bg-foreground/6 active:bg-foreground/10 selected:text-highlight`
          : tv
            ? `min-h-11 justify-center rounded-[8px] ${PAD_X.element} text-[16px] text-popover-foreground hover:bg-foreground/6 focus:bg-foreground/15 focus-visible:ring-[3px] focus-visible:ring-foreground active:bg-foreground/10 selected:text-highlight`
            : `min-h-[52px] justify-center ${PAD_X.container} text-[17px] text-foreground focus:bg-accent selected:text-highlight`
      }
      itemStyle={popover ? pressTransition() : undefined}
      trigger={
        <View
          class={`${desktop ? `min-h-11 ${LAYOUT_SPACE.rowColumns} ${PAD_X.container} ${PAD_Y.compact} hover:bg-foreground/4 active:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring` : tv ? `min-h-[52px] ${LAYOUT_SPACE.rowColumns} ${PAD_X.container} ${PAD_Y.compact} hover:bg-foreground/4 active:bg-foreground/8 ${focusRingClass()} focus-visible:bg-foreground/10` : `min-h-[52px] ${LAYOUT_SPACE.rowColumns} ${PAD_X.container} ${PAD_Y.compact} hover:bg-secondary/60 active:bg-accent focus-visible:bg-highlight/15`} flex-row items-center disabled:opacity-40`}
          style={pressTransition()}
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
