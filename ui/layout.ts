// The layout scale: form factor ("phone" | "tablet" | "desktop"), page margins, readable width,
// wide-layout test, desktop title-bar height, and poster grid columns.
// Pages and components read form-factor adaptation from here instead of inspecting `platform` directly.
//
// - `FORM` distinguishes three interface families:
//   * `"desktop"` (`platform.desktop === true`): Windows/macOS/Linux desktop windows with a persistent left sidebar and hidden title bar;
//   * `"tablet"` (`platform.idiom === "pad"`): Android/iPad tablets (shortest side >= 600dp) with floating top bar and two-column Settings;
//   * `"phone"`: compact touch devices with the floating bottom tab bar.
// - `wideLayout()` is reactive (tracks `windowSize()`): a sideways tablet, or a desktop window at least 840pt wide.
// - Page gutters: 16pt on phone, 32pt on desktop (beside the persistent sidebar), 48pt on tablet.
// - Readable width: list and form pages center into one column (720pt max) on tablet and desktop.
import { platform, screenReaderEnabled, token, windowSize } from "nsh";

export type FormFactor = "phone" | "tablet" | "desktop";

/**
 * The inner radius for a rounded child that sits inside a rounded parent (the continuous-corners rule):
 *   inner = outer - inset
 * where inset is the padding between the parent's edge and the child.
 */
export function innerRadius(outer: "radius" | "radius-artwork", inset: number): number {
  const r = Number(token(outer));
  return Math.max(2, r - inset);
}

/** The active form factor, fixed for the lifetime of the app process. */
export const FORM: FormFactor = platform.desktop
  ? "desktop"
  : platform.idiom === "pad"
    ? "tablet"
    : "phone";

/** Height (points) of the custom hidden title bar on desktop windows. */
export const DESKTOP_TITLE_BAR_HEIGHT = 44;

/** A pointer or screen reader needs a visible alternative to mobile pull-to-refresh. */
export const canPullToRefresh = () => (platform.os === "ios" || platform.os === "android") && !screenReaderEnabled();

/** The page's horizontal margins (points). */
export const GUTTER = FORM === "tablet" ? 48 : FORM === "desktop" ? 32 : 16;

/** Horizontal padding class matching `GUTTER` (section titles, horizontal rows, body text). */
export const GUTTER_X = FORM === "tablet" ? "px-12" : FORM === "desktop" ? "px-8" : "px-4";

/** Horizontal outer margin class matching `GUTTER` (cards without their own outer padding). */
export const GUTTER_MX = FORM === "tablet" ? "mx-12" : FORM === "desktop" ? "mx-8" : "mx-4";

/** A readable width column, centered and at most 720 points on tablet and desktop, full width on phone. */
export const READABLE = "w-full max-w-[720px] self-center";

/**
 * Bottom clearance for scrollable pages: 24 points beyond any system gesture/navigation bar
 * (on desktop `safe-area-inset-bottom` is 0, leaving a clean 24pt bottom margin).
 */
export const PAGE_END = "pb-[calc(env(safe-area-inset-bottom)+24px)]";

/** Minimum window width (points) for desktop wide layouts (side-column detail hero, landscape player). */
const DESKTOP_WIDE_MIN = 840;

/** Wide layout: a sideways tablet, or a desktop window at least 840pt wide (reactive on resize/rotation). */
export function wideLayout(): boolean {
  const { width, height } = windowSize();
  if (FORM === "desktop") return width >= DESKTOP_WIDE_MIN;
  if (FORM === "tablet") return width > height;
  return false;
}

/** Minimum poster column width (points) on tablet (~4 columns upright, 7-8 sideways). */
const MIN_TABLET_POSTER_WIDTH = 128;

/** Minimum poster column width (points) on desktop (~4-10 columns depending on window width). */
const MIN_DESKTOP_POSTER_WIDTH = 148;

/** A grid narrower than this (points) falls back to compact 16pt margins (e.g. upright tablet Settings pane). */
const COMPACT_GRID = 600;

/** Whether a poster grid of `width` uses compact phone-like margins (16pt). */
export function compactGrid(width: number): boolean {
  return FORM === "phone" || width < COMPACT_GRID;
}

/** Poster grid column count: always 3 on phone; measured width minus margins on tablet and desktop (at least 3). */
export function posterColumns(width: number): number {
  if (FORM === "phone") return 3;
  const gutter = compactGrid(width) ? 16 : GUTTER;
  const minPoster = FORM === "desktop" ? MIN_DESKTOP_POSTER_WIDTH : MIN_TABLET_POSTER_WIDTH;
  return Math.max(3, Math.floor((width - 2 * gutter) / minPoster));
}
