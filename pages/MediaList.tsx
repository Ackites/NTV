// A ranking page: one ranking's media in a poster grid, loading the next page at the bottom.
import { MediaGrid } from "../components/MediaGrid";
import { pagedList } from "../lib/paged";
import { nav } from "../nav";
import { fetchList } from "../store/catalog";
import { imageReferer, pluginById } from "../store/plugins";
import { Centered, Empty, Page } from "../ui";

export function MediaList(props: { catalog: string; listId: string; title: string }) {
  const plugin = pluginById(props.catalog);
  const feed = pagedList(
    () => (plugin ? props.listId : null),
    (listId, page, signal) => fetchList(plugin!, listId, page, signal),
    (m) => m.id,
  );
  return (
    <Page title={props.title} onBack={() => nav.pop()}>
      <If when={plugin} else={<Centered><Empty icon="alert" title="插件不存在" /></Centered>}>
        {(p) => <MediaGrid catalog={props.catalog} referer={imageReferer(p())} feed={feed} emptyTitle="这个榜单暂无内容" />}
      </If>
    </Page>
  );
}
