import { List, View } from "nsh";
import { PosterTile } from "../components/MediaTiles";
import { isTablet } from "../lib/device";
import { errorMessage } from "../lib/error";
import { pagedList } from "../lib/paged";
import { nav } from "../nav";
import { extensionById, fetchList, imageReferer } from "../store/library";
import { Button, Empty, Page, Spinner } from "../ui";

export function MediaList(props: { ext: string; listId: string; title: string }) {
  const ext = extensionById(props.ext);
  const feed = pagedList(
    () => (ext ? props.listId : null),
    async (listId, page) => {
      const result = await fetchList(ext!, listId, page);
      return { items: result.items, page, pageCount: result.hasMore ? page + 1 : page };
    },
    (m) => m.id,
  );
  const referer = ext ? imageReferer(ext) : null;

  const footer = (
    <View class="items-center p-4 pb-[env(safe-area-inset-bottom)]">
      <If when={feed.items().length > 0 && feed.loading()}>
        <Spinner />
      </If>
      <If when={feed.items().length > 0 && !!feed.error()}>
        <Button label="加载失败，点此重试" variant="secondary" size="sm" onPress={feed.retry} />
      </If>
    </View>
  );
  const empty = (
    <View class="items-center p-8">
      <If when={feed.error()} else={<If when={feed.loading()} else={<Empty icon="film" title="这个榜单暂无内容" />}><Spinner /></If>}>
        {(error) => (
          <Empty icon="alert" title="加载失败" description={errorMessage(error())}>
            <Button label="重试" icon="refresh" variant="secondary" onPress={feed.retry} />
          </Empty>
        )}
      </If>
    </View>
  );

  return (
    <Page title={props.title} onBack={() => nav.pop()}>
      <If when={ext} else={<Empty icon="alert" title="扩展不存在" class="flex-1" />}>
        <List
          each={feed.items()}
          numColumns={isTablet ? 6 : 3}
          keyExtractor={(m) => m.id}
          estimatedItemSize={220}
          class="flex-1"
          contentClass="px-2.5"
          footer={footer}
          empty={empty}
          onLoadMore={feed.loadMore}
        >
          {(media) => (
            <View class="flex-1 p-1.5">
              <PosterTile
                media={media()}
                referer={referer}
                onPress={() =>
                  nav.push({
                    name: "media",
                    ext: props.ext,
                    id: media().id,
                    title: media().title,
                    poster: media().poster ?? null,
                    backdrop: media().backdrop ?? null,
                  })
                }
              />
            </View>
          )}
        </List>
      </If>
    </Page>
  );
}
