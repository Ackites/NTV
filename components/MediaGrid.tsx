// A poster grid of media (the column count is in PosterGrid): paged loading, the next page when scrolled to the bottom, with a hint while loading, on failure and when empty. Shared by the ranking pages and search.
import { View } from "nsh";
import type { Media } from "ntv-native";
import { errorMessage } from "../lib/error";
import type { PagedList } from "../lib/paged";
import { openMedia } from "../nav";
import { Button, Empty, PAGE_END, Spinner } from "../ui";
import { PosterTile } from "./MediaTiles";
import { PosterGrid } from "./PosterGrid";
import { t } from "../lib/i18n";
export function MediaGrid(props: {
  /** The id of the media library plugin the item belongs to. */
  catalog: string;
  referer: string | null;
  feed: PagedList<Media>;
  /** The title shown when loading finished with nothing at all. */
  emptyTitle: string;
  /** Inside a phone tab root page (search): makes room for the floating bottom bar. */
  tabBar?: boolean;
}) {
  const feed = props.feed;
  const firstLoad = () => feed.items().length === 0 && feed.loading() && !feed.error();
  // The spinner of loading more and the retry button take turns in one fixed slot (the button's height), so neither appearing pushes the end of the list
  const footer = (
    <View class={`px-4 pt-4 ${PAGE_END}`}>
      <View class="h-11 items-center justify-center">
        <If when={feed.items().length > 0 && feed.loading()}>
          <Spinner />
        </If>
        <If when={feed.items().length > 0 && !feed.loading() && !!feed.error()}>
          <Button label={t("common.load_failed_retry")} variant="secondary" size="sm" onPress={feed.retry} />
        </If>
      </View>
    </View>
  );
  const empty = (
    <If when={feed.error()} else={<Empty icon="film" title={props.emptyTitle} />}>
      {(error) => (
        <Empty icon="alert" title={t("common.load_failed")} description={errorMessage(error())}>
          <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={feed.retry} />
        </Empty>
      )}
    </If>
  );
  return (
    <PosterGrid
      each={feed.items()}
      keyExtractor={(m) => m.id}
      dismissKeyboard
      footer={footer}
      empty={empty}
      loading={firstLoad()}
      tabBar={props.tabBar}
      onLoadMore={feed.loadMore}
    >
      {(media) => <PosterTile media={media()} referer={props.referer} onPress={() => openMedia(props.catalog, media())} />}
    </PosterGrid>
  );
}
