// One transient result per page. Mount Feedback next to the scroll owner, never in its content.
// Replacements reuse the same toast; only the current result can expire or finish an exit.
// Shares the borderless shadowed floating surface (`TOAST_CARD_CLASS` / `TOAST_SHADOW`) and gentle ENTER / EXIT rise+fade
// motion with Undo toasts (`ui/toast.tsx`), snapping instantaneously under `reduceMotion()`.
import { cleanup, keyboardFrame, reduceMotion, safeArea, signal, Text, untracked, View } from "nsh";
import { Toast, ToastStack, type ToastTransitionStatus } from "nsh/base";
import { Icon } from "./icon";
import { DURATION, transition } from "./motion";
import { TOAST_CARD_CLASS, TOAST_SHADOW } from "./toast";

interface Notice {
  message: string;
  tone: "ok" | "error";
  detail?: string;
  badge?: string;
}

const SHORT = 3000;
const LONG = 6000;

export function createFeedback() {
  const current = signal<Notice | null>(null);
  const phase = signal<ToastTransitionStatus>("starting");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let held = false;
  let deadline = 0;
  let remaining = 0;

  function clear() {
    clearTimeout(timer);
    if (!disposed) current.set(null);
    held = false;
  }

  function dismiss() {
    if (!untracked(current) || untracked(phase) === "ending") return;
    clearTimeout(timer);
    phase.set("ending");
    timer = setTimeout(clear, untracked(reduceMotion) ? 0 : DURATION.exit);
  }

  function present() {
    phase.set("present");
    if (!held) {
      deadline = Date.now() + remaining;
      timer = setTimeout(dismiss, remaining);
    }
  }

  function show(message: string, tone: Notice["tone"] = "ok", detail?: string, badge?: string) {
    if (disposed) return;
    clearTimeout(timer);
    const entering = !untracked(current) && !untracked(reduceMotion);
    remaining = detail || tone === "error" ? LONG : SHORT;
    if (entering) phase.set("starting");
    current.set({ message, tone, detail, badge });
    if (entering) timer = setTimeout(present, 16);
    else present();
  }

  function hold(next: boolean) {
    if (held === next || !untracked(current)) return;
    held = next;
    if (untracked(phase) !== "present") return;
    if (held) {
      clearTimeout(timer);
      remaining = Math.max(0, deadline - Date.now());
    } else present();
  }

  cleanup(() => {
    disposed = true;
    clearTimeout(timer);
  });
  return { current, phase, show, clear, dismiss, hold };
}

export function Feedback(props: { state: ReturnType<typeof createFeedback>; tabBar?: boolean }) {
  const state = props.state;
  return (
    <If when={state.current()}>
      {(notice) => (
        <View
          class="absolute inset-x-0 bottom-0 items-center px-4"
          style={{ pointerEvents: "box-none", paddingBottom: Math.max(keyboardFrame().height + 12, safeArea().bottom + (props.tabBar ? 88 : 24)) }}
        >
          <ToastStack
            placement="bottomCenter"
            motion={reduceMotion() ? { duration: 0, exitDuration: 0 } : { duration: DURATION.enter, exitDuration: DURATION.exit }}
            onExpandedChange={(e) => state.hold(e.expanded)}
            onCancel={state.dismiss}
            class="w-full max-w-[420px]"
          >
            <Toast
              transitionStatus={state.phase()}
              accessibilityLabel={[notice().message, notice().badge, notice().detail].filter(Boolean).join(" · ")}
              swipeDirection="down"
              onDismissRequest={state.dismiss}
              style={reduceMotion() ? {} : transition("opacity, transform", state.phase() === "ending" ? "exit" : "enter")}
              startingClass={reduceMotion() ? undefined : "opacity-0 translate-y-3"}
              endingClass={reduceMotion() ? undefined : "opacity-0"}
            >
              <View testID="feedback-toast-card" class={`${TOAST_CARD_CLASS} px-4 py-3`} style={TOAST_SHADOW}>
                <Icon name={notice().tone === "error" ? "alert" : "check"} size="sm" tone={notice().tone === "error" ? "destructive" : "muted"} />
                <View class="min-w-0 flex-1 gap-1">
                  <View class="flex-row items-center gap-2">
                    <Text class="flex-1 text-[15px] text-popover-foreground line-clamp-3">{notice().message}</Text>
                    <If when={notice().badge}>{(badge) => <Text class="text-[13px] text-muted-foreground">{badge()}</Text>}</If>
                  </View>
                  <If when={notice().detail}>{(detail) => <Text class="text-[13px] text-muted-foreground line-clamp-3">{detail()}</Text>}</If>
                </View>
              </View>
            </Toast>
          </ToastStack>
        </View>
      )}
    </If>
  );
}
