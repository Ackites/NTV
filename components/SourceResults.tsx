// One playback source's search results (the "选择播放源" page): the source's name and state, with the first page of posters in a row when there are results and the source's note as the caption (updated to episode N / HD).
// By default only the matches are listed (by confidence) and all the results can be listed too.
// The one in use is always listed (even when it does not match, such as a differently named film picked by hand) and comes first, so it is clear which one is in use before switching.
// A result without a poster (a cloud drive or WebDAV source that only has file names) gets one scraped by title from the home source (lib/library/scrape).
import { effect, List, Text, View } from "nsh";
import type { SourceItem } from "ntv-native";
import { scrape, scraped } from "../lib/library/scrape";
import type { SourceResult } from "../lib/source-search";
import { refererFor } from "../store/plugins";
import type { ActiveInstance } from "../store/instances";
import { Badge, GUTTER_X, Spinner } from "../ui";
import { PosterTile } from "./MediaTiles";
import { t, tn } from "../lib/i18n";

const queryOf = (item: SourceItem) => ({
  title: item.title,
  aliases: item.aliases ?? [],
  year: item.year ?? null,
  kind: item.kind === "movie" || item.kind === "tv" ? item.kind : null,
});

/** The poster: the source's own or, without one, the scraped one (with the Referer of the media library plugin that provided it). */
function posterOf(item: SourceItem): { poster: string | null; referer: string | null } {
  if (item.poster) return { poster: item.poster, referer: null };
  const s = scraped(queryOf(item));
  return s?.media?.poster ? { poster: s.media.poster, referer: refererFor(s.catalog) } : { poster: null, referer: null };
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
  const all = () => (props.result?.state === "ready" ? props.result.items : []);
  /** What was picked (the state badge counts by it). */
  const matched = () => (props.rank ? props.rank(all()) : all());
  /** What is listed: the one in use (picked or not) first and the rest in the picked order. */
  const items = () => {
    const selected = all().find((item) => item.id === props.selectedId);
    return selected ? [selected, ...matched().filter((item) => item !== selected)] : matched();
  };
  // The listed films without a poster that were never scraped are scraped (the result goes into the library index, which is what displays below)
  effect(() => {
    for (const item of items()) {
      if (!item.poster && !scraped(queryOf(item))) scrape(queryOf(item)).catch(() => {});
    }
  });
  const failure = () => (props.result?.state === "error" ? props.result.message : null);
  const status = () => {
    const r = props.result;
    if (!r || r.state === "pending") return null;
    if (r.state === "error") return <Badge label={t("common.failed")} variant="danger" />;
    if (matched().length > 0) return <Badge label={tn("match.results", matched().length)} />;
    // The pick is empty although the source has results, which only means nothing matched
    return all().length > 0 ? <Badge label={t("match.no_match_of", { count: all().length })} /> : <Badge label={t("match.no_results")} />;
  };

  return (
    <View class="gap-2">
      <View class={`flex-row items-center gap-2 ${GUTTER_X}`}>
        <Text class="flex-1 text-[17px] font-semibold text-foreground line-clamp-1">{props.source.instance.name}</Text>
        <If when={props.result?.state !== "pending"} else={<Spinner size="sm" />}>
          {status()}
        </If>
      </View>
      <If when={failure()}>
        {(message) => <Text class={`text-[13px] text-muted-foreground line-clamp-2 ${GUTTER_X}`}>{message()}</Text>}
      </If>
      <If when={items().length > 0}>
        <List
          horizontal
          each={items()}
          keyExtractor={(item) => item.id}
          estimatedItemSize={124}
          class="h-60"
          contentClass={`gap-3 ${GUTTER_X}`}
          scrollbar={false}
        >
          {(item) => (
            <View class="w-28">
              <PosterTile
                media={{ title: item().title, poster: posterOf(item()).poster, backdrop: null, year: item().year ?? null, rating: null }}
                referer={posterOf(item()).referer}
                caption={item().remarks ?? item().year ?? " "}
                selected={props.selectedId === item().id}
                onPress={() => props.onOpen(item())}
              />
            </View>
          )}
        </List>
      </If>
    </View>
  );
}
