// One playback source's search results (the "选择播放源" page): the source's name and state, with the first page of posters in a row when there are results and the source's note as the caption (updated to episode N / HD).
// By default only the matches are listed (by confidence) and all the results can be listed too.
// The one in use is always listed (even when it does not match, such as a differently named film picked by hand) and comes first, so it is clear which one is in use before switching.
import { List, Text, View } from "nsh";
import type { SourceItem } from "ntv-native";
import type { SourceResult } from "../lib/source-search";
import type { ActiveInstance } from "../store/instances";
import { Badge, GUTTER_X, Spinner } from "../ui";
import { PosterTile } from "./MediaTiles";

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
  const failure = () => (props.result?.state === "error" ? props.result.message : null);
  const status = () => {
    const r = props.result;
    if (!r || r.state === "pending") return null;
    if (r.state === "error") return <Badge label="失败" variant="danger" />;
    if (matched().length > 0) return <Badge label={`${matched().length} 条`} />;
    // The pick is empty although the source has results, which only means nothing matched
    return all().length > 0 ? <Badge label={`无匹配（共 ${all().length} 条）`} /> : <Badge label="无结果" />;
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
                media={{ title: item().title, poster: item().poster ?? null, backdrop: null, year: item().year ?? null, rating: null }}
                referer={null}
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
