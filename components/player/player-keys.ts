// The playback page's hardware keyboard shortcuts (on a tablet or an emulator with a keyboard): space / K play and pause, ← / → back and forward 10 seconds (repeating while held)
// and ↑ / ↓ the volume (repeating while held), with F entering and leaving full screen. The back key and Esc leaving full screen are the page's back handling (NavPage), not bound here.
// It uses nsh's keymap, bound only while enabled (with a panel open the arrow keys and space stay with the panel's focus) and released when the page unmounts;
// a focused text input keeps it from firing.
import { effect, keymap, untracked } from "nsh";

/** How many seconds ← / → skip (the same as the controls' back and forward buttons). */
const SKIP_SECONDS = 10;

/** How much ↑ / ↓ change the volume by (0 to 1): the system volume usually has 15 steps, so one change moves at least one. */
const VOLUME_STEP = 0.1;

export function bindPlayerKeys(actions: {
  /** Whether it responds right now (false with a panel open, while casting and on an error). */
  enabled: () => boolean;
  togglePaused: () => void;
  /** A relative seek (seconds, negative meaning back). */
  skip: (seconds: number) => void;
  /** A relative volume change. */
  volume: (delta: number) => void;
  toggleFullscreen: () => void;
}) {
  // The state the handlers read should not rebuild the bindings, so only enabled is tracked
  const run = (fn: () => void) => () => untracked(fn);
  effect(() => {
    if (!actions.enabled()) return;
    const unbindOnce = keymap.bind(
      { space: run(actions.togglePaused), k: run(actions.togglePaused), f: run(actions.toggleFullscreen) },
      { when: "notEditing" },
    );
    const unbindHeld = keymap.bind(
      {
        left: run(() => actions.skip(-SKIP_SECONDS)),
        right: run(() => actions.skip(SKIP_SECONDS)),
        up: run(() => actions.volume(VOLUME_STEP)),
        down: run(() => actions.volume(-VOLUME_STEP)),
      },
      { when: "notEditing", repeat: true },
    );
    return () => {
      unbindOnce();
      unbindHeld();
    };
  });
}
