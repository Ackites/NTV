// Toasts: a brief confirmation of what the user just did, floating at the bottom of the screen over every page and leaving by itself.
//
// What belongs in a toast, and what does not (the line is who caused it):
// - **The user's own action, confirmed**: "已复制", "已移除". Status only, gone in a few seconds.
// - **A reversible action, with Undo** (`showUndoToast`): the action has already happened, there is no "are you sure?" dialog in front of it;
//   the toast offers to take it back for a few seconds, with a bar running down so the deadline is visible. This is faster than a confirmation
//   and kinder, since a slip costs one tap instead of the data. Irreversible actions (clearing everything, deleting a plugin) keep their dialog (ui/dialog).
// - **Never** something that needs an answer or an error that must be fixed: a toast leaves by itself, so that would be lost. Errors stay inline where they happened.
//
// nsh/base provides the headless parts: `ToastManager` keeps the toasts and their lifecycle (entering, present, leaving, timeouts paused while a finger holds the stack),
// `ToastStack` lays them out and stacks several, `Toast` is one toast's semantic root (read by the screen reader, swiped away). The look and the motion live here.
// The host is mounted once at the app's root after the navigation stack (App.tsx), so it is drawn over every page, as the launch cover is.
import { cleanup, effect, reduceMotion, safeArea, signal, Text, untracked, View } from "nsh";
import { Toast, ToastManager, ToastStack } from "nsh/base";
import { t } from "../lib/i18n";
import { Icon, type IconName } from "./icon";
import { TABLET } from "./layout";
import { DURATION } from "./motion";
import { PRESS_TRANSITION, pressSink, touchSlop } from "./press";
import { Button as BaseButton } from "nsh/base";

/** How long a status toast stays (ms): long enough to read a short phrase, short enough not to linger. */
const STATUS_TIMEOUT = 3000;

/** How long an undo toast stays (ms): time to notice the slip and reach the button. */
const UNDO_TIMEOUT = 5000;

/** At most this many show at once (older ones stack behind the newest). */
const VISIBLE = 3;

/** How often the lifecycle advances while any toast is mounted (ms): fine enough for the enter and exit phases, cheap enough to ignore. */
const TICK = 100;

/** What one toast shows. */
interface ToastContent {
  message: string;
  icon?: IconName;
  /** The undo action (an undo toast). */
  undo?: () => void;
  /** Its lifetime (ms), for the countdown bar of an undo toast. */
  timeout: number;
}

/**
 * The toasts' content by id.
 *
 * The manager holds its values across the Rust boundary, so whatever goes into `push` is converted to JSON and a function does not survive it:
 * the messages and icons are passed there (they are what the manager measures and orders), while the Undo callbacks stay in this Map, keyed by id,
 * and are looked up when the toast is drawn.
 */
const contents = new Map<string, ToastContent>();

const manager = new ToastManager({ duration: DURATION.enter, exitDuration: DURATION.exit });

/** Bumped whenever the manager changes, since it is not reactive itself: the host re-reads `visible` on every bump. */
const version = signal(0);

/** Whether a finger holds the stack (expanded): the timeouts stand still meanwhile. */
const held = signal(false);

let timer: ReturnType<typeof setInterval> | undefined;
let next = 0;

/** Advances the lifecycle on a timer while anything is mounted, and stops when nothing is. */
function run() {
  if (timer !== undefined) return;
  timer = setInterval(() => {
    const step = manager.advance(untracked(held));
    // A toast that is gone for good takes its content (and so its Undo callback) with it
    for (const gone of step.removed) contents.delete(gone.id);
    if (step.changed) version.set(version() + 1);
    if (manager.isEmpty()) {
      clearInterval(timer);
      timer = undefined;
    }
  }, TICK);
}

function push(content: ToastContent): string {
  const id = `toast-${++next}`;
  contents.set(id, content);
  // Only the serializable part goes to the manager (see `contents`)
  manager.push(id, { message: content.message, icon: content.icon ?? null, timeout: content.timeout }, { timeout: content.timeout });
  version.set(version() + 1);
  run();
  return id;
}

