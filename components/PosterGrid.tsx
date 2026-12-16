// The shell of a media grid (shared by the rankings, search, playback history, favorites, downloads and the library): a vertical virtualized list with one card per cell and the page's horizontal margins.
// Supports both portrait poster cards (`aspect = "poster"`, 2:3, default) and landscape video cards (`aspect = "landscape"`, 16:9).
// Columns: portrait uses 3 on a phone and ~5–8 on a tablet; landscape uses 2 on a phone and ~3–5 on a tablet;
// a grid narrower than 600 points (the "我的" side column upright) keeps the phone margins (ui/layout's compactGrid).
// When a rotation or aspect switch changes the column geometry the list is rebuilt (the scroll position back at the top); nothing is drawn before the width is measured, so a frame is not laid out with the wrong column count.
// With nothing at all no list is drawn and `empty` sits in the middle of the available area (ui's Centered), since the list's empty slot sits on top of the content without filling the height.
// While the first page is still loading, `loading` fills the grid with matching aspect skeletons through the very same list and cell geometry (one source of truth for the columns and spacing),
// so the real cards land exactly where their placeholders were and the page never jumps from a centered spinner to a full grid.
// Loading more (onLoadMore) fires LOAD_AHEAD screens early: a page is about two screens, so a fast flick brings the next page before the momentum reaches the bottom
// instead of hitting the bottom and bouncing. The row height is estimated from the real cell width (EST_EXTRA), so unmeasured rows differ little and the total height does not jump while scrolling.
// With the keyboard up a poster tap still opens it (ui's TAP_THROUGH) without a first tap to dismiss the keyboard.
import { computed, type JSX, List, signal, View, windowSize } from "nsh";
import { activeForm, canPullToRefresh, Centered, compactGrid, GAP, gutter, isTv, PAD, PAD_X, PosterSkeleton, posterColumns, Skeleton, TabBarSpacer, TAP_THROUGH } from "../ui";

/** Grid card aspect ratio: portrait 2:3 (`"poster"`, default) or horizontal 16:9 (`"landscape"`). */
export type GridAspect = "poster" | "landscape";

/** The horizontal padding of the list content and of a cell, adding up to the page margin (8 + 8 = 16 compact, 24 + 8 = 32 desktop, 40 + 8 = 48 tablet/TV; extra vertical TV cell clearance prevents focus-scale clipping). */
const COMPACT_SPACING = { content: PAD_X.compact, cell: PAD.compact } as const;
const DESKTOP_SPACING = { content: PAD_X.section, cell: PAD.compact } as const;
const TABLET_SPACING = { content: "px-10", cell: PAD.compact } as const;
const TV_SPACING = { content: "px-10", cell: "px-2 py-2.5" } as const;
const spacing = (width: number) =>
  compactGrid(width) ? COMPACT_SPACING : isTv() ? TV_SPACING : activeForm() === "desktop" ? DESKTOP_SPACING : TABLET_SPACING;

/** How many screens from the end the next page loads (nsh defaults to 1, where a fast flick reaches the bottom and only carries on after the bounce). */
const LOAD_AHEAD = 3;

/** The height (points) of a cell besides the artwork: its vertical padding, the gap between artwork and title and one title line. */
const EST_EXTRA = 40;

/** Minimum width (points) of a 16:9 landscape column on a tablet (~3 columns upright, 4–5 sideways). */
const MIN_LANDSCAPE_WIDTH = 220;
const LANDSCAPE_RATIO = { aspectRatio: 16 / 9 } as const;

/** Column count for 16:9 horizontal cards: 2 on a phone and scaled by measured width on tablet, desktop, and TV. */
function landscapeColumns(width: number): number {
  if (activeForm() === "phone") return 2;
  const g = compactGrid(width) ? 16 : gutter();
  return Math.max(2, Math.floor((width - 2 * g) / MIN_LANDSCAPE_WIDTH));
}

/** The estimated height of a row: the artwork (2:3 or 16:9) plus EST_EXTRA, with `width` the grid's width (the screen's on a phone). */
function estimatedRow(width: number, columns: number, landscape: boolean): number {
  const compact = compactGrid(width);
  const padX = compact ? 16 : activeForm() === "desktop" ? 48 : 80;
  const inner = width - padX;
  const cell = inner / columns - 16;
  const ratio = landscape ? 9 / 16 : 1.5;
  return Math.max(landscape ? 96 : 120, Math.round(cell * ratio + EST_EXTRA));
}

/** How many skeleton cells fill the grid while the first page loads: enough to cover a tall screen without laying out a page's worth of them. */
const SKELETON_ROWS = 4;
const SKELETON_ROW_INDICES = Array.from({ length: SKELETON_ROWS }, (_, i) => i);

