// The search tab (a phone): searching the primary NTV JS catalog, all installed secondary NTV JS catalogs,
// and all enabled search-capable Stremio addon catalogs in parallel via the shared SearchResults component.
import { View } from "nsh";
import { createUnifiedSearch, SearchResults } from "../components/SearchResults";
import { t } from "../lib/i18n";
import { primaryCatalog } from "../store/catalog";
import { Centered, Empty, GUTTER_X, TextField } from "../ui";

export function Search() {
  const plugin = primaryCatalog();
  const search = createUnifiedSearch(plugin);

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
        <SearchResults search={search} tabBar />
      </If>
    </View>
  );
}
