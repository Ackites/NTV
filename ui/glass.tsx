import type { JSX, ViewStyle } from "nsh";
import { View } from "nsh";

export const GLASS_CLASS = "border border-glass-border bg-glass";

export const GLASS_STYLE: ViewStyle = { backdropFilter: "blur(24px)" };

export function GlassGroup(props: { children: JSX.Element; class?: string }) {
  return (
    <View class={`flex-row items-center rounded-full p-0.5 ${GLASS_CLASS} ${props.class ?? ""}`} style={GLASS_STYLE}>
      {props.children}
    </View>
  );
}
