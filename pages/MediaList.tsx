// A ranking page: one ranking's media in a poster grid, loading the next page at the bottom.
import { MediaGrid } from "../components/MediaGrid";
import { pagedList } from "../lib/paged";
import { nav } from "../nav";
import { extensionById, fetchList, imageReferer } from "../store/library";
import { Empty, Page } from "../ui";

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
  return (
    <Page title={props.title} onBack={() => nav.pop()}>
      <If when={ext} else={<Empty icon="alert" title="扩展不存在" class="flex-1" />}>
        {(e) => <MediaGrid ext={props.ext} referer={imageReferer(e())} feed={feed} emptyTitle="这个榜单暂无内容" />}
      </If>
    </Page>
  );
}