function LandscapeSkeleton() {
  return (
    <View class={GAP.compact} accessibilityElementsHidden>
      <Skeleton class="rounded-(--radius)" style={LANDSCAPE_RATIO} />
      <View class="h-5 justify-center">
        <Skeleton class="h-3 w-3/4" round />
      </View>
    </View>
  );
}

export function PosterGrid<T>(props: {
  each: readonly T[];
  keyExtractor: (item: T, index: number) => string;
  /** Card aspect ratio: `"poster"` (2:3 portrait, default) or `"landscape"` (16:9 horizontal). */
  aspect?: GridAspect;
  /** The vertical padding of the list content (such as `pt-2 ${PAGE_END}`). */
  contentClass?: string;
  /** Placed at the end of the list (the loading spinner of loading more, the retry button). */
  footer?: JSX.Element;
  /** With nothing at all, placed in the middle of the available area (the empty state). */
  empty: JSX.Element;
  /** The first page is still loading: the grid is filled with skeletons instead of showing `empty`. */
  loading?: boolean;
  /** Inside a phone tab root page: both the end of the list and the empty state make room for the floating bottom bar. */
  tabBar?: boolean;
  onLoadMore?: () => void;
  /** Native pull-to-refresh on the existing scroll owner, without wrapping a virtualized grid. */
  onRefresh?: () => void;
  refreshing?: boolean;
  /** Dismisses the keyboard while dragging (search results). */
  dismissKeyboard?: boolean;
  /** One cell's content; the cell already has its spacing, so overlays (`absolute`) can go inside it. */
  children: (item: () => T) => JSX.Element;
}) {
  const form = activeForm();
  const width = signal(0);
  /** Memoized once per update so expensive caller-side `each` getters are not invoked 3x per update. */
  const items = computed(() => props.each);
  const hasItems = computed(() => items().length > 0);
  const isLandscape = computed(() => props.aspect === "landscape");
  /** The column count: 3 (poster) or 2 (landscape) on a phone; on tablet, desktop, and TV waits for measured width (0 before layout). */
  const columns = computed(() => {
    const landscape = isLandscape();
    if (form === "phone") return landscape ? landscapeColumns(0) : posterColumns(0);
    if (width() <= 0) return 0;
    return landscape ? landscapeColumns(width()) : posterColumns(width());
  });
  /** Rebuilds the virtualized List whenever column count OR aspect ratio changes so `numColumns` and `estimatedItemSize` stay exact. */
  const layoutSlots = computed(
    () => (columns() > 0 ? [{ columns: columns(), landscape: isLandscape() }] : []),
    {
      equals: (a, b) =>
        a.length === b.length && a[0]?.columns === b[0]?.columns && a[0]?.landscape === b[0]?.landscape,
    },
  );
  const gridSpacing = computed(() => spacing(width()));
  const estRow = computed(() => estimatedRow(form !== "phone" ? width() : windowSize().width, Math.max(1, columns()), isLandscape()));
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
      onRefresh={canPullToRefresh() ? props.onRefresh : undefined}
      refreshing={props.refreshing}
    >
      {(item) => <View class={`flex-1 ${gridSpacing().cell}`}>{props.children(item)}</View>}
    </List>
  );
  /** The skeleton placeholder rows shown before the first page arrives: not virtualized and not scrollable. */
  const skeletonRows = (n: number, landscape: boolean) => {
    const colIndices = Array.from({ length: n }, (_, i) => i);
    return (
      <View class={`${gridSpacing().content} ${props.contentClass ?? ""}`} accessibilityElementsHidden>
        <Each of={SKELETON_ROW_INDICES}>
          {() => (
            <View class="flex-row">
              <Each of={colIndices}>
                {() => (
                  <View class={`flex-1 ${gridSpacing().cell}`}>
                    {landscape ? <LandscapeSkeleton /> : <PosterSkeleton />}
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
    <View class="flex-1" onLayout={form !== "phone" ? (e) => width.set(Math.round(e.bounds.size.width)) : undefined}>
      {/* The three states branch on `If`, which re-evaluates when the items or the loading flag change (the branch must not be
          chosen inside the `Each` callback, which only re-runs when the column geometry changes): the real list whenever items
          exist (it then stays mounted while more pages load), the skeleton rows while the first page is on its way, and the
          empty state only once loading has finished with nothing. */}
      <If when={hasItems()}>
        <Each of={layoutSlots()} key={(slot) => `${slot.columns}:${slot.landscape ? "landscape" : "poster"}`}>
          {(slot) => realList(slot().columns)}
        </Each>
      </If>
      <If when={props.loading && !hasItems()}>
        <Each of={layoutSlots()} key={(slot) => `${slot.columns}:${slot.landscape ? "landscape" : "poster"}`}>
          {(slot) => skeletonRows(slot().columns, slot().landscape)}
        </Each>
      </If>
      <If when={!props.loading && !hasItems()}>
        <Centered tabBar={props.tabBar}>{props.empty}</Centered>
      </If>
    </View>
  );
}
