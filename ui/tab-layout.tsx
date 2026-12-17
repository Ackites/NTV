// The tab layout of a root page (a phone): the navigation is a floating Liquid Glass capsule at the bottom of the content. A tablet has no tabs, its home page being pages/main/TabletHome.
// nsh/base's Tabs/Tab provide selection semantics and screen reader roles; a single persistent sliding pill inside the single-layer Liquid Glass dock springs smoothly on taps (zero nested backdrop flicker) and lifts into a tactile finger-tracked bubble with rubber-band edge damping and selection haptics when scrubbing horizontally across tabs.
// The system TabBar is not used, since its icons on Android need drawable resources while ours are drawn on a Canvas.
// The bottom bar sits over the content, so a scrollable page puts a `TabBarSpacer` at the end of its content to let the last row scroll above it.
import {
  Animated,
  cleanup,
  type CompositeAnimation,
  createAnimatedValue,
  effect,
  type GestureResponderEvent,
  type JSX,
  platform,
  reduceMotion,
  signal,
  untracked,
  View,
  windowSize,
} from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Haptics } from "nsh/mobile";
import { t } from "../lib/i18n";
import { glassSurfaceClass, glassSurfaceStyle } from "./glass";
import { Icon, type IconName } from "./icon";
import { activeForm } from "./layout";
import { createSelector } from "./selector";

const BOX_NONE = { pointerEvents: "box-none" } as const;
const TAB_WIDTH = 64;
const TAB_GAP = 4;
const TAB_STEP = TAB_WIDTH + TAB_GAP;
const DOCK_PAD = 4;
const LENS_OVERSCROLL = 8;
const SCRUB_THRESHOLD = 4;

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

/** Left offset (points) of the tab slot at `index` inside the dock track. */
export function tabOffsetForIndex(index: number): number {
  return Math.max(0, index) * TAB_STEP;
}

/** Clamps a dragged pill offset to `[min, max]` with smooth exponential rubber-band resistance past either end. */
export function rubberClamp(offset: number, min: number, max: number, overscroll = LENS_OVERSCROLL): number {
  if (max <= min) return min;
  if (offset < min) return min - overscroll * (1 - Math.exp((offset - min) / (overscroll * 3)));
  if (offset > max) return max + overscroll * (1 - Math.exp((max - offset) / (overscroll * 3)));
  return offset;
}

/** Maps a pill left-offset (points) along the dock track to the nearest tab index in `0..count - 1`. */
export function tabIndexAtOffset(offset: number, count: number): number {
  if (count <= 1) return 0;
  return Math.max(0, Math.min(count - 1, Math.round(offset / TAB_STEP)));
}

