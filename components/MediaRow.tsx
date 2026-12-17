// Horizontal media rows (posters and landscape backdrops) plus the shared ScrollRow section shell.
// On desktop, ScrollRow adds horizontal mouse-wheel / Shift+wheel translation and accessible prev/next paging buttons.
import { computed, type JSX, Scroll, type ScrollEvent, type ScrollRef, signal, View, type WheelEvent, windowSize } from "nsh";
import type { Media } from "ntv-native";
import { t } from "../lib/i18n";
import { openMedia } from "../nav";
import { imageReferer, type Plugin } from "../store/plugins";
import { activeForm, BackdropSkeleton, Button, Empty, FORM, gutter, gutterX, IconButton, isTv, PosterSkeleton, SectionHeader, wideLayout } from "../ui";
import { BackdropTile, PosterTile } from "./MediaTiles";

/** The static poster width for baseline form factors (kept for external callers); prefer `posterTileClass()` for reactive TV mode. */
export const POSTER_TILE = FORM === "phone" ? "w-28" : FORM === "tv" ? "w-44" : FORM === "desktop" ? "w-40" : "w-36";

/** Reactive poster tile width: larger 10-foot `w-44` cards on TV for living-room readability. */
export const posterTileClass = (): string => {
  const f = activeForm();
  return f === "phone" ? "w-28" : f === "tv" ? "w-44" : f === "desktop" ? "w-40" : "w-36";
};

const smallBackdropClass = (): string => (activeForm() === "phone" ? "w-64" : "w-72");
const MAX_BACKDROPS = 10;
const POSTER_SKELETONS = [0, 1, 2, 3] as const;
const WHEEL_LINE_PX = 48;

/** Width of a large landscape card (home hero & continue watching), showing the next card's edge. */
export function wideWidth(): number {
  const f = activeForm();
  if (f === "phone") return Math.round(windowSize().width * 0.82);
  if (f === "desktop") {
    const content = Math.max(480, windowSize().width - 240 - 2 * gutter());
    return Math.min(460, Math.max(280, Math.round(content / (wideLayout() ? 2.4 : 1.35))));
  }
  if (f === "tv") {
    const content = Math.max(480, windowSize().width - 208 - 2 * gutter());
    return Math.min(440, Math.max(280, Math.round(content / 2.2)));
  }
  const available = windowSize().width - 2 * gutter();
  return Math.round(available / (wideLayout() ? 2.2 : 1.25));
}

/** Computes a clamped horizontal wheel scroll target for `ScrollRow` on desktop. */
export function nextHorizontalWheelOffset(
  currentX: number,
  maxX: number,
  delta: { x: number; y: number },
  deltaMode: "points" | "lines",
  shiftKey: boolean,
): number | null {
  if (maxX <= 0) return null;
  const hasHorizontal = Math.abs(delta.x) > 0.01;
  const useVertical = !hasHorizontal && shiftKey && Math.abs(delta.y) > 0.01;
  if (!hasHorizontal && !useVertical) return null;
  const raw = hasHorizontal ? delta.x : delta.y;
  const step = deltaMode === "lines" ? raw * WHEEL_LINE_PX : raw;
  const next = Math.min(maxX, Math.max(0, currentX + step));
  return Math.abs(next - currentX) > 0.5 ? next : null;
}

