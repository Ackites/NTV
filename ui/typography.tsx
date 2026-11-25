import { type JSX, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { PRESS_TRANSITION, touchSlop } from "./press";

export function LargeTitle(props: { title: string; trailing?: JSX.Element; class?: string }) {
  return (
    <View class={`flex-row items-end justify-between gap-3 px-4 pb-2 ${props.class ?? ""}`}>
      <Text role="header" class="flex-1 text-[34px] leading-[41px] font-bold text-foreground line-clamp-1">
        {props.title}
      </Text>
      {props.trailing}
    </View>
  );
}

export function SectionHeader(props: { title: string; action?: string; onAction?: () => void; class?: string }) {
  return (
    <View class={`h-9 flex-row items-center justify-between gap-3 px-4 ${props.class ?? ""}`}>
      <Text role="header" class="flex-1 text-[22px] leading-7 font-bold text-foreground line-clamp-1">
        {props.title}
      </Text>
      <If when={props.onAction}>
        {(onAction) => (
          <BaseButton
            onPress={() => onAction()()}
            hitSlop={touchSlop(28)}
            class="h-7 justify-center active:opacity-60"
            style={PRESS_TRANSITION}
          >
            <Text class="text-[17px] text-highlight">{props.action ?? "查看全部"}</Text>
          </BaseButton>
        )}
      </If>
    </View>
  );
}