function dismiss(id: string) {
  if (manager.dismiss(id)) version.set(version() + 1);
}

/** Confirms an action the user just took ("已复制"): a short phrase with an optional icon, gone after a few seconds. */
export function showToast(message: string, options?: { icon?: IconName }) {
  push({ message, icon: options?.icon, timeout: STATUS_TIMEOUT });
}

/**
 * Confirms a reversible action that has already been carried out ("已移除") and offers to take it back:
 * `undo` runs if the user taps Undo before the toast leaves. The caller does the action first and passes the way back here, so nothing waits on the toast.
 */
export function showUndoToast(message: string, undo: () => void) {
  push({ message, icon: "check", undo, timeout: UNDO_TIMEOUT });
}

/** The toasts' host: placed once at the root of the app, after the navigation stack (App.tsx). */
export function ToastHost() {
  const entries = () => {
    version();
    return manager.visible(VISIBLE);
  };
  // Holding the stack pauses the timeouts: re-advance at once so the pause takes effect from now, not from the next tick
  effect(() => {
    held();
    untracked(() => {
      if (!manager.isEmpty()) manager.advance(held());
    });
  });
  cleanup(() => {
    clearInterval(timer);
    timer = undefined;
  });
  return (
    <View
      class="absolute inset-x-0 bottom-0 items-center px-4"
      // Clear of the gesture bar, and of the floating bottom navigation on a phone (none on a tablet)
      style={{ pointerEvents: "box-none", paddingBottom: safeArea().bottom + (TABLET ? 24 : 88) }}
    >
      <ToastStack
        placement="bottomCenter"
        motion={{ duration: DURATION.enter, exitDuration: DURATION.exit }}
        onExpandedChange={(e) => held.set(e.expanded)}
        onCancel={() => {
          const newest = manager.visible(1)[0];
          if (newest) dismiss(newest.id);
        }}
        class="w-full max-w-[420px]"
      >
        <Each of={entries()} key={(e) => e.id}>
          {(entry) => {
            // The Undo callback lives here, not in the manager's value (see `contents`)
            const content = contents.get(entry().id);
            if (!content) return null;
            return (
              <Toast
                transitionStatus={entry().status}
                accessibilityLabel={content.message}
                swipeDirection="down"
                onDismissRequest={() => dismiss(entry().id)}
                class="transition duration-200 ease-out"
                startingClass={reduceMotion() ? "opacity-0" : "opacity-0 translate-y-3"}
                endingClass="opacity-0 ease-in"
              >
                <ToastCard
                  content={content}
                  onUndo={() => {
                    content.undo?.();
                    dismiss(entry().id);
                  }}
                />
              </Toast>
            );
          }}
        </Each>
      </ToastStack>
    </View>
  );
}

/** One toast's card: a floating rounded surface with an icon and the message, and for an undo toast the Undo button with a bar counting down its time. */
function ToastCard(props: { content: ToastContent; onUndo: () => void }) {
  return (
    <View
      class="min-h-12 flex-row items-center gap-3 overflow-hidden rounded-(--radius) bg-popover pl-4 pr-2"
      style={{ boxShadow: [{ x: 0, y: 8, blur: 24, color: "#00000059" }] }}
    >
      <If when={props.content.icon}>{(icon) => <Icon name={icon()} size="sm" tone="muted" />}</If>
      <Text class="flex-1 py-3 text-[15px] text-popover-foreground line-clamp-2">{props.content.message}</Text>
      <If when={props.content.undo} else={<View class="w-2" />}>
        <BaseButton
          accessibilityLabel={t("common.undo")}
          hitSlop={touchSlop(36)}
          onPress={() => props.onUndo()}
          class="h-9 justify-center rounded-full px-3 active:bg-secondary"
          style={PRESS_TRANSITION}
          activeStyle={pressSink()}
        >
          <Text class="text-[15px] font-semibold text-highlight">{t("common.undo")}</Text>
        </BaseButton>
        <Countdown duration={props.content.timeout} />
      </If>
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
