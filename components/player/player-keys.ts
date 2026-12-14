// Playback hardware keyboard shortcuts:
// - Space / K: play & pause
// - Left / Right / J / L: back & forward 10 seconds (repeating while held)
// - Up / Down: volume up & down (repeating while held)
// - M: toggle mute
// - F: toggle fullscreen (F11 is handled natively by NSH and synced via Window.on("modeChange"); Escape leaves fullscreen via NavPage)
// - N / Shift+N: next episode (when available)
// - 0..9: seek to 0%..90% of duration (local VOD playback)
// - [ / ]: previous & next chapter (when chapters exist during local playback)
// Bound only while enabled (disabled when a panel is open or on error); `when: "notEditing"` keeps text inputs safe.
import { effect, keymap, untracked } from "nsh";

/** Seconds skipped by Left/Right and J/L (matching the controls' skip buttons). */
const SKIP_SECONDS = 10;

/** Volume increment per Up/Down step (0..1). */
const VOLUME_STEP = 0.1;

export function bindPlayerKeys(actions: {
  /** Whether shortcuts are active right now (false when a panel is open or on an error). */
  enabled: () => boolean;
  /** Whether chapter navigation shortcuts (`[` and `]`) are active (local playback with multiple chapters). */
  chaptersEnabled?: () => boolean;
  /** Whether percentage seek shortcuts (`0`..`9`) are active (seekable VOD playback). */
  seekPercentEnabled?: () => boolean;
  togglePaused: () => void;
  /** A relative seek (seconds, negative meaning back). */
  skip: (seconds: number) => void;
  /** A relative volume change. */
  volume: (delta: number) => void;
  /** Toggles audio mute (desktop). */
  toggleMute?: () => void;
  toggleFullscreen: () => void;
  /** Advances to the next episode when available. */
  nextEpisode?: () => void;
  /** Seeks to `fraction` (0..0.9) of the current episode's duration. */
  seekPercent?: (fraction: number) => void;
  /** Jumps to previous chapter (or restarts current chapter past 3s). */
  prevChapter?: () => void;
  /** Jumps to next chapter. */
  nextChapter?: () => void;
}) {
  // Handlers read via untracked so only enabled/capability flags rebuild bindings.
  const run = (fn: () => void) => () => untracked(fn);
  effect(() => {
    if (!actions.enabled()) return;
    const singleBindings: Record<string, () => void> = {
      space: run(actions.togglePaused),
      k: run(actions.togglePaused),
      f: run(actions.toggleFullscreen),
    };
    if (actions.toggleMute) {
      singleBindings.m = run(actions.toggleMute);
    }
    if (actions.nextEpisode) {
      singleBindings.n = run(actions.nextEpisode);
      singleBindings["shift+n"] = run(actions.nextEpisode);
    }
    const unbindOnce = keymap.bind(singleBindings, { when: "notEditing" });

    const unbindHeld = keymap.bind(
      {
        left: run(() => actions.skip(-SKIP_SECONDS)),
        right: run(() => actions.skip(SKIP_SECONDS)),
        j: run(() => actions.skip(-SKIP_SECONDS)),
        l: run(() => actions.skip(SKIP_SECONDS)),
        up: run(() => actions.volume(VOLUME_STEP)),
        down: run(() => actions.volume(-VOLUME_STEP)),
      },
      { when: "notEditing", repeat: true },
    );

    const unbindChapters =
      actions.chaptersEnabled?.() && actions.prevChapter && actions.nextChapter
        ? keymap.bind(
            {
              "[": run(actions.prevChapter),
              "]": run(actions.nextChapter),
            },
            { when: "notEditing" },
          )
        : undefined;

    const unbindDigits =
      actions.seekPercentEnabled?.() && actions.seekPercent
        ? keymap.bind(
            {
              "0": run(() => actions.seekPercent!(0)),
              "1": run(() => actions.seekPercent!(0.1)),
              "2": run(() => actions.seekPercent!(0.2)),
              "3": run(() => actions.seekPercent!(0.3)),
              "4": run(() => actions.seekPercent!(0.4)),
              "5": run(() => actions.seekPercent!(0.5)),
              "6": run(() => actions.seekPercent!(0.6)),
              "7": run(() => actions.seekPercent!(0.7)),
              "8": run(() => actions.seekPercent!(0.8)),
              "9": run(() => actions.seekPercent!(0.9)),
            },
            { when: "notEditing" },
          )
        : undefined;

    return () => {
      unbindOnce();
      unbindHeld();
      unbindChapters?.();
      unbindDigits?.();
    };
  });
}
