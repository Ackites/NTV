// nsh/base's Tabs/Tab provide the selected state, the screen reader and the indicator: the slightly lighter block behind the selected item springs to its new place natively, without JS,
// while the newly shown tab's content fades in (`TabPane`). Both land at once where the system asks for reduced animation.
// The system TabBar is not used, since its icons on Android need drawable resources while ours are drawn on a Canvas.
import { createMotion, effect, type JSX, Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { GlassBackdrop } from "./glass";
import { Icon, type IconName } from "./icon";
import { RAIL_WIDTH, TABLET } from "./layout";

const SIDEBAR = TABLET;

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

export function TabLayout<T extends string>(props: NavProps<T> & { children: JSX.Element }) {
  if (SIDEBAR) {
    return (
      <View class="flex-1 flex-row">
        <SideBar items={props.items} selected={props.selected} onSelect={props.onSelect} />
        <View class="flex-1">{props.children}</View>
      </View>
    );
  }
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
  const motion = createMotion();
  const curtain = createMotion({ initial: { opacity: 0 } });
  let first = true;
  effect(() => {
    const active = props.active;
    if (first) {
      first = false;
      return;
    }
    if (!active) return;
    const transition = { duration: 220, easing: "easeOut" } as const;
    void motion.play({ keyframes: { scale: [0.98, 1] }, ...transition });
    void curtain.play({ keyframes: { opacity: [1, 0] }, ...transition });
  });
  return (
    <View class="flex-1" classList={{ hidden: !props.active }} style={motion.style}>
      {props.children}
      <View class="absolute inset-0 bg-background" style={{ ...curtain.style, pointerEvents: "none" }} accessibilityElementsHidden />
    </View>
  );
}

/** The bottom navigation: a glass capsule centered over the bottom of the page with icons only, the selected one in the accent color over a sliding background block (glass-active, following the theme). */
function BottomBar<T extends string>(props: NavProps<T>) {
  return (
    <View
      class="absolute inset-x-0 bottom-0 items-center pb-[env(safe-area-inset-bottom)]"
      style={{ pointerEvents: "box-none" }}
    >
      <View class="mb-3 rounded-full p-1">
        <GlassBackdrop />
        <Tabs
          orientation="horizontal"
          accessibilityLabel="主导航"
          class="flex-row gap-1"
          indicatorClass="inset-y-0 rounded-full bg-glass-active"
        >
          <Each of={[...props.items]} key={(item) => item.id}>
            {(item) => (
              <Tab
                selected={props.selected === item().id}
                accessibilityLabel={item().label}
                onPress={() => props.onSelect(item().id)}
                class="h-12 w-16 items-center justify-center rounded-full"
              >
                <Icon name={item().icon} size="lg" tone={props.selected === item().id ? "highlight" : "foreground"} />
              </Tab>
            )}
          </Each>
        </Tabs>
      </View>
    </View>
  );
}

function SideBar<T extends string>(props: NavProps<T>) {
  return (
    <View class="items-center border-r border-border pt-4 pb-[env(safe-area-inset-bottom)]" style={{ width: RAIL_WIDTH }}>
      <Tabs
        orientation="vertical"
        accessibilityLabel="主导航"
        class="gap-2"
        indicatorClass="inset-x-0 rounded-2xl bg-accent"
      >
        <Each of={[...props.items]} key={(item) => item.id}>
          {(item) => (
            <Tab
              selected={props.selected === item().id}
              accessibilityLabel={item().label}
              onPress={() => props.onSelect(item().id)}
              class="h-16 w-20 items-center justify-center gap-1 rounded-2xl"
            >
              <Icon name={item().icon} size="lg" tone={props.selected === item().id ? "highlight" : "muted"} />
              <Text
                class="text-[12px] line-clamp-1"
                classList={{
                  "font-semibold text-highlight": props.selected === item().id,
                  "text-muted-foreground": props.selected !== item().id,
                }}
              >
                {item().label}
              </Text>
            </Tab>
          )}
        </Each>
      </Tabs>
    </View>
  );
}

export function TabBarSpacer() {
  return <View class={`${SIDEBAR ? "h-6" : "h-20"} mb-[env(safe-area-inset-bottom)]`} />;
}
