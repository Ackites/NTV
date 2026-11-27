// A row of posters (scrolling horizontally), shared by the posters sections of the home and detail pages, the recommendations and the related items.
// An undefined items shows placeholder skeletons while both error and onRetry show "这一排加载失败" with a retry.
import { Scroll, View } from "nsh";
import type { Media } from "ntv-native";
import { isTablet } from "../lib/device";
import { openMedia } from "../nav";
import { imageReferer, type Plugin } from "../store/plugins";
import { SectionHeader, Skeleton } from "../ui";
import { PosterTile } from "./MediaTiles";
import { FailedRow } from "./sections/media-rows";

/** The poster width: w-28 on a phone and w-36 on a tablet. */
const TILE = isTablet ? "w-36" : "w-28";

export function MediaRow(props: {
  title: string;
  /** The media library plugin the item belongs to: tapping opens its detail and the images load with its Referer. */
  plugin: Plugin;
  items: readonly Media[] | undefined;
  onMore?: () => void;
  error?: unknown;
  onRetry?: () => void;
}) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} onAction={props.onMore} />
      <If
        when={!(props.error && props.onRetry)}
        else={<FailedRow onRetry={() => props.onRetry?.()} />}
      >
        <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
          <If
            when={props.items}
            else={<Each of={[0, 1, 2, 3]}>{() => <Skeleton class={`${TILE} h-48 rounded-(--radius-artwork)`} />}</Each>}
          >
            {(items) => (
              <Each of={items()} key={(m) => m.id}>
                {(media) => (
                  <PosterTile
                    media={media()}
                    referer={imageReferer(props.plugin)}
                    class={TILE}
                    onPress={() => openMedia(props.plugin.manifest.id, media())}
                  />
                )}
              </Each>
            )}
          </If>
        </Scroll>
      </If>
    </View>
  );
}
