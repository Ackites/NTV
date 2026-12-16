// The search view (phone tab and 10-foot TV Search pane): searching the primary NTV JS catalog,
// all installed secondary NTV JS catalogs, and all enabled search-capable Stremio addon catalogs
// in parallel via the shared SearchResults component.
import { View } from "nsh";
import { createUnifiedSearch, SearchResults } from "../components/SearchResults";
import { t } from "../lib/i18n";
import { primaryCatalog } from "../store/catalog";
import { activeForm, Centered, Empty, gutterX, isTv, TextField } from "../ui";

export function Search() {
  const plugin = primaryCatalog();
  const search = createUnifiedSearch(plugin);
  const phone = activeForm() === "phone";
  const tv = isTv();

  return (
    <View class="flex-1">
      <View class={`${gutterX()} ${tv ? "pt-2 pb-4" : "pt-2 pb-3"}`}>
        <View class={tv ? "w-full max-w-[560px]" : "w-full"}>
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
      </View>
      <If when={search.keyword()} else={<Centered tabBar={phone}><Empty icon="search" title={t("search.title")} /></Centered>}>
        <SearchResults search={search} tabBar={phone} />
      </If>
    </View>
  );
}
