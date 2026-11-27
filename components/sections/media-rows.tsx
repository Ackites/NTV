// A row of posters uses components/MediaRow. An undefined items shows skeletons while both error and onRetry show "这一排加载失败" with a retry.
import { type JSX, Scroll, Text, View, windowSize } from "nsh";
import type { Media } from "ntv-native";
import { isTablet } from "../../lib/device";
import { openMedia } from "../../nav";
import { imageReferer, type Plugin } from "../../store/plugins";
import { Button, SectionHeader, Skeleton } from "../../ui";
import { BackdropTile } from "../MediaTiles";

export const wideWidth = () => Math.round(windowSize().width * (isTablet ? 0.42 : 0.82));

/** The most cards in one landscape row. */
const MAX_CARDS = 10;

const SMALL = isTablet ? "w-80" : "w-64";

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
  const card = (child: () => JSX.Element) =>
    props.wide ? <View style={{ width: wideWidth() }}>{child()}</View> : <View class={SMALL}>{child()}</View>;
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} onAction={props.onMore} />
      <If when={!(props.error && props.onRetry)} else={<FailedRow onRetry={() => props.onRetry?.()} />}>
        <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
          <If
            when={props.items}
            else={card(() => <Skeleton class="rounded-(--radius)" style={{ aspectRatio: 16 / 9 }} />)}
          >
            {(items) => (
              <Each of={items().slice(0, MAX_CARDS)} key={(m) => m.id}>
                {(media) =>
                  card(() => (
                    <BackdropTile
                      media={media()}
                      referer={imageReferer(props.plugin)}
                      onPress={() => openMedia(props.plugin.manifest.id, media())}
                    />
                  ))
                }
              </Each>
            )}
          </If>
        </Scroll>
      </If>
    </View>
  );
}

/** A failed row: the explanation and a retry (shared by the poster and landscape rows). */
export function FailedRow(props: { onRetry: () => void }) {
  return (
    <View class="flex-row items-center gap-3 px-4">
      <Text class="flex-1 text-[15px] text-muted-foreground">这一排加载失败</Text>
      <Button label="重试" size="sm" variant="secondary" onPress={() => props.onRetry()} />
    </View>
  );
}
