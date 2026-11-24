import { type JSX, Text, View } from "nsh";
import { isTablet } from "../lib/device";
import { Empty } from "../ui";
import { FavoriteButton, loadVodDetail, VodDetailView, type VodRef } from "./VodDetail";

export function SplitLayout(props: { selection: VodRef | null; children: JSX.Element }) {
  if (!isTablet) return props.children;
  return (
    <View class="flex-1 flex-row">
      <View class="flex-1">{props.children}</View>
      <View class="w-2/5 border-l border-border bg-background">
        <If
          when={props.selection}
          else={<Empty icon="film" title="选择一部影片" description="详情会显示在这里" class="flex-1" />}
        >
          {(selection) => <DetailPane selection={selection()} />}
        </If>
      </View>
    </View>
  );
}

function DetailPane(props: { selection: VodRef }) {
  const detail = loadVodDetail(() => props.selection);
  const title = () => detail()?.summary.name ?? props.selection.title;
  return (
    <View class="flex-1">
      <View class="h-14 flex-row items-center gap-1 border-b border-border pl-4 pr-2">
        <Text class="flex-1 text-lg font-semibold text-foreground line-clamp-1">{title()}</Text>
        <FavoriteButton api={props.selection.api} id={props.selection.id} vod={detail()} />
      </View>
      <VodDetailView api={props.selection.api} id={props.selection.id} detail={detail} />
    </View>
  );
}
