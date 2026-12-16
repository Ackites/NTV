// Playback hardware keyboard & Android TV D-pad remote shortcuts:
// - Desktop / mobile hardware keyboard (disabled while a panel is open or on error):
//   - Space / K: play & pause
//   - Left / Right / J / L: back & forward 10 seconds (repeating while held)
//   - Up / Down: volume up & down (repeating while held)
//   - M: toggle mute; F: toggle fullscreen; N / Shift+N: next episode; 0..9: seek 0%..90%; [ / ]: chapters
// - Android TV (`tv: true`): bound ONLY when player controls are HIDDEN (no panel/error); unbinding arrows and
//   enter whenever controls or panels are visible lets Android's native 2D D-pad focus search navigate freely.
//   - Left / Right (repeating): quick-skip -10s / +10s with seek HUD
//   - Enter / Space: toggle play/pause and reveal controls
//   - Up / Down: reveal controls
import { effect, keymap, untracked } from "nsh";

/** Seconds skipped by Left/Right and J/L (matching the controls' skip buttons). */
const SKIP_SECONDS = 10;

/** Volume increment per Up/Down step (0..1). */
const VOLUME_STEP = 0.1;

export function bindPlayerKeys(actions: {
  /** Android TV remote mode: active only while player controls are hidden so visible controls use native D-pad focus. */
  tv?: boolean;
  /** Whether shortcuts are active right now (false when a panel is open, on an error, or on TV while controls are visible). */
  enabled: () => boolean;
  /** Reveals the player controls on TV D-pad Up/Down when controls are hidden. */
  revealControls?: () => void;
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
    if (actions.tv) {
      const reveal = actions.revealControls ? run(actions.revealControls) : run(actions.togglePaused);
      const unbindOnce = keymap.bind(
        {
          enter: run(actions.togglePaused),
          space: run(actions.togglePaused),
          up: reveal,
          down: reveal,
        },
        { when: "notEditing" },
      );
      const unbindHeld = keymap.bind(
        {
          left: run(() => actions.skip(-SKIP_SECONDS)),
          right: run(() => actions.skip(SKIP_SECONDS)),
        },
        { when: "notEditing", repeat: true },
      );
      return () => {
        unbindOnce();
        unbindHeld();
      };
    }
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
