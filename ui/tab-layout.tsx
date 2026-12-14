// The tab layout of a root page (a phone): the navigation is a frosted glass capsule floating at the bottom of the content. A tablet has no tabs, its home page being pages/main/TabletHome.
// nsh/base's Tabs/Tab provide the selected state, the screen reader and the indicator: the slightly lighter block behind the selected item springs to its new place natively, without JS,
// while the current pane is shown at full opacity and scale, including on rapid re-selection.
// The system TabBar is not used, since its icons on Android need drawable resources while ours are drawn on a Canvas.
// The bottom bar sits over the content, so a scrollable page puts a `TabBarSpacer` at the end of its content to let the last row scroll above it.
import { effect, type JSX, signal, untracked, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { GlassBackdrop } from "./glass";
import { Icon, type IconName } from "./icon";
import { TABLET } from "./layout";
import { createSelector } from "./selector";
import { t } from "../lib/i18n";

const BOX_NONE = { pointerEvents: "box-none" } as const;

export interface TabItem<T extends string> {
  id: T;
  label: string;
  icon: IconName;
}

interface NavProps<T extends string> {
  items: readonly TabItem<T>[];
  selected: T;
  onSelect: (id: T) => void;
}

/** The skeleton of a tab root page: the content area holds the `TabPane`s with the bottom navigation over it, and the caller holds the selection. */
export function TabLayout<T extends string>(props: NavProps<T> & { children: JSX.Element }) {
  return (
    <View class="flex-1">
      {props.children}
      <BottomBar items={props.items} selected={props.selected} onSelect={props.onSelect} />
    </View>
  );
}

/** Mount once on first use. A full-screen fade would briefly expose the background on each switch. */
export function TabPane(props: { active: boolean; children: JSX.Element }) {
  const mounted = signal(untracked(() => props.active));
  effect(() => {
    if (props.active) mounted.set(true);
  });
  return (
    <View class="flex-1" classList={{ hidden: !props.active }}>
      <If when={mounted()}>{props.children}</If>
    </View>
  );
}

/** The bottom navigation: a glass capsule centered over the bottom of the page with icons only, the selected one at full foreground contrast over a sliding background block (glass-active, following the theme) and unselected ones muted. */
function BottomBar<T extends string>(props: NavProps<T>) {
  const isSelected = createSelector(() => props.selected);
  return (
    <View class="absolute inset-x-0 bottom-0 items-center pb-[env(safe-area-inset-bottom)]" style={BOX_NONE}>
      {/* Let cover art recede under the controls, including when a theme makes the glass nearly clear. */}
      <View
        class="absolute inset-x-0 -top-6 bottom-0 bg-linear-to-b from-transparent via-background/60 to-background/90"
        style={{ pointerEvents: "none" }}
        accessibilityElementsHidden
      />
      <View class="mb-3 rounded-full p-1">
        <GlassBackdrop />
        <Tabs
          orientation="horizontal"
          accessibilityLabel={t("common.main_navigation")}
          class="flex-row gap-1"
          indicatorClass="inset-y-0 rounded-full bg-glass-active"
        >
          <Each of={props.items} key={(item) => item.id}>
            {(item) => (
              <Tab
                selected={isSelected(item().id)}
                accessibilityLabel={item().label}
                onPress={() => props.onSelect(item().id)}
                class="h-12 w-16 items-center justify-center rounded-full hover:bg-foreground/5 active:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Icon name={item().icon} size="lg" tone={isSelected(item().id) ? "foreground" : "muted"} />
              </Tab>
            )}
          </Each>
        </Tabs>
      </View>
    </View>
  );
}

/** Placed at the end of a root page's scrollable content (the home page, "我的"): on a phone it is as tall as the area the bottom navigation covers and on a tablet (without one) it only leaves a little bottom margin. */
export function TabBarSpacer() {
  return <View class={`${TABLET ? "h-6" : "h-20"} mb-[env(safe-area-inset-bottom)]`} />;
}
