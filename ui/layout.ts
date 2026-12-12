// The layout scale: the page margins, readable width, wide screen test and poster grid columns of a phone and a tablet. Pages and components take the tablet adaptation from here instead of judging the device themselves.
//
// - A tablet is judged by `platform.idiom` (on Android the shortest side being 600dp or more, whatever the orientation) rather than by width, since a phone sideways also has 640dp or more.
// - A wide screen is a sideways tablet: the detail page moves to a side column over a full screen still and the playback page lists the episodes beside the video. It follows rotation (subscribed where read).
// - The page margins are 16 on a phone and 48 on a tablet (which gets more breathing room); the horizontal rows, section titles and body text share one margin so the content's left edges line up.
// - The readable width: list, form and explanatory pages center into one column on a tablet (720 at most) instead of filling the screen.
// - A tablet has no navigation bar: the home page carries a search box and buttons at the top (pages/main/TabletHome) and "我的" is a two column settings page (pages/Settings).
import { platform, screenReaderEnabled, token, windowSize } from "nsh";

/**
 * The inner radius for a rounded child that sits inside a rounded parent (the continuous-corners rule):
 *   inner = outer - inset
 * where inset is the padding between the parent's edge and the child.
 * When both are equal the inner corners look glued in; reducing the inner radius by the gap keeps them
 * concentrically smooth — the same calculation Apple's SF Symbols, iOS widgets and the iPad home screen use.
 * Pass the outer radius token name and the inset in points; the result is a CSS length string.
 *
 * @example
 *   // A list card (--radius, 12 pt) contains a 4 pt inset icon tile: its radius should be 12 - 4 = 8 pt, not 7 px hard-coded
 *   style={{ borderRadius: innerRadius("radius", 4) }}
 */
export function innerRadius(outer: "radius" | "radius-artwork", inset: number): number {
  const r = Number(token(outer));
  return Math.max(2, r - inset);
}

/** A tablet, which does not change while running. */
export const TABLET = platform.idiom === "pad";

/** A pointer or screen reader needs a visible alternative to mobile pull-to-refresh. */
export const canPullToRefresh = () => (platform.os === "ios" || platform.os === "android") && !screenReaderEnabled();

/** The page's horizontal margins (points). */
export const GUTTER = TABLET ? 48 : 16;

/** The class of the page's horizontal margins, for content leaving its own margins (section titles, a horizontal row's contentClass, body text). */
export const GUTTER_X = TABLET ? "px-12" : "px-4";

/** The class of the page's horizontal outer margins, for blocks without padding of their own (cards). */
export const GUTTER_MX = TABLET ? "mx-12" : "mx-4";

/** A readable width column, centered and at most 720 points on a tablet and the full width on a phone. */
export const READABLE = "w-full max-w-[720px] self-center";

/**
 * The space at the end of a scrollable page: 24 points beyond the system gesture bar or navigation bar, so the last block does not touch the screen's bottom edge.
 * The safe area alone (`pb-[env(safe-area-inset-bottom)]`) is not enough, since it is 0 with three button navigation and on devices without a gesture bar.
 */
export const PAGE_END = "pb-[calc(env(safe-area-inset-bottom)+24px)]";

/** A wide screen: a sideways tablet (subscribed where read, changing on rotation). */
export function wideLayout(): boolean {
  const { width, height } = windowSize();
  return TABLET && width > height;
}

/** The minimum width (points) of a poster column on a tablet, giving about 4 columns upright and 7 to 8 sideways. */
const MIN_POSTER_WIDTH = 128;

/** A grid narrower than this (points) is laid out like a phone's: the "我的" side column upright is only 300 to 500 points wide, where a margin of 48 takes too much. */
const COMPACT_GRID = 600;

/** Whether a poster grid of `width` is laid out like a phone's (margin 16): a phone, or a narrow grid on a tablet. */
export function compactGrid(width: number): boolean {
  return !TABLET || width < COMPACT_GRID;
}

/** The poster grid's column count: always 3 on a phone and, on a tablet, the grid's real width less the margins, at least 3. */
export function posterColumns(width: number): number {
  if (!TABLET) return 3;
  const gutter = compactGrid(width) ? 16 : GUTTER;
  return Math.max(3, Math.floor((width - 2 * gutter) / MIN_POSTER_WIDTH));
}
