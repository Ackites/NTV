// Toasts: a brief confirmation of a reversible action with Undo (`showUndoToast`), floating at the bottom of the screen over every page and leaving by itself.
//
// - The action has already happened (no "are you sure?" dialog in front of it); the toast offers to take it back for 5 seconds with a bar running down so the deadline is visible.
//   Irreversible actions (clearing everything, deleting a plugin) keep their confirmation dialog (ui/sheet).
// - Managed as a pure reactive signal queue (no Rust JSON round-trip or 100ms polling loop); `nsh/base`'s `ToastStack` and `Toast` handle stacking, swipe-to-dismiss, Escape and screen-reader announcements.
// - Exports `TOAST_CARD_CLASS` and `TOAST_SHADOW` so `ui/feedback.tsx` shares the exact same borderless shadowed floating surface.
// - The host is mounted once at the app's root after the navigation stack (App.tsx), so it draws over every page.
import { cleanup, reduceMotion, safeArea, signal, Text, untracked, View, type ViewStyle } from "nsh";
import { Button as BaseButton, Toast, ToastStack, type ToastTransitionStatus } from "nsh/base";
import { t } from "../lib/i18n";
import { Icon } from "./icon";
import { focusRingClass, pressSink, pressTransition, touchSlop } from "./interaction";
import { activeForm } from "./layout";
import { DURATION } from "./motion";

/** Shared floating toast surface shared by Undo toasts (`ToastHost`) and page notices (`Feedback`). */
export const TOAST_CARD_CLASS = "min-h-12 flex-row items-center gap-3 overflow-hidden rounded-(--radius) bg-popover";

/** Soft floating elevation shadow shared by Undo toasts and `Feedback` notices. */
export const TOAST_SHADOW: ViewStyle = { boxShadow: [{ x: 0, y: 8, blur: 24, color: "#00000059" }] };

/** How long an undo toast stays (ms): time to notice the slip and reach the button. */
const UNDO_TIMEOUT = 5000;

/** At most this many show at once (older ones stack behind the newest). */
const VISIBLE = 3;

interface UndoToast {
  id: number;
  message: string;
  undo: () => void;
  status: ToastTransitionStatus;
}

interface ToastTimers {
  enter?: ReturnType<typeof setTimeout>;
  expiry?: ReturnType<typeof setTimeout>;
  exit?: ReturnType<typeof setTimeout>;
  remaining: number;
  startedAt?: number;
}

const entries = signal<readonly UndoToast[]>([]);
// Keep timer handles and pause bookkeeping off the signal items, since patch() replaces items with shallow clones.
const timers = new Map<number, ToastTimers>();
let held = false;
let nextId = 0;

function patch(id: number, status: ToastTransitionStatus) {
  entries.set(untracked(entries).map((e) => (e.id === id ? { ...e, status } : e)));
}

function clearTimers(id: number) {
  const state = timers.get(id);
  if (!state) return;
  clearTimeout(state.enter);
  clearTimeout(state.expiry);
  clearTimeout(state.exit);
  timers.delete(id);
}

function armExpiry(id: number, state: ToastTimers) {
  clearTimeout(state.expiry);
  state.startedAt = Date.now();
  state.expiry = setTimeout(() => dismiss(id), state.remaining);
}

function dismiss(id: number): boolean {
  const item = untracked(entries).find((e) => e.id === id);
  if (!item || item.status === "ending") return false;
  const state = timers.get(id);
  if (state) {
    clearTimeout(state.enter);
    clearTimeout(state.expiry);
    state.enter = undefined;
    state.expiry = undefined;
    state.startedAt = undefined;
  }
  patch(id, "ending");
  const exitDelay = untracked(reduceMotion) ? 0 : DURATION.exit;
  const exit = setTimeout(() => {
    clearTimers(id);
    entries.set(untracked(entries).filter((e) => e.id !== id));
  }, exitDelay);
  if (state) state.exit = exit;
  else timers.set(id, { remaining: 0, exit });
  return true;
}

/** Holding the stack pauses active timeouts; releasing resumes them with their remaining time. */
function setHeld(paused: boolean) {
  if (held === paused) return;
  held = paused;
  const now = Date.now();
  for (const item of untracked(entries)) {
    if (item.status !== "present") continue;
    const state = timers.get(item.id);
    if (!state) continue;
    if (paused) {
      clearTimeout(state.expiry);
      state.expiry = undefined;
      if (state.startedAt !== undefined) {
        state.remaining = Math.max(0, state.remaining - (now - state.startedAt));
        state.startedAt = undefined;
      }
    } else {
      armExpiry(item.id, state);
    }
  }
}

