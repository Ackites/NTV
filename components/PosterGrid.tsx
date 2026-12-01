// The shell of a poster grid (shared by the rankings, search, playback history, favorites, downloads and the library): a vertical virtualized list with one poster per cell and the page's horizontal margins.
// Columns: 3 on a phone and on a tablet by the grid's real width (measured, so the "我的" side column gets fewer), about 5 upright and 7 to 8 sideways;
// a grid narrower than 600 points (the "我的" side column upright) keeps the phone margins (ui/layout's compactGrid).
// When a rotation changes the column count the list is rebuilt (the scroll position back at the top); nothing is drawn before the width is measured, so a frame is not laid out with the wrong column count.
// With nothing at all no list is drawn and `empty` sits in the middle of the available area (ui's Centered), since the list's empty slot sits on top of the content without filling the height.
// Loading more (onLoadMore) fires LOAD_AHEAD screens early: a page is about two screens, so a fast flick brings the next page before the momentum reaches the bottom
// instead of hitting the bottom and bouncing. The row height is estimated from the real cell width (EST_EXTRA), so unmeasured rows differ little and the total height does not jump while scrolling.
// With the keyboard up a poster tap still opens it (ui's TAP_THROUGH) without a first tap to dismiss the keyboard.
import { type JSX, List, signal, View, windowSize } from "nsh";
import { Centered, compactGrid, posterColumns, TABLET, TabBarSpacer, TAP_THROUGH } from "../ui";

/** The horizontal padding of the list content and of a cell, adding up to the page margin (10 + 6 = 16 on a phone and a narrow grid, 40 + 8 = 48 on a tablet). */
const spacing = (width: number) => (compactGrid(width) ? { content: "px-2.5", cell: "p-1.5" } : { content: "px-10", cell: "p-2" });

/** How many screens from the end the next page loads (nsh defaults to 1, where a fast flick reaches the bottom and only carries on after the bounce). */
const LOAD_AHEAD = 3;

/** The height (points) of a cell besides the poster: its vertical padding, the gap between poster and title and one title line. */
const EST_EXTRA = 40;

/** The estimated height of a row: the poster (2:3) plus EST_EXTRA, with `width` the grid's width (the screen's on a phone). */
function estimatedRow(width: number, columns: number): number {
  const compact = compactGrid(width);
  const inner = width - (compact ? 20 : 80);
  const cell = inner / columns - (compact ? 12 : 16);
  return Math.max(120, Math.round(cell * 1.5 + EST_EXTRA));
}

export function PosterGrid<T>(props: {
  each: readonly T[];
  keyExtractor: (item: T, index: number) => string;
  /** The vertical padding of the list content (such as `pt-2 ${PAGE_END}`). */
  contentClass?: string;
  /** Placed at the end of the list (the loading spinner of loading more, the retry button). */
  footer?: JSX.Element;
  /** With nothing at all, placed in the middle of the available area (the empty state, the spinner of the first load). */
  empty: JSX.Element;
  /** Inside a phone tab root page: both the end of the list and the empty state make room for the floating bottom bar. */
  tabBar?: boolean;
  onLoadMore?: () => void;
  /** Dismisses the keyboard while dragging (search results). */
  dismissKeyboard?: boolean;
  /** One cell's content; the cell already has its spacing, so overlays (`absolute`) can go inside it. */
  children: (item: () => T) => JSX.Element;
}) {
  const width = signal(0);
  /** The column count: always 3 on a phone and on a tablet it waits for the measured width (nothing is drawn while it is 0). */
  const columns = () => (TABLET ? (width() > 0 ? posterColumns(width()) : 0) : posterColumns(0));
  return (
    <View class="flex-1" onLayout={TABLET ? (e) => width.set(Math.round(e.bounds.size.width)) : undefined}>
      <If when={props.each.length > 0} else={<Centered tabBar={props.tabBar}>{props.empty}</Centered>}>
        <Each of={columns() > 0 ? [columns()] : []} key={(n) => String(n)}>
          {(n) => (
            <List
              scrollbar={false}
              each={props.each}
              numColumns={n()}
              keyExtractor={props.keyExtractor}
              estimatedItemSize={estimatedRow(TABLET ? width() : windowSize().width, n())}
              loadMoreThreshold={LOAD_AHEAD}
              keyboardShouldPersistTaps={TAP_THROUGH}
              class="flex-1"
              contentClass={`${spacing(width()).content} ${props.contentClass ?? ""}`}
              keyboardDismissMode={props.dismissKeyboard ? "on-drag" : undefined}
              footer={
                <>
                  {props.footer}
                  <If when={props.tabBar}>
                    <TabBarSpacer />
                  </If>
                </>
              }
              onLoadMore={props.onLoadMore}
            >
              {(item) => <View class={`flex-1 ${spacing(width()).cell}`}>{props.children(item)}</View>}
            </List>
          )}
        </Each>
      </If>
    </View>
  );
}