/** A titled horizontally scrolling section with an optional navigable heading and inline retry on failure. */
export function ScrollRow(props: {
  title: string;
  action?: string;
  onMore?: () => void;
  error?: unknown;
  onRetry?: () => void;
  gap?: string;
  children: JSX.Element;
}) {
  const desktop = FORM === "desktop";
  const tv = isTv();
  let scrollRef: ScrollRef | undefined;
  let offsetX = 0;
  let contentWidth = 0;
  let viewportWidth = 0;
  const canPrev = signal(false);
  const canNext = signal(false);

  const syncBounds = () => {
    const maxX = Math.max(0, contentWidth - viewportWidth);
    if (offsetX > maxX) offsetX = maxX;
    const prev = offsetX > 4;
    const next = maxX > 4 && offsetX < maxX - 4;
    if (canPrev() !== prev) canPrev.set(prev);
    if (canNext() !== next) canNext.set(next);
  };

  const onScroll = (e: ScrollEvent) => {
    offsetX = e.offset.x;
    contentWidth = e.contentSize.width;
    viewportWidth = e.size.width;
    syncBounds();
  };

  const pageStep = () => Math.max(240, Math.round(viewportWidth * 0.78));

  const scrollBy = (delta: number, animated: boolean) => {
    const maxX = Math.max(0, contentWidth - viewportWidth);
    const next = Math.min(maxX, Math.max(0, offsetX + delta));
    offsetX = next;
    scrollRef?.scrollTo({ x: next, animated });
    syncBounds();
  };

  const onWheel = (e: WheelEvent) => {
    const maxX = Math.max(0, contentWidth - viewportWidth);
    const next = nextHorizontalWheelOffset(offsetX, maxX, e.delta, e.deltaMode, !!e.modifiers.shift);
    if (next === null) return;
    offsetX = next;
    scrollRef?.scrollTo({ x: next, animated: false });
    syncBounds();
  };

  const showPager = computed(() => desktop && (canPrev() || canNext()));

  return (
    <View class="gap-3">
      <SectionHeader
        title={props.title}
        action={props.action}
        onAction={props.onMore}
        trailing={
          showPager() ? (
            <>
              <IconButton
                icon="back"
                label={t("desktop.scroll_prev")}
                variant="ghost"
                size="sm"
                disabled={!canPrev()}
                onPress={() => scrollBy(-pageStep(), true)}
              />
              <IconButton
                icon="forward"
                label={t("desktop.scroll_next")}
                variant="ghost"
                size="sm"
                disabled={!canNext()}
                onPress={() => scrollBy(pageStep(), true)}
              />
            </>
          ) : undefined
        }
      />
      <If
        when={!(props.error && props.onRetry)}
        else={
          <View class={gutterX()}>
            <Empty mini icon="alert" title={t("sections.row_failed")}>
              <Button label={t("common.retry")} size="sm" variant="secondary" onPress={() => props.onRetry?.()} />
            </Empty>
          </View>
        }
      >
        <Scroll
          ref={desktop ? (node) => (scrollRef = node) : undefined}
          horizontal
          scrollbar={false}
          fadingEdgeLength={24}
          onLayout={
            desktop
              ? (e) => {
                  viewportWidth = e.bounds.size.width;
                  syncBounds();
                }
              : undefined
          }
          onScroll={desktop ? onScroll : undefined}
          onWheel={desktop ? onWheel : undefined}
          contentClass={
            desktop
              ? "flex-row"
              : tv
                ? `flex-row ${props.gap ?? "gap-4"} ${gutterX()} py-3`
                : `flex-row ${props.gap ?? "gap-3"} ${gutterX()}`
          }
        >
          {desktop ? (
            <View
              class={`flex-row shrink-0 ${props.gap ?? "gap-3"} ${gutterX()}`}
              onLayout={(e) => {
                contentWidth = e.bounds.size.width;
                syncBounds();
              }}
            >
              {props.children}
            </View>
          ) : (
            props.children
          )}
        </Scroll>
      </If>
    </View>
  );
}

interface MediaRowProps {
  title: string;
  plugin: Plugin;
  items: readonly Media[] | undefined;
  onMore?: () => void;
  error?: unknown;
  onRetry?: () => void;
}

/** Horizontal row of portrait posters; shows skeletons while `items` is undefined. */
export function MediaRow(props: MediaRowProps) {
  const referer = computed(() => imageReferer(props.plugin));
  const tileClass = posterTileClass();
  return (
    <ScrollRow title={props.title} onMore={props.onMore} error={props.error} onRetry={props.onRetry}>
      <If when={props.items} else={<Each of={POSTER_SKELETONS}>{() => <PosterSkeleton class={tileClass} />}</Each>}>
        {(items) => (
          <Each of={items()} key={(m) => m.id}>
            {(media) => (
              <PosterTile
                media={media()}
                referer={referer()}
                class={tileClass}
                onPress={() => openMedia(props.plugin.manifest.id, media())}
              />
            )}
          </Each>
        )}
      </If>
    </ScrollRow>
  );
}

/** Horizontal row of landscape backdrop cards (hero wide cards or smaller cards). */
export function BackdropRow(props: MediaRowProps & { wide?: boolean }) {
  const referer = computed(() => imageReferer(props.plugin));
  const wideStyle = computed(() => ({ width: wideWidth() }));
  const smallClass = smallBackdropClass();
  const capped = computed(() => props.items?.slice(0, MAX_BACKDROPS) ?? []);
  const card = (child: () => JSX.Element) =>
    props.wide ? <View style={wideStyle()}>{child()}</View> : <View class={smallClass}>{child()}</View>;
  return (
    <ScrollRow title={props.title} onMore={props.onMore} error={props.error} onRetry={props.onRetry}>
      <If when={props.items} else={card(() => <BackdropSkeleton />)}>
        <Each of={capped()} key={(m) => m.id}>
          {(media) =>
            card(() => (
              <BackdropTile
                media={media()}
                referer={referer()}
                onPress={() => openMedia(props.plugin.manifest.id, media())}
              />
            ))
          }
        </Each>
      </If>
    </ScrollRow>
  );
}
