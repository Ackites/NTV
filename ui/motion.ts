// The motion tokens: every duration, curve and spring in the app comes from here, so a press, a menu opening, a tab indicator moving and a list closing a gap
// share one rhythm instead of each file inventing its own number.
//
// The rules the tokens encode (they are what makes motion read as deliberate rather than generic):
// - **Entrances ease out** (fast start, gentle landing): arriving near the destination at once makes the interface feel instant.
// - **Exits ease in and are shorter**: an element leaving should get out of the user's way, not be admired on the way out. Exits never bounce.
// - **Moves on screen ease in and out**: a tab indicator or a row closing a gap accelerates and lands softly.
// - **A direct tap is snappier than that** (`snap`, a strong ease-out): the finger is already there, so the reaction must not feel delayed.
// - **Springs are for gestures and boxes**: a release, a capsule springing open, rows closing a gap. The larger the surface, the less bounce: sheets and pages do not bounce at all.
//
// Two vocabularies are needed because nsh takes curves in two forms: CSS style strings in `ViewStyle.transitionTimingFunction` (`TRANSITION_EASE`)
// and React Native style names or Bézier control points in `Animated` / `createMotion` (`EASE`). The two sides of each name are the same curve.
import type { Easing, LayoutAnimationAnimation, ViewStyle } from "nsh";

/** How long each kind of change takes (ms). */
export const DURATION = {
  /** A press's own feedback and the state colors that come with it: as short as it can be while still being seen. */
  press: 150,
  /** Something arriving: a menu, a panel, a toast, an image fading in, a tab's content. */
  enter: 220,
  /** Something leaving: shorter than its entrance. */
  exit: 160,
  /** Something moving or resizing while it stays on screen: a tab indicator, a row closing a gap, a collapsing bar. */
  move: 260,
} as const;

/** The curves for `ViewStyle.transitionTimingFunction` (CSS spelling). */
export const TRANSITION_EASE = {
  enter: "ease-out",
  exit: "ease-in",
  move: "ease-in-out",
  /** A direct tap: a snappier launch and a longer settle than `enter`, which is what makes a control feel like it answers the finger. */
  snap: "cubic-bezier(0.2, 0.9, 0.2, 1)",
} as const satisfies Record<string, NonNullable<ViewStyle["transitionTimingFunction"]>>;

/** The same curves for `createMotion` / `Animated` (`Easing` spelling). */
export const EASE = {
  enter: "easeOut",
  exit: "easeIn",
  move: "easeInOut",
  /** A direct tap (see `TRANSITION_EASE.snap`). */
  snap: [0.2, 0.9, 0.2, 1],
  /** Travels about 10% past its mark and settles back: small confirmations only (a check mark, a badge), never a panel or a page. */
  overshoot: [0.34, 1.46, 0.64, 1],
} as const satisfies Record<string, Easing>;

/** The timing of an entrance, spread into a `play` call or a keyframe timing. */
export const ENTER = { duration: DURATION.enter, easing: EASE.enter } as const;

/** The timing of an exit. */
export const EXIT = { duration: DURATION.exit, easing: EASE.exit } as const;

/** The timing of a move on screen. */
export const MOVE = { duration: DURATION.move, easing: EASE.move } as const;

/**
 * The springs, as physical springs (`stiffness`, `damping`, `mass`), so they time themselves and last until they settle.
 * The bounce falls as the moving surface grows, which is the rule that keeps motion from looking toy-like: a small box may rebound, a large one must not.
 */
export const SPRING = {
  /** A small box springing open or closed (the search field expanding): a little bounce, settled in about 0.35 s. */
  box: { stiffness: 260, damping: 28 },
  /** Rows closing the gap a deleted one left, and the neighbours answering: no visible overshoot, since a whole list rebounding shakes the screen. */
  reflow: { stiffness: 220, damping: 30 },
  /** A released gesture carrying its velocity into place (a panel snapping back). */
  release: { stiffness: 200, damping: 24 },
} as const satisfies Record<string, LayoutAnimationAnimation & { stiffness: number }>;

/** How long a transition of each rhythm takes: `snap` is a press's own feedback, the others their namesake duration. */
const TRANSITION_DURATION: Record<keyof typeof TRANSITION_EASE, number> = {
  enter: DURATION.enter,
  exit: DURATION.exit,
  move: DURATION.move,
  snap: DURATION.press,
};

/**
 * A `ViewStyle` transition for `properties` (a CSS property list such as `"opacity"` or `"transform, background-color"`).
 * `timing` picks the rhythm: `"snap"` for a press, `"enter"`, `"exit"` or `"move"` (the default).
 */
export function transition(properties: string, timing: keyof typeof TRANSITION_EASE = "move"): ViewStyle {
  return {
    transitionProperty: properties,
    transitionDuration: TRANSITION_DURATION[timing],
    transitionTimingFunction: TRANSITION_EASE[timing],
  };
}

