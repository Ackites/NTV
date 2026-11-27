// The layout scale: the page margins, readable width, wide screen test and poster grid columns of a phone and a tablet. Pages and components take the tablet adaptation from here instead of judging the device themselves.
//
// - A tablet is judged by `platform.idiom` (on Android the shortest side being 600dp or more, whatever the orientation) rather than by width, since a phone sideways also has 640dp or more.
// - The readable width: list, form and explanatory pages center into one column on a tablet (720 at most) instead of filling the screen.
import { platform, windowSize } from "nsh";

/** A tablet, which does not change while running. */
export const TABLET = platform.idiom === "pad";

export const RAIL_WIDTH = 96;

/** The page's horizontal margins (points). */
export const GUTTER = TABLET ? 32 : 16;

/** The class of the page's horizontal margins, for content leaving its own margins (section titles, a horizontal row's contentClass, body text). */
export const GUTTER_X = TABLET ? "px-8" : "px-4";

/** The class of the page's horizontal outer margins, for blocks without padding of their own (cards). */
export const GUTTER_MX = TABLET ? "mx-8" : "mx-4";

/** Cancels the outer page margins and fills the page width (where the outer layer has margins and this block has to scroll sideways to the edges). */
export const BLEED_X = TABLET ? "-mx-8" : "-mx-4";

/** A readable width column, centered and at most 720 points on a tablet and the full width on a phone. */
export const READABLE = "w-full max-w-[720px] self-center";

/** A wide screen: a sideways tablet (subscribed where read, changing on rotation). */
export function wideLayout(): boolean {
  const { width, height } = windowSize();
  return TABLET && width > height;
}

export function tabContentWidth(): number {
  return windowSize().width - (TABLET ? RAIL_WIDTH : 0);
}

/** The minimum width (points) of a poster column on a tablet, giving about 4 columns upright and 7 to 8 sideways. */
const MIN_POSTER_WIDTH = 128;

export function posterColumns(width: number): number {
  if (!TABLET) return 3;
  return Math.max(4, Math.floor((width - 2 * GUTTER) / MIN_POSTER_WIDTH));
}
