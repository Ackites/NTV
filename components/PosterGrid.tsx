// The shell of a poster grid (shared by the rankings, search, playback history, favorites, downloads and the library): a vertical virtualized list with one poster per cell and the page's horizontal margins.
// Columns: 3 on a phone and on a tablet by the grid's real width (measured, so the "我的" side column gets fewer), about 5 upright and 7 to 8 sideways;
// a grid narrower than 600 points (the "我的" side column upright) keeps the phone margins (ui/layout's compactGrid).
// When a rotation changes the column count the list is rebuilt (the scroll position back at the top); nothing is drawn before the width is measured, so a frame is not laid out with the wrong column count.
// With nothing at all no list is drawn and `empty` sits in the middle of the available area (ui's Centered), since the list's empty slot sits on top of the content without filling the height.
// While the first page is still loading, `loading` fills the grid with poster skeletons through the very same list and cell geometry (one source of truth for the columns and spacing),
// so the real posters land exactly where their placeholders were and the page never jumps from a centered spinner to a full grid.
// Loading more (onLoadMore) fires LOAD_AHEAD screens early: a page is about two screens, so a fast flick brings the next page before the momentum reaches the bottom
// instead of hitting the bottom and bouncing. The row height is estimated from the real cell width (EST_EXTRA), so unmeasured rows differ little and the total height does not jump while scrolling.
// With the keyboard up a poster tap still opens it (ui's TAP_THROUGH) without a first tap to dismiss the keyboard.
import { computed, type JSX, List, signal, View, windowSize } from "nsh";
import { Centered, compactGrid, PosterSkeleton, posterColumns, TABLET, TabBarSpacer, TAP_THROUGH } from "../ui";

/** The horizontal padding of the list content and of a cell, adding up to the page margin (10 + 6 = 16 on a phone and a narrow grid, 40 + 8 = 48 on a tablet). */
const COMPACT_SPACING = { content: "px-2.5", cell: "p-1.5" } as const;
const WIDE_SPACING = { content: "px-10", cell: "p-2" } as const;
const spacing = (width: number) => (compactGrid(width) ? COMPACT_SPACING : WIDE_SPACING);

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

/** How many skeleton cells fill the grid while the first page loads: enough to cover a tall screen without laying out a page's worth of them. */
const SKELETON_ROWS = 4;
const SKELETON_ROW_INDICES = Array.from({ length: SKELETON_ROWS }, (_, i) => i);

export function PosterGrid<T>(props: {
  each: readonly T[];
  keyExtractor: (item: T, index: number) => string;
  /** The vertical padding of the list content (such as `pt-2 ${PAGE_END}`). */
  contentClass?: string;
  /** Placed at the end of the list (the loading spinner of loading more, the retry button). */
  footer?: JSX.Element;
  /** With nothing at all, placed in the middle of the available area (the empty state). */
  empty: JSX.Element;
  /** The first page is still loading: the grid is filled with poster skeletons instead of showing `empty`. */
  loading?: boolean;
  /** Inside a phone tab root page: both the end of the list and the empty state make room for the floating bottom bar. */
  tabBar?: boolean;
  onLoadMore?: () => void;
  /** Dismisses the keyboard while dragging (search results). */
  dismissKeyboard?: boolean;
  /** One cell's content; the cell already has its spacing, so overlays (`absolute`) can go inside it. */
  children: (item: () => T) => JSX.Element;
}) {
  const width = signal(0);
  /** Memoized once per update so expensive caller-side `each` getters are not invoked 3x per update. */
  const items = computed(() => props.each);
  const hasItems = computed(() => items().length > 0);
  /** The column count: always 3 on a phone and on a tablet it waits for the measured width (nothing is drawn while it is 0). */
  const columns = computed(() => (TABLET ? (width() > 0 ? posterColumns(width()) : 0) : posterColumns(0)));
  const columnList = computed(() => (columns() > 0 ? [columns()] : []), {
    equals: (a, b) => a.length === b.length && a[0] === b[0],
  });
  const gridSpacing = computed(() => spacing(width()));
  const estRow = computed(() => estimatedRow(TABLET ? width() : windowSize().width, Math.max(1, columns())));
  /** The real list: used both when items exist and when items just arrived after showing skeletons. */
  const realList = (n: number) => (
    <List
      scrollbar={false}
      each={items()}
      numColumns={n}
      keyExtractor={props.keyExtractor}
      estimatedItemSize={estRow()}
      loadMoreThreshold={LOAD_AHEAD}
      keyboardShouldPersistTaps={TAP_THROUGH}
      class="flex-1"
      contentClass={`${gridSpacing().content} ${props.contentClass ?? ""}`}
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
      {(item) => <View class={`flex-1 ${gridSpacing().cell}`}>{props.children(item)}</View>}
    </List>
  );
  /** The skeleton placeholder rows shown before the first page arrives: not virtualized and not scrollable. */
  const skeletonRows = (n: number) => {
    const colIndices = Array.from({ length: n }, (_, i) => i);
    return (
      <View class={`${gridSpacing().content} ${props.contentClass ?? ""}`} accessibilityElementsHidden>
        <Each of={SKELETON_ROW_INDICES}>
          {() => (
            <View class="flex-row">
              <Each of={colIndices}>
                {() => (
                  <View class={`flex-1 ${gridSpacing().cell}`}>
                    <PosterSkeleton />
                  </View>
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
    );
  };
  return (
    <View class="flex-1" onLayout={TABLET ? (e) => width.set(Math.round(e.bounds.size.width)) : undefined}>
      {/* The three states branch on `If`, which re-evaluates when the items or the loading flag change (the branch must not be
          chosen inside the `Each` callback, which only re-runs when the column count changes): the real list whenever items
          exist (it then stays mounted while more pages load), the skeleton rows while the first page is on its way, and the
          empty state only once loading has finished with nothing. */}
      <If when={hasItems()}>
        <Each of={columnList()} key={(n) => String(n)}>
          {(n) => realList(n())}
        </Each>
      </If>
      <If when={props.loading && !hasItems()}>
        <Each of={columnList()} key={(n) => String(n)}>
          {(n) => skeletonRows(n())}
        </Each>
      </If>
      <If when={!props.loading && !hasItems()}>
        <Centered tabBar={props.tabBar}>{props.empty}</Centered>
      </If>
    </View>
  );
}
