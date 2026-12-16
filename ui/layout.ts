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
// - Readable width: left-aligned up to 760pt on desktop; centered into one 720pt column on tablet; full width on phone.
import { platform, screenReaderEnabled, token, windowSize } from "nsh";
import { titleBar } from "nsh/desktop";
import { PAD_X, SPACE } from "./spacing";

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

/** The band the native window controls occupy at the top of the window (points). */
export interface CaptionArea {
  /** The band's height. */
  height: number;
  /** The width the controls take at the left end (macOS traffic lights). */
  left: number;
  /** The width the controls take at the right end (Windows caption buttons). */
  right: number;
}

const NO_CAPTION: CaptionArea = { height: 0, left: 0, right: 0 };

/**
 * Desktop: the hidden title bar's band (reactive), with the 44pt fallback height; zeros on phone and tablet.
 * Full-window surfaces (overlays, edge panels) keep their own controls out of it so the native buttons stay clear.
 */
export function captionArea(): CaptionArea {
  if (FORM !== "desktop") return NO_CAPTION;
  const tb = titleBar();
  return { height: tb.height > 0 ? tb.height : DESKTOP_TITLE_BAR_HEIGHT, left: tb.left, right: tb.right };
}

/** A pointer or screen reader needs a visible alternative to mobile pull-to-refresh. */
export const canPullToRefresh = () => (platform.os === "ios" || platform.os === "android") && !screenReaderEnabled();

/** The page's horizontal margins (points). */
export const GUTTER = FORM === "tablet" ? 48 : FORM === "desktop" ? SPACE.region : SPACE.container;

/** Horizontal padding class matching `GUTTER` (section titles, horizontal rows, body text). */
export const GUTTER_X = FORM === "tablet" ? "px-12" : FORM === "desktop" ? PAD_X.region : PAD_X.container;

/** Horizontal outer margin class matching `GUTTER` (cards without their own outer padding). */
export const GUTTER_MX = FORM === "tablet" ? "mx-12" : FORM === "desktop" ? "mx-8" : "mx-4";

/** Readable content column: left-aligned up to 760pt on desktop, centered up to 720pt on tablet, full width on phone. */
export const READABLE = FORM === "desktop" ? "w-full max-w-[760px]" : "w-full max-w-[720px] self-center";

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
