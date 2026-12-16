// Picking the media of a library film by hand (nothing scraped, or the wrong thing): search the home source (its title by default, which can be changed) and a tap on one records it,
// changing every copy of this film across the sources at once (manual in the library index, which wins over the scrape result and is dropped when the home source changes).
// A title stating a season number records that season, so a multi-season show opens straight on it.
import { resource, signal } from "nsh";
import type { Media } from "ntv-native";
import { PosterTile } from "../components/MediaTiles";
import { PosterGrid } from "../components/PosterGrid";
import { errorMessage } from "../lib/error";
import { parseTitle } from "../lib/match/title";
import { nav } from "../nav";
import { fetchSearch, primaryCatalog } from "../store/catalog";
import { updateLibraryEntries } from "../store/library-index";
import { imageReferer } from "../store/plugins";
import { Centered, Empty, FORM, gutterX, isTv, Page, PAGE_END, TextField } from "../ui";
import { View } from "nsh";
import { t } from "../lib/i18n";

export function LibraryMatch(props: { title: string; entries: { instance: string; itemId: string }[] }) {
  const plugin = primaryCatalog();
  const draft = signal(props.title);
  const keyword = signal(props.title);
  const results = resource(
    () => keyword().trim() || null,
    (k, { signal: abort }) => fetchSearch(plugin, k, 1, abort),
  );
  const choose = (m: Media) => {
    const season = parseTitle(props.title).season;
    const manual = {
      catalog: plugin.manifest.id,
      media: {
        id: m.id,
        kind: m.kind,
        title: m.title,
        originalTitle: m.originalTitle ?? null,
        year: m.year ?? null,
        rating: m.rating ?? null,
        poster: m.poster ?? null,
        backdrop: m.backdrop ?? null,
      },
      season: season && season > 0 && m.kind === "tv" ? season : null,
    };
    const picked = new Set(props.entries.map((e) => `${e.instance}|${e.itemId}`));
    updateLibraryEntries((entries) => entries.map((e) => (picked.has(`${e.instance}|${e.itemId}`) ? { ...e, manual } : e)));
    nav.pop();
  };

  return (
    <Page title={t("library.pick_title")} onBack={() => nav.pop()}>
      <View class={`pt-2 pb-2 ${gutterX()}`}>
        <TextField
          value={draft()}
          onChange={(v) => draft.set(v)}
          onSubmit={() => keyword.set(draft())}
          icon="search"
          clearable
          returnKeyType="search"
          placeholder={plugin.manifest.name}
          accessibilityLabel={t("library.search_titles")}
          class={FORM === "desktop" || isTv() ? "w-full max-w-[360px]" : undefined}
        />
      </View>
      <If
        when={!results.error()}
        else={<Centered><Empty icon="alert" title={t("common.search_failed")} description={errorMessage(results.error())} /></Centered>}
      >
        {/* Searching keeps the grid's shape: PosterGrid fills it with poster skeletons, and the results land where those were */}
        <PosterGrid
          each={results.loading() ? [] : (results()?.items ?? [])}
          keyExtractor={(m) => m.id}
          contentClass={`pt-2 ${PAGE_END}`}
          dismissKeyboard
          loading={results.loading()}
          empty={<Empty icon="search" title={t("common.not_found")} />}
        >
          {(m) => (
            <PosterTile
              media={{ title: m().title, poster: m().poster ?? null, backdrop: null, year: m().year ?? null, rating: m().rating ?? null }}
              referer={imageReferer(plugin)}
              caption={m().year ?? " "}
              onPress={() => choose(m())}
            />
          )}
        </PosterGrid>
      </If>
    </Page>
  );
}
