// One playback source's search results (the "选择播放源" page): the source's name and state, with the first page of posters in a row when there are results and the source's note as the caption (updated to episode N / HD).
// By default only the matches are listed (by confidence) and all the results can be listed too.
// The one in use is always listed (even when it does not match, such as a differently named film picked by hand) and comes first, so it is clear which one is in use before switching.
// A result without a poster (a cloud drive or WebDAV source that only has file names) gets one scraped by title from the home source (lib/library/scrape).
import { computed, effect, List, Text, View } from "nsh";
import type { SourceItem } from "ntv-native";
import { scrape, scrapeKey } from "../lib/library/scrape";
import type { SourceResult } from "../lib/source-search";
import { primaryCatalog } from "../store/catalog";
import { peekScrape, scrapeOf } from "../store/library-index";
import { refererFor } from "../store/plugins";
import type { ActiveInstance } from "../store/instances";
import { Badge, createSelector, gutterX, isTv, Spinner } from "../ui";
import { PosterTile } from "./MediaTiles";
import { t, tn } from "../lib/i18n";

const queryOf = (item: SourceItem) => ({
  title: item.title,
  aliases: item.aliases ?? [],
  year: item.year ?? null,
  kind: item.kind === "movie" || item.kind === "tv" ? item.kind : null,
});

const NO_POSTER = { poster: null, referer: null } as const;

/** The poster: the source's own or, without one, the scraped one subscribed strictly to its own scrape key. */
function posterOf(item: SourceItem): { poster: string | null; referer: string | null } {
  if (item.poster) return { poster: item.poster, referer: null };
  const s = scrapeOf(scrapeKey(primaryCatalog().manifest.id, queryOf(item)));
  return s?.media?.poster ? { poster: s.media.poster, referer: refererFor(s.catalog) } : NO_POSTER;
}

export function SourceSection(props: {
  source: ActiveInstance;
  result: SourceResult | undefined;
  /** The id of the film in use belonging to this playback source, outlined on its poster. */
  selectedId?: string;
  /** Picks and orders what to list (the matches, by confidence); without one everything is listed in search order. */
  rank?: (items: readonly SourceItem[]) => SourceItem[];
  onOpen: (item: SourceItem) => void;
}) {
  const all = computed(() => (props.result?.state === "ready" ? props.result.items : []));
  /** What was picked (the state badge counts by it), memoized so `props.rank` runs once per source/rank change. */
  const matched = computed(() => (props.rank ? props.rank(all()) : all()));
  /** What is listed: the one in use (picked or not) first and the rest in the picked order. */
  const items = computed(() => {
    const list = matched();
    const selId = props.selectedId;
    if (!selId) return list;
    const selected = all().find((item) => item.id === selId);
    return selected ? [selected, ...list.filter((item) => item !== selected)] : list;
  });
  const isSelected = createSelector(() => props.selectedId);
  // Queue missing posters for scraping once per result/catalog without re-scanning on unrelated libraryIndex writes.
  const queued = new Set<string>();
  let lastResult: SourceResult | undefined;
  let lastCatalog: string | undefined;
  effect(() => {
    const curResult = props.result;
    const curCatalog = primaryCatalog().manifest.id;
    if (curResult !== lastResult || curCatalog !== lastCatalog) {
      queued.clear();
      lastResult = curResult;
      lastCatalog = curCatalog;
    }
    for (const item of items()) {
      if (item.poster) continue;
      const dedupKey = `${item.id}\0${item.title}\0${item.year ?? ""}`;
      if (queued.has(dedupKey)) continue;
      queued.add(dedupKey);
      const q = queryOf(item);
      if (!peekScrape(scrapeKey(curCatalog, q))) scrape(q).catch(() => {});
    }
  });
  const failure = computed(() => (props.result?.state === "error" ? props.result.message : null));
  const status = () => {
    const r = props.result;
    if (!r || r.state === "pending") return null;
    if (r.state === "error") return <Badge label={t("common.failed")} variant="danger" />;
    if (matched().length > 0) return <Badge label={tn("match.results", matched().length)} />;
    // The pick is empty although the source has results, which only means nothing matched
    return all().length > 0 ? <Badge label={t("match.no_match_of", { count: all().length })} /> : <Badge label={t("match.no_results")} />;
  };

  const tv = isTv();

  return (
    <View class="gap-2">
      <View class={`flex-row items-center gap-2 ${gutterX()}`}>
        <Text class="flex-1 text-[17px] font-semibold text-foreground line-clamp-1">{props.source.instance.name}</Text>
        <If when={props.result?.state !== "pending"} else={<Spinner size="sm" />}>
          {status()}
        </If>
      </View>
      <If when={failure()}>
        {(message) => <Text class={`text-[13px] text-muted-foreground line-clamp-2 ${gutterX()}`}>{message()}</Text>}
      </If>
      <If when={items().length > 0}>
        <List
          horizontal
          each={items()}
          keyExtractor={(item) => item.id}
          estimatedItemSize={124}
          class={tv ? "h-64" : "h-60"}
          contentClass={tv ? `gap-4 ${gutterX()} py-3` : `gap-3 ${gutterX()}`}
          scrollbar={false}
        >
          {(item) => {
            const art = computed(() => posterOf(item()));
            const media = computed(() => {
              const cur = item();
              return { title: cur.title, poster: art().poster, backdrop: null, year: cur.year ?? null, rating: null };
            });
            return (
              <View class="w-28">
                <PosterTile
                  media={media()}
                  referer={art().referer}
                  caption={item().remarks ?? item().year ?? " "}
                  selected={isSelected(item().id)}
                  onPress={() => props.onOpen(item())}
                />
              </View>
            );
          }}
        </List>
      </If>
    </View>
  );
}
