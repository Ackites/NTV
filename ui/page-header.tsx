import { type JSX, Text, View } from "nsh";
import { IconButton } from "./button";

export function PageHeader(props: { title: string; onBack?: () => void; trailing?: JSX.Element }) {
  return (
    <View class="h-14 flex-row items-center gap-1 border-b border-border bg-background px-2">
      <If when={props.onBack}>
        <IconButton icon="back" label="返回" onPress={() => props.onBack?.()} />
      </If>
      <Text class="flex-1 px-2 text-lg font-semibold text-foreground line-clamp-1">{props.title}</Text>
      {props.trailing}
    </View>
  );
}