function triggerSelectionHaptic() {
  if (platform.os !== "android" && platform.os !== "ios") return;
  try {
    Haptics.selection();
  } catch {
    // Ignore on platforms or test harnesses without a native vibrator.
  }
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

/**
 * Floating Liquid Glass bottom navigation capsule:
 * - Only the outer dock carries `glassEffect`, keeping Android's `Backdrop` single-layer and completely flash-free.
 * - One persistent indicator pill slides smoothly via `Animated.spring` on taps, and lifts into a swelled
 *   finger-tracked glass bubble with rubber-band edge damping and selection haptics on horizontal scrubbing.
 */
function BottomBar<T extends string>(props: NavProps<T>) {
  const indexOf = (id: T) => {
    const i = props.items.findIndex((item) => item.id === id);
    return i >= 0 ? i : 0;
  };
  const selectedIndex = () => indexOf(props.selected);
  const maxOffset = () => tabOffsetForIndex(Math.max(0, props.items.length - 1));

  const scrubbing = signal(false);
  const hoverIndex = signal<number | null>(null);

  const pillX = createAnimatedValue(tabOffsetForIndex(untracked(selectedIndex)));
  const pillScale = createAnimatedValue(1);

  let measuredTrackLeft: number | null = null;
  let activeAnim: CompositeAnimation | null = null;
  let lastSelectedIndex = untracked(selectedIndex);

  const trackLeft = () => {
    if (measuredTrackLeft !== null) return measuredTrackLeft;
    const trackWidth = Math.max(0, props.items.length * TAB_STEP - TAB_GAP);
    return Math.max(0, (windowSize().width - trackWidth) / 2);
  };

  const stopAnim = () => {
    activeAnim?.stop();
    activeAnim = null;
  };

  const springTo = (targetIndex: number, targetScale = 1) => {
    stopAnim();
    const targetX = tabOffsetForIndex(targetIndex);
    if (reduceMotion()) {
      pillX.set(targetX);
      pillScale.set(targetScale);
      return;
    }
    const anim = Animated.parallel([
      Animated.spring(pillX, { toValue: targetX, stiffness: 360, damping: 28 }),
      Animated.spring(pillScale, { toValue: targetScale, stiffness: 420, damping: 30 }),
    ]);
    activeAnim = anim;
    void anim.start(({ finished }) => {
      if (finished && activeAnim === anim) activeAnim = null;
    });
  };

  // Glide the single persistent pill smoothly on tab changes triggered by taps or programmatic navigation.
  effect(() => {
    const next = selectedIndex();
    const prev = lastSelectedIndex;
    lastSelectedIndex = next;
    if (next === prev || untracked(scrubbing)) return;
    springTo(next, 1);
  });

  cleanup(() => {
    stopAnim();
  });

  const offsetFromEvent = (e: GestureResponderEvent) => e.pageX - trackLeft() - TAB_WIDTH / 2;

  const updateScrubPosition = (e: GestureResponderEvent, allowHaptic: boolean) => {
    const raw = offsetFromEvent(e);
    pillX.set(rubberClamp(raw, 0, maxOffset()));
    const nextIdx = tabIndexAtOffset(raw, props.items.length);
    const prevIdx = untracked(hoverIndex);
    if (nextIdx !== prevIdx) {
      hoverIndex.set(nextIdx);
      if (allowHaptic && prevIdx !== null) triggerSelectionHaptic();
    }
  };

  const finishScrub = () => {
    if (!untracked(scrubbing)) return;
    const targetIdx = untracked(hoverIndex) ?? untracked(selectedIndex);
    scrubbing.set(false);
    hoverIndex.set(null);
    const target = props.items[targetIdx];
    lastSelectedIndex = targetIdx;
    if (target && target.id !== props.selected) props.onSelect(target.id);
    springTo(targetIdx, 1);
  };

  const isSelected = createSelector(() => props.selected);
  const isVisuallyActive = createSelector(() => {
    const hovered = hoverIndex();
    return hovered !== null ? (props.items[hovered]?.id ?? props.selected) : props.selected;
  });

  return (
    <View class="absolute inset-x-0 bottom-0 items-center pb-[env(safe-area-inset-bottom)]" style={BOX_NONE}>
      {/* Keep a whisper-light vignette only at the bottom system gesture edge so poster artwork passes unmuted behind the refracting glass capsule. */}
      <View
        class="absolute inset-x-0 bottom-0 h-14 bg-linear-to-b from-transparent to-background/55"
        style={{ pointerEvents: "none" }}
        accessibilityElementsHidden
      />
      <View
        class={`mb-3 rounded-full p-1 ${glassSurfaceClass()}`}
        style={glassSurfaceStyle()}
        onLayout={({ bounds }) => {
          measuredTrackLeft = bounds.origin.x + DOCK_PAD;
        }}
      >
        <View
          testID="bottom-tab-track"
          class="relative"
          onMoveShouldSetResponderCapture={(_e, g) =>
            props.items.length > 1 && Math.abs(g.dx) > SCRUB_THRESHOLD && Math.abs(g.dx) >= Math.abs(g.dy)
          }
          onResponderGrant={(e) => {
            stopAnim();
            scrubbing.set(true);
            updateScrubPosition(e, false);
            if (reduceMotion()) {
              pillScale.set(1.06);
            } else {
              const lift = Animated.spring(pillScale, { toValue: 1.12, stiffness: 440, damping: 26 });
              activeAnim = lift;
              void lift.start(({ finished }) => {
                if (finished && activeAnim === lift) activeAnim = null;
              });
            }
            return true;
          }}
          onResponderMove={(e) => {
            if (untracked(scrubbing)) updateScrubPosition(e, true);
          }}
          onResponderRelease={finishScrub}
          onResponderTerminate={finishScrub}
          onResponderTerminationRequest={() => false}
        >
          <View
            testID="tab-active-pill"
            class="absolute top-0 left-0 h-12 w-16 rounded-full"
            classList={{
              "bg-glass-active": !scrubbing(),
              "border border-foreground/25 bg-foreground/16": scrubbing(),
            }}
            style={{
              transform: [{ translateX: pillX }, { scaleX: pillScale }, { scaleY: pillScale }],
              boxShadow: scrubbing() ? "0 4px 14px #00000040" : undefined,
              pointerEvents: "none",
            }}
            accessibilityElementsHidden
          />
          <Tabs orientation="horizontal" accessibilityLabel={t("common.main_navigation")} class="flex-row gap-1">
            <Each of={props.items} key={(item) => item.id}>
              {(item) => (
                <Tab
                  selected={isSelected(item().id)}
                  accessibilityLabel={item().label}
                  onPress={() => props.onSelect(item().id)}
                  class="h-12 w-16 items-center justify-center rounded-full hover:bg-foreground/5 active:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <View
                    style={
                      scrubbing() && isVisuallyActive(item().id) && !reduceMotion()
                        ? { transform: [{ scale: 1.08 }] }
                        : undefined
                    }
                  >
                    <Icon name={item().icon} size="lg" tone={isVisuallyActive(item().id) ? "foreground" : "muted"} />
                  </View>
                </Tab>
              )}
            </Each>
          </Tabs>
        </View>
      </View>
    </View>
  );
}

/** Placed at the end of a root page's scrollable content: clears the floating bottom bar on phones and leaves a light margin on tablet, desktop, and TV. */
export function TabBarSpacer() {
  return <View class={`${activeForm() === "phone" ? "h-20" : "h-6"} mb-[env(safe-area-inset-bottom)]`} />;
}
