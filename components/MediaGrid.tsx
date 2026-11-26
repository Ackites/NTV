import { type JSX, List, View } from "nsh";
import type { Media } from "ntv-native";
import { POSTER_COLUMNS } from "../lib/device";
import { errorMessage } from "../lib/error";
import type { PagedList } from "../lib/paged";
import { openMedia } from "../nav";
import { Button, Empty, Spinner } from "../ui";
import { PosterTile } from "./MediaTiles";

export function MediaGrid(props: {
  /** The id of the media library plugin the item belongs to. */
  catalog: string;
  referer: string | null;
  feed: PagedList<Media>;
  /** The title shown when loading finished with nothing at all. */
  emptyTitle: string;
  footer?: JSX.Element;
}) {
  const feed = props.feed;
  const footer = (
    <View class="items-center p-4 pb-[env(safe-area-inset-bottom)]">
      <If when={feed.items().length > 0 && feed.loading()}>
        <Spinner />
      </If>
      <If when={feed.items().length > 0 && !!feed.error()}>
        <Button label="加载失败，点此重试" variant="secondary" size="sm" onPress={feed.retry} />
      </If>
      {props.footer}
    </View>
  );
  const empty = (
    <View class="items-center p-8">
      <If when={feed.error()} else={<If when={feed.loading()} else={<Empty icon="film" title={props.emptyTitle} />}><Spinner /></If>}>
        {(error) => (
          <Empty icon="alert" title="加载失败" description={errorMessage(error())}>
            <Button label="重试" icon="refresh" variant="secondary" onPress={feed.retry} />
          </Empty>
        )}
      </If>
    </View>
  );
  return (
    <List
      scrollbar={false}
      each={feed.items()}
      numColumns={POSTER_COLUMNS}
      keyExtractor={(m) => m.id}
      estimatedItemSize={220}
      class="flex-1"
      contentClass="px-2.5"
      keyboardDismissMode="on-drag"
      footer={footer}
      empty={empty}
      onLoadMore={feed.loadMore}
    >
      {(media) => (
        <View class="flex-1 p-1.5">
          <PosterTile media={media()} referer={props.referer} onPress={() => openMedia(props.catalog, media())} />
        </View>
      )}
    </List>
  );
}
