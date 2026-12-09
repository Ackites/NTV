// The landscape rows of a media layout: hero (the home page's first row of large still cards, about 80% of a phone's screen width, with more than two per screen on a sideways tablet and more than one upright) and backdrops (a row of smaller still cards).
// A row of posters uses components/MediaRow. An undefined items shows skeletons while both error and onRetry show "这一排加载失败" with a retry.
import { computed, type JSX, Scroll, View, windowSize } from "nsh";
import type { Media } from "ntv-native";
import { openMedia } from "../../nav";
import { imageReferer, type Plugin } from "../../store/plugins";
import { Button, Empty, GUTTER, GUTTER_X, SectionHeader, Skeleton, TABLET, wideLayout } from "../../ui";
import { BackdropTile } from "../MediaTiles";
import { t } from "../../lib/i18n";

/**
 * The width of a large landscape card (used only on the home tab), so the next card's edge always shows.
 * About 82% of a phone's screen width; on a tablet the screen width less the page margins fits 2.2 cards sideways and 1.25 upright.
 */
export function wideWidth(): number {
  if (!TABLET) return Math.round(windowSize().width * 0.82);
  const available = windowSize().width - 2 * GUTTER;
  return Math.round(available / (wideLayout() ? 2.2 : 1.25));
}

/** The most cards in one landscape row. */
const MAX_CARDS = 10;

/** The width of a small landscape card: w-64 on a phone and w-72 on a tablet. */
const SMALL = TABLET ? "w-72" : "w-64";
const ASPECT_WIDE = { aspectRatio: 16 / 9 } as const;

export function BackdropRow(props: {
  title: string;
  plugin: Plugin;
  items: readonly Media[] | undefined;
  /** Large cards (the home page's first row), small ones otherwise. */
  wide?: boolean;
  onMore?: () => void;
  error?: unknown;
  onRetry?: () => void;
}) {
  const referer = computed(() => imageReferer(props.plugin));
  const wideStyle = computed(() => ({ width: wideWidth() }));
  const capped = computed(() => props.items?.slice(0, MAX_CARDS) ?? []);
  const card = (child: () => JSX.Element) =>
    props.wide ? <View style={wideStyle()}>{child()}</View> : <View class={SMALL}>{child()}</View>;
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} onAction={props.onMore} />
      <If when={!(props.error && props.onRetry)} else={<FailedRow onRetry={() => props.onRetry?.()} />}>
        <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-3 ${GUTTER_X}`}>
          <If
            when={props.items}
            else={card(() => <Skeleton class="rounded-(--radius)" style={ASPECT_WIDE} />)}
          >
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
        </Scroll>
      </If>
    </View>
  );
}

/** A failed row: the explanation and a retry (shared by the poster and landscape rows). */
export function FailedRow(props: { onRetry: () => void }) {
  // A row inside a page is a tight space, so this is the mini empty state (icon, title and the action in one line):
  // a full-page empty state would push the sections below it around every time a row fails.
  return (
    <View class={GUTTER_X}>
      <Empty
        mini
        icon="alert"
        title={t("sections.row_failed")}
      >
        <Button label={t("common.retry")} size="sm" variant="secondary" onPress={() => props.onRetry()} />
      </Empty>
    </View>
  );
}
