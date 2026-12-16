// The layout scale: form factor ("phone" | "tablet" | "desktop" | "tv"), page margins, readable width,
// wide-layout test, desktop title-bar height, and poster grid columns.
// Pages and components read form-factor adaptation from here instead of inspecting `platform` directly.
//
// - `NATIVE_FORM` (and static `FORM`) distinguishes four interface families at launch:
//   * `"desktop"` (`platform.desktop === true`): Windows/macOS/Linux desktop windows with a persistent left sidebar and hidden title bar;
//   * `"tv"` (`platform.idiom === "tv"`): Android TV / 10-foot living-room landscape shell with overscan-safe margins and D-pad navigation;
//   * `"tablet"` (`platform.idiom === "pad"`): Android/iPad tablets (shortest side >= 600dp) with floating top bar and two-column Settings;
//   * `"phone"`: compact touch devices with the floating bottom tab bar.
// - `formFactor` / `activeForm()` / `isTv()` are reactive on non-desktop devices so the manual TV Mode switch in Settings
//   (`store/tv-mode.ts`) can toggle between TV and phone/tablet live without requiring a cold restart.
// - `wideLayout()` is reactive (tracks `formFactor()` and `windowSize()`): always true on TV, a sideways tablet, or a desktop window >= 840pt.
// - Page gutters: 16pt on phone, 32pt on desktop (beside the persistent sidebar), 48pt on tablet and TV (5% overscan-safe).
// - Readable width: left-aligned up to 760pt on desktop and TV; centered into one 720pt column on tablet; full width on phone.
import { computed, platform, screenReaderEnabled, token, windowSize } from "nsh";
import { titleBar } from "nsh/desktop";
import { tvModePref } from "../store/tv-mode";
import { PAD_X, SPACE } from "./spacing";

export type FormFactor = "phone" | "tablet" | "desktop" | "tv";

/**
 * The inner radius for a rounded child that sits inside a rounded parent (the continuous-corners rule):
 *   inner = outer - inset
 * where inset is the padding between the parent's edge and the child.
 */
export function innerRadius(outer: "radius" | "radius-artwork", inset: number): number {
  const r = Number(token(outer));
  return Math.max(2, r - inset);
}

/** Native form factor detected from the host platform at launch. */
export const NATIVE_FORM: FormFactor = platform.desktop
  ? "desktop"
  : platform.idiom === "tv"
    ? "tv"
    : platform.idiom === "pad"
      ? "tablet"
      : "phone";

/** Static form factor detected at launch (kept for zero-overhead desktop/phone/tablet paths). */
export const FORM: FormFactor = NATIVE_FORM;

/** Reactive active form factor honoring the device-local TV Mode override on non-desktop builds. */
export const formFactor = computed<FormFactor>(() => {
  if (platform.desktop) return "desktop";
  const pref = tvModePref();
  if (pref === "on") return "tv";
  if (pref === "off") return platform.idiom === "pad" ? "tablet" : "phone";
  return NATIVE_FORM;
});

/** Reads the reactive active form factor. */
export const activeForm = (): FormFactor => formFactor();

/** Whether the 10-foot TV experience is currently active (native Android TV or manual TV Mode override). */
export const isTv = (): boolean => formFactor() === "tv";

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
 * Desktop: the hidden title bar's band (reactive), with the 44pt fallback height; zeros on phone, tablet, and TV.
 * Full-window surfaces (overlays, edge panels) keep their own controls out of it so the native buttons stay clear.
 */
export function captionArea(): CaptionArea {
  if (FORM !== "desktop") return NO_CAPTION;
  const tb = titleBar();
  return { height: tb.height > 0 ? tb.height : DESKTOP_TITLE_BAR_HEIGHT, left: tb.left, right: tb.right };
}

/** A pointer, TV remote, or screen reader needs a visible alternative to mobile pull-to-refresh. */
export const canPullToRefresh = () =>
  (platform.os === "ios" || platform.os === "android") && !isTv() && !screenReaderEnabled();

