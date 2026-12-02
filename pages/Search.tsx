// The search tab (a phone): searching the media library (the home source's media library plugin, Douban by default) by title into a poster grid, with the source matched automatically once a detail is opened.
// Only the search box sits at the top and the search state is in components/search-feed. A tablet has no such tab, its search box being at the top of the home page (pages/main/TabletHome).
import { View } from "nsh";
import { MediaGrid } from "../components/MediaGrid";
import { createSearchFeed } from "../components/search-feed";
import { primaryCatalog } from "../store/catalog";
import { imageReferer } from "../store/plugins";
import { Centered, Empty, GUTTER_X, TextField } from "../ui";
import { t } from "../lib/i18n";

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
          placeholder={t("search.placeholder")}
          accessibilityLabel={t("search.label")}
          icon="search"
          clearable
          returnKeyType="search"
          autoCorrect={false}
        />
      </View>
      <If when={search.keyword()} else={<Centered tabBar><Empty icon="search" title={t("search.title")} /></Centered>}>
        <MediaGrid
          catalog={plugin.manifest.id}
          referer={imageReferer(plugin)}
          feed={search.feed}
          emptyTitle={t("search.empty")}
          tabBar
        />
      </If>
    </View>
  );
}
