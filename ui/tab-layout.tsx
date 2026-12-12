// The tab layout of a root page (a phone): the navigation is a frosted glass capsule floating at the bottom of the content. A tablet has no tabs, its home page being pages/main/TabletHome.
// nsh/base's Tabs/Tab provide the selected state, the screen reader and the indicator: the slightly lighter block behind the selected item springs to its new place natively, without JS,
// while the newly shown tab's content fades in (`TabPane`). Both land at once where the system asks for reduced animation.
// The system TabBar is not used, since its icons on Android need drawable resources while ours are drawn on a Canvas.
// The bottom bar sits over the content, so a scrollable page puts a `TabBarSpacer` at the end of its content to let the last row scroll above it.
import { createMotion, effect, type JSX, signal, untracked, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { GlassBackdrop } from "./glass";
import { Icon, type IconName } from "./icon";
import { TABLET } from "./layout";
import { ENTER } from "./motion";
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

/**
 * One tab's content: unselected it is hidden rather than unmounted (keeping the scroll position and the rest when switched back to) and selected it fades in, growing from 98% to its size.
 * The first showing is not animated (it appears at once on start-up).
 *
 * The fade in does not change the content's opacity but covers it with the page's background color (bg-background) and fades that out, which looks the same since that color is what lies beneath.
 * The reason is that glass (a shader) sampling the picture behind counts an ancestor's opacity and that the shader's result arrives a frame or two after the picture:
 * with the whole page fading in from transparent, a glass button inside first shows the almost black background sampled at the start of the fade (a black flash). A cover over the content is not behind the glass and never gets sampled.
 */
export function TabPane(props: { active: boolean; children: JSX.Element }) {
  // Mount lazily on first activation, then keep mounted while hidden to preserve scroll and state.
  const mounted = signal(untracked(() => props.active));
  const motion = createMotion();
  const curtain = createMotion({ initial: { opacity: 0 } });
  const curtainStyle = { ...curtain.style, pointerEvents: "none" } as const;
  let first = true;
  effect(() => {
    const active = props.active;
    if (active && !untracked(mounted)) mounted.set(true);
    if (first) {
      first = false;
      return;
    }
    if (!active) return;
    // The tab's content is arriving: the entrance rhythm (ui/motion)
    void motion.play({ keyframes: { scale: [0.98, 1] }, ...ENTER });
    void curtain.play({ keyframes: { opacity: [1, 0] }, ...ENTER });
  });
  return (
    <View class="flex-1" classList={{ hidden: !props.active }} style={motion.style}>
      <If when={mounted()}>{props.children}</If>
      <View class="absolute inset-0 bg-background" style={curtainStyle} accessibilityElementsHidden />
    </View>
  );
}

/** The bottom navigation: a glass capsule centered over the bottom of the page with icons only, the selected one in the accent color over a sliding background block (glass-active, following the theme). */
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
                <Icon name={item().icon} size="lg" tone={isSelected(item().id) ? "highlight" : "foreground"} />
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
