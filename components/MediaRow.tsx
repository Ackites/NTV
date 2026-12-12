// Horizontal media rows (posters and landscape backdrops) plus the shared ScrollRow section shell.
import { computed, type JSX, Scroll, View, windowSize } from "nsh";
import type { Media } from "ntv-native";
import { t } from "../lib/i18n";
import { openMedia } from "../nav";
import { imageReferer, type Plugin } from "../store/plugins";
import { Button, Empty, GUTTER, GUTTER_X, PosterSkeleton, SectionHeader, Skeleton, TABLET, wideLayout } from "../ui";
import { BackdropTile, PosterTile } from "./MediaTiles";

/** The poster width: w-28 on a phone and w-36 on a tablet (shared with SectionsSkeleton). */
export const POSTER_TILE = TABLET ? "w-36" : "w-28";

const SMALL_BACKDROP = TABLET ? "w-72" : "w-64";
const MAX_BACKDROPS = 10;
const POSTER_SKELETONS = [0, 1, 2, 3] as const;
const ASPECT_WIDE = { aspectRatio: 16 / 9 } as const;

/** Width of a large landscape card (home hero & continue watching), showing the next card's edge. */
export function wideWidth(): number {
  if (!TABLET) return Math.round(windowSize().width * 0.82);
  const available = windowSize().width - 2 * GUTTER;
  return Math.round(available / (wideLayout() ? 2.2 : 1.25));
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
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} action={props.action} onAction={props.onMore} />
      <If
        when={!(props.error && props.onRetry)}
        else={
          <View class={GUTTER_X}>
            <Empty mini icon="alert" title={t("sections.row_failed")}>
              <Button label={t("common.retry")} size="sm" variant="secondary" onPress={() => props.onRetry?.()} />
            </Empty>
          </View>
        }
      >
        <Scroll horizontal scrollbar={false} contentClass={`flex-row ${props.gap ?? "gap-3"} ${GUTTER_X}`}>
          {props.children}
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
  return (
    <ScrollRow title={props.title} onMore={props.onMore} error={props.error} onRetry={props.onRetry}>
      <If when={props.items} else={<Each of={POSTER_SKELETONS}>{() => <PosterSkeleton class={POSTER_TILE} />}</Each>}>
        {(items) => (
          <Each of={items()} key={(m) => m.id}>
            {(media) => (
              <PosterTile
                media={media()}
                referer={referer()}
                class={POSTER_TILE}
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
  const capped = computed(() => props.items?.slice(0, MAX_BACKDROPS) ?? []);
  const card = (child: () => JSX.Element) =>
    props.wide ? <View style={wideStyle()}>{child()}</View> : <View class={SMALL_BACKDROP}>{child()}</View>;
  return (
    <ScrollRow title={props.title} onMore={props.onMore} error={props.error} onRetry={props.onRetry}>
      <If when={props.items} else={card(() => <Skeleton class="rounded-(--radius)" style={ASPECT_WIDE} />)}>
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