/**
 * Confirms a reversible action that has already been carried out ("已移除") and offers to take it back:
 * `undo` runs if the user taps Undo before the toast leaves.
 */
export function showUndoToast(message: string, undo: () => void) {
  const id = ++nextId;
  const instant = untracked(reduceMotion);
  const item: UndoToast = { id, message, undo, status: instant ? "present" : "starting" };
  const state: ToastTimers = { remaining: UNDO_TIMEOUT };
  const current = untracked(entries);
  const keep = current.length >= VISIBLE ? current.slice(current.length - VISIBLE + 1) : current;
  for (const dropped of current) {
    if (!keep.includes(dropped)) clearTimers(dropped.id);
  }
  timers.set(id, state);
  entries.set([...keep, item]);
  if (instant) {
    if (!held) armExpiry(id, state);
    return;
  }
  // Move from "starting" to "present" on the next frame regardless of held so startingClass animates in, then arm expiry if not held
  state.enter = setTimeout(() => {
    state.enter = undefined;
    const live = untracked(entries).find((e) => e.id === id);
    if (!live || live.status !== "starting") return;
    patch(id, "present");
    if (!held) armExpiry(id, state);
  }, 16);
}

/** The toasts' host: placed once at the root of the app, after the navigation stack (App.tsx). */
export function ToastHost() {
  cleanup(() => {
    for (const id of [...timers.keys()]) clearTimers(id);
    held = false;
    entries.set([]);
  });
  return (
    <View
      class="absolute inset-x-0 bottom-0 items-center px-4"
      // Clear of the gesture bar, and of the floating bottom navigation on a phone (none on tablet/desktop/TV)
      style={{ pointerEvents: "box-none", paddingBottom: safeArea().bottom + (activeForm() === "phone" ? 88 : 24) }}
    >
      <ToastStack
        placement="bottomCenter"
        motion={reduceMotion() ? { duration: 0, exitDuration: 0 } : { duration: DURATION.enter, exitDuration: DURATION.exit }}
        onExpandedChange={(e) => setHeld(e.expanded)}
        onCancel={() => {
          const list = untracked(entries);
          for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].status !== "ending") {
              dismiss(list[i].id);
              break;
            }
          }
        }}
        class="w-full max-w-[420px]"
      >
        <Each of={entries()} key={(e) => e.id}>
          {(entry) => (
            <Toast
              transitionStatus={entry().status}
              accessibilityLabel={entry().message}
              swipeDirection="down"
              onDismissRequest={() => dismiss(entry().id)}
              class={reduceMotion() ? undefined : "transition duration-200 ease-out"}
              startingClass={reduceMotion() ? undefined : "opacity-0 translate-y-3"}
              endingClass={reduceMotion() ? undefined : "opacity-0 ease-in"}
            >
              <View class={`${TOAST_CARD_CLASS} pl-4 pr-2`} style={TOAST_SHADOW}>
                <Icon name="check" size="sm" tone="muted" />
                <Text class="flex-1 py-3 text-[15px] text-popover-foreground line-clamp-2">{entry().message}</Text>
                <BaseButton
                  accessibilityLabel={t("common.undo")}
                  hitSlop={touchSlop(36)}
                  onPress={() => {
                    const { id, undo } = entry();
                    if (dismiss(id)) undo();
                  }}
                  class={`h-9 justify-center rounded-full px-3 active:bg-secondary ${focusRingClass()}`}
                  style={pressTransition()}
                  activeStyle={pressSink()}
                >
                  <Text class="text-[15px] font-semibold text-highlight">{t("common.undo")}</Text>
                </BaseButton>
                <Countdown duration={UNDO_TIMEOUT} />
              </View>
            </Toast>
          )}
        </Each>
      </ToastStack>
    </View>
  );
}

/** The thin bar along the bottom of an undo toast running down over its lifetime, so how long Undo stays is visible. Linear: it measures time. */
function Countdown(props: { duration: number }) {
  const running = signal(false);
  // Starts on the next frame, so the bar is laid out full first and the transition has a start to animate from
  const frame = setTimeout(() => running.set(true), 16);
  cleanup(() => clearTimeout(frame));
  return (
    <View class="absolute inset-x-0 bottom-0 h-0.5" style={{ pointerEvents: "none" }}>
      <View
        class="h-full bg-highlight/60"
        style={{
          width: running() ? "0%" : "100%",
          transitionProperty: "width",
          transitionDuration: reduceMotion() ? 0 : props.duration,
          transitionTimingFunction: "linear",
        }}
      />
    </View>
  );
}
