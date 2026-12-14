// Horizontal media rows (posters and landscape backdrops) plus the shared ScrollRow section shell.
import { computed, type JSX, Scroll, View, windowSize } from "nsh";
import type { Media } from "ntv-native";
import { t } from "../lib/i18n";
import { openMedia } from "../nav";
import { imageReferer, type Plugin } from "../store/plugins";
import { BackdropSkeleton, Button, Empty, FORM, GUTTER, GUTTER_X, PosterSkeleton, SectionHeader, wideLayout } from "../ui";
import { BackdropTile, PosterTile } from "./MediaTiles";

/** The poster width: w-28 on a phone, w-36 on a tablet, and w-40 on desktop (shared with SectionsSkeleton). */
export const POSTER_TILE = FORM === "phone" ? "w-28" : FORM === "desktop" ? "w-40" : "w-36";

const SMALL_BACKDROP = FORM === "phone" ? "w-64" : "w-72";
const MAX_BACKDROPS = 10;
const POSTER_SKELETONS = [0, 1, 2, 3] as const;

/** Width of a large landscape card (home hero & continue watching), showing the next card's edge. */
export function wideWidth(): number {
  if (FORM === "phone") return Math.round(windowSize().width * 0.82);
  if (FORM === "desktop") {
    const content = Math.max(480, windowSize().width - 240 - 2 * GUTTER);
    return Math.min(460, Math.max(280, Math.round(content / (wideLayout() ? 2.4 : 1.35))));
  }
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
