// The search tab (a phone): searching the media library (the home source's media library plugin, Douban by default) by title into a poster grid, with the source matched automatically once a detail is opened.
// Only the search box sits at the top and the search state is in components/search-feed. A tablet has no such tab, its search box being at the top of the home page (pages/main/TabletHome).
import { View } from "nsh";
import { MediaGrid } from "../components/MediaGrid";
import { createSearchFeed } from "../components/search-feed";
import { primaryCatalog } from "../store/catalog";
import { imageReferer } from "../store/plugins";
import { Empty, GUTTER_X, TabBarSpacer, TextField } from "../ui";

export function Search() {
  const plugin = primaryCatalog();
  const search = createSearchFeed(plugin);

  return (
    <View class="flex-1">
      <View class={`${GUTTER_X} pt-2 pb-3`}>
        <TextField
          value={search.draft()}
          onChange={search.change}
          onSubmit={search.submit}
          placeholder="电影、剧集、综艺"
          accessibilityLabel="搜索片名"
          icon="search"
          clearable
          returnKeyType="search"
          autoCorrect={false}
        />
      </View>
      <If when={search.keyword()} else={<Empty icon="search" title="搜索影视" class="flex-1" />}>
        <MediaGrid
          catalog={plugin.manifest.id}
          referer={imageReferer(plugin)}
          feed={search.feed}
          emptyTitle="没有找到相关影视"
          footer={<TabBarSpacer />}
        />
      </If>
    </View>
  );
}