/** Reactive page horizontal margin (points): 48pt overscan-safe on TV/tablet, 32pt on desktop, 16pt on phone. */
export function gutter(): number {
  const form = formFactor();
  return form === "tv" || form === "tablet" ? 48 : form === "desktop" ? SPACE.region : SPACE.container;
}

/** Reactive horizontal padding class matching `gutter()`. */
export function gutterX(): string {
  const form = formFactor();
  return form === "tv" || form === "tablet" ? "px-12" : form === "desktop" ? PAD_X.region : PAD_X.container;
}

/** Reactive horizontal outer margin class matching `gutter()`. */
export function gutterMx(): string {
  const form = formFactor();
  return form === "tv" || form === "tablet" ? "mx-12" : form === "desktop" ? "mx-8" : "mx-4";
}

/** Reactive readable content column: left-aligned up to 760pt on desktop/TV, centered up to 720pt on tablet/phone. */
export function readableClass(): string {
  const form = formFactor();
  return form === "desktop" || form === "tv" ? "w-full max-w-[760px]" : "w-full max-w-[720px] self-center";
}

/** Static page horizontal margins (points) matching `FORM`. */
export const GUTTER = FORM === "tablet" || FORM === "tv" ? 48 : FORM === "desktop" ? SPACE.region : SPACE.container;

/** Static horizontal padding class matching `GUTTER`. */
export const GUTTER_X = FORM === "tablet" || FORM === "tv" ? "px-12" : FORM === "desktop" ? PAD_X.region : PAD_X.container;

/** Static horizontal outer margin class matching `GUTTER`. */
export const GUTTER_MX = FORM === "tablet" || FORM === "tv" ? "mx-12" : FORM === "desktop" ? "mx-8" : "mx-4";

/** Static readable content column matching `FORM`. */
export const READABLE = FORM === "desktop" || FORM === "tv" ? "w-full max-w-[760px]" : "w-full max-w-[720px] self-center";

/**
 * Bottom clearance for scrollable pages: 24 points beyond any system gesture/navigation bar
 * (on desktop and TV `safe-area-inset-bottom` is 0, leaving a clean 24pt bottom margin).
 */
export const PAGE_END = "pb-[calc(env(safe-area-inset-bottom)+24px)]";

/** Minimum window width (points) for desktop wide layouts (side-column detail hero, landscape player). */
const DESKTOP_WIDE_MIN = 840;

/** Wide layout: always true on TV, a sideways tablet, or a desktop window at least 840pt wide (reactive). */
export function wideLayout(): boolean {
  const form = formFactor();
  if (form === "tv") return true;
  const { width, height } = windowSize();
  if (form === "desktop") return width >= DESKTOP_WIDE_MIN;
  if (form === "tablet") return width > height;
  return false;
}

/** Minimum poster column width (points) on tablet (~4 columns upright, 7-8 sideways). */
const MIN_TABLET_POSTER_WIDTH = 128;

/** Minimum poster column width (points) on desktop (~4-10 columns depending on window width). */
const MIN_DESKTOP_POSTER_WIDTH = 148;

/** Minimum poster column width (points) on TV (~5 columns on 960pt 1080p logical TV width). */
const MIN_TV_POSTER_WIDTH = 168;

/** A grid narrower than this (points) falls back to compact 16pt margins (e.g. upright tablet Settings pane). */
const COMPACT_GRID = 600;

/** Whether a poster grid of `width` uses compact phone-like margins (16pt). */
export function compactGrid(width: number): boolean {
  const form = formFactor();
  if (form === "tv") return false;
  return form === "phone" || width < COMPACT_GRID;
}

/** Poster grid column count: always 3 on phone; measured width minus margins on tablet, desktop, and TV (at least 3). */
export function posterColumns(width: number): number {
  const form = formFactor();
  if (form === "phone") return 3;
  const margin = compactGrid(width) ? 16 : gutter();
  const minPoster =
    form === "tv"
      ? MIN_TV_POSTER_WIDTH
      : form === "desktop"
        ? MIN_DESKTOP_POSTER_WIDTH
        : MIN_TABLET_POSTER_WIDTH;
  return Math.max(3, Math.floor((width - 2 * margin) / minPoster));
}
