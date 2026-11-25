import { List, Text, View } from "nsh";
import type { VodSummary } from "ntv-native";
import type { SourceResult } from "../lib/source-search";
import type { Source } from "../store/sources";
import { Badge, Spinner } from "../ui";
import { PosterTile } from "./MediaTiles";

export function SourceSection(props: {
  source: Source;
  result: SourceResult | undefined;
  selectedId?: string;
  filter?: (vod: VodSummary) => boolean;
  onOpen: (vod: VodSummary) => void;
}) {
  const all = () => (props.result?.state === "ready" ? props.result.items : []);
  const items = () => (props.filter ? all().filter(props.filter) : all());
  const failure = () => (props.result?.state === "error" ? props.result.message : null);
  const status = () => {
    const r = props.result;
    if (!r || r.state === "pending") return null;
    if (r.state === "error") return <Badge label="失败" variant="danger" />;
    if (items().length > 0) return <Badge label={`${items().length} 条`} />;
    return all().length > 0 ? <Badge label={`无同名（共 ${all().length} 条）`} /> : <Badge label="无结果" />;
  };

  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-2 px-4">
        <Text class="flex-1 text-[17px] font-semibold text-foreground line-clamp-1">{props.source.name}</Text>
        <If when={props.result?.state !== "pending"} else={<Spinner size="sm" />}>
          {status()}
        </If>
      </View>
      <If when={failure()}>
        {(message) => <Text class="px-4 text-[13px] text-muted-foreground line-clamp-2">{message()}</Text>}
      </If>
      <If when={items().length > 0}>
        <List
          horizontal
          each={items()}
          keyExtractor={(vod) => vod.id}
          estimatedItemSize={124}
          class="h-60"
          contentClass="gap-3 px-4"
          scrollbar={false}
        >
          {(vod) => (
            <View class="w-28">
              <PosterTile
                media={{ title: vod().name, poster: vod().pic ?? null, backdrop: null, year: vod().year ?? null, rating: null }}
                referer={null}
                caption={vod().remarks ?? vod().year ?? " "}
                selected={props.selectedId === vod().id}
                onPress={() => props.onOpen(vod())}
              />
            </View>
          )}
        </List>
      </If>
    </View>
  );
}
