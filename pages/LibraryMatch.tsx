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
import { updateLibraryIndex } from "../store/library-index";
import { imageReferer } from "../store/plugins";
import { Empty, GUTTER_X, Page, PAGE_END, Spinner, TextField } from "../ui";
import { View } from "nsh";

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
    updateLibraryIndex((index) => ({
      ...index,
      entries: index.entries.map((e) => (picked.has(`${e.instance}|${e.itemId}`) ? { ...e, manual } : e)),
    }));
    nav.pop();
  };

  return (
    <Page title="选择影片" onBack={() => nav.pop()}>
      <View class={`pt-2 pb-2 ${GUTTER_X}`}>
        <TextField
          value={draft()}
          onChange={(v) => draft.set(v)}
          onSubmit={() => keyword.set(draft())}
          icon="search"
          clearable
          returnKeyType="search"
          placeholder={plugin.manifest.name}
          accessibilityLabel="搜索影片"
        />
      </View>
      <If
        when={!results.error()}
        else={<Empty icon="alert" title="搜索失败" description={errorMessage(results.error())} class="flex-1" />}
      >
        <If when={!results.loading()} else={<View class="flex-1 items-center justify-center"><Spinner /></View>}>
          <PosterGrid
            each={results()?.items ?? []}
            keyExtractor={(m) => m.id}
            contentClass={`pt-2 ${PAGE_END}`}
            dismissKeyboard
            empty={<Empty icon="search" title="没有找到" />}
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
      </If>
    </Page>
  );
}
