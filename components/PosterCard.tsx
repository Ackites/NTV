import { Image, Text, View } from "nsh";
import type { VodSummary } from "ntv-native";
import { Pressable } from "../ui";

export function PosterCard(props: { vod: VodSummary; selected?: boolean; onPress: () => void }) {
  const label = () => (props.selected ? `${props.vod.name}，已选中` : props.vod.name);
  return (
    <Pressable onPress={() => props.onPress()} accessibilityLabel={label()} class="gap-1.5">
      <View class="overflow-hidden rounded-(--radius) bg-muted" style={{ aspectRatio: 2 / 3 }}>
        <If when={props.vod.pic}>
          {(pic) => <Image src={pic()} class="size-full" style={{ objectFit: "cover" }} />}
        </If>
        <If when={props.selected}>
          <View class="absolute inset-0 rounded-(--radius) border-[3px] border-primary" style={{ pointerEvents: "none" }} />
        </If>
      </View>
      <Text class="h-10 text-sm leading-5 font-medium text-foreground line-clamp-2">{props.vod.name}</Text>
      <Text class="text-xs text-muted-foreground line-clamp-1">{props.vod.remarks ?? props.vod.year ?? " "}</Text>
    </Pressable>
  );
}
