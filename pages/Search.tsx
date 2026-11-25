import { signal, untracked, View } from "nsh";
import { MediaGrid } from "../components/MediaGrid";
import { pagedList } from "../lib/paged";
import { fetchSearch, imageReferer, primaryExtension } from "../store/library";
import { Button, Empty, LargeTitle, TabBarSpacer, TextField } from "../ui";

export function Search() {
  const ext = primaryExtension();
  const draft = signal("");
  const keyword = signal<string | null>(null);
  const feed = pagedList(
    () => keyword(),
    async (kw, page) => {
      const result = await fetchSearch(ext, kw, page);
      return { items: result.items, page, pageCount: result.hasMore ? page + 1 : page };
    },
    (m) => m.id,
  );
  const run = () => {
    const kw = draft().trim();
    if (!kw) return;
    if (kw === untracked(keyword)) feed.refresh();
    else keyword.set(kw);
  };

  return (
    <View class="flex-1">
      <LargeTitle title="搜索" class="pt-2" />
      <View class="flex-row items-center gap-2 px-4 pb-3">
        <TextField
          value={draft()}
          onChange={(v) => draft.set(v)}
          onSubmit={run}
          placeholder="电影、剧集、综艺"
          accessibilityLabel="搜索片名"
          icon="search"
          clearable
          returnKeyType="search"
          autoCorrect={false}
          class="flex-1"
        />
        <Button label="搜索" disabled={!draft().trim()} onPress={run} />
      </View>
      <If
        when={keyword()}
        else={<Empty icon="search" title="搜索影视" description={`在${ext.manifest.name}中按片名查找`} class="flex-1" />}
      >
        <MediaGrid
          ext={ext.manifest.id}
          referer={imageReferer(ext)}
          feed={feed}
          emptyTitle="没有找到相关影视"
          footer={<TabBarSpacer />}
        />
      </If>
    </View>
  );
}
