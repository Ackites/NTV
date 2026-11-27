import { cleanup, signal, untracked, View } from "nsh";
import { MediaGrid } from "../components/MediaGrid";
import { pagedList } from "../lib/paged";
import { fetchSearch, primaryCatalog } from "../store/catalog";
import { imageReferer } from "../store/plugins";
import { Empty, GUTTER_X, TabBarSpacer, TextField } from "../ui";

const AUTO_SEARCH_DELAY = 500;

export function Search() {
  const plugin = primaryCatalog();
  const draft = signal("");
  const keyword = signal<string | null>(null);
  const feed = pagedList(
    () => keyword(),
    (kw, page, signal) => fetchSearch(plugin, kw, page, signal),
    (m) => m.id,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const change = (value: string) => {
    draft.set(value);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const kw = value.trim();
      if (kw !== untracked(keyword)) keyword.set(kw || null);
    }, AUTO_SEARCH_DELAY);
  };
  /** The search key: search at once, and pressing it again with the same keyword reloads (after a failure, say). */
  const run = () => {
    clearTimeout(timer);
    const kw = draft().trim();
    if (!kw) return;
    if (kw === untracked(keyword)) feed.refresh();
    else keyword.set(kw);
  };

  return (
    <View class="flex-1">
      <View class={`${GUTTER_X} pt-2 pb-3`}>
        <View class="w-full max-w-[640px] self-center">
          <TextField
            value={draft()}
            onChange={change}
            onSubmit={run}
            placeholder="电影、剧集、综艺"
            accessibilityLabel="搜索片名"
            icon="search"
            clearable
            returnKeyType="search"
            autoCorrect={false}
          />
        </View>
      </View>
      <If
        when={keyword()}
        else={<Empty icon="search" title="搜索影视" class="flex-1" />}
      >
        <MediaGrid
          catalog={plugin.manifest.id}
          referer={imageReferer(plugin)}
          feed={feed}
          emptyTitle="没有找到相关影视"
          footer={<TabBarSpacer />}
        />
      </If>
    </View>
  );
}
