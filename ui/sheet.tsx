// A panel sliding in from the edge of the screen over the page (nsh/base's Sheet with the app's own look).
import { type JSX, Scroll, Text, View } from "nsh";
import { Sheet } from "nsh/base";

export function Panel(props: {
  open: boolean;
  onClose: () => void;
  side: "right" | "bottom";
  title: string;
  children: JSX.Element;
}) {
  const right = () => props.side === "right";
  return (
    <Sheet
      open={props.open}
      side={props.side}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      accessibilityLabel={props.title}
      backdropClass="bg-scrim/60"
      popupClass={
        right()
          ? "h-full w-96 max-w-[85%] bg-card pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)]"
          : "max-h-[70%] rounded-t-[16px] bg-card pb-[env(safe-area-inset-bottom)]"
      }
    >
      <View class="flex-row items-center px-4 pt-4 pb-2">
        {/* 面板标题只是上下文（“播放设置”、片名），比里面的分区标题小，层级在分区上 */}
        <Text role="header" class="flex-1 text-[15px] font-semibold text-muted-foreground line-clamp-1">
          {props.title}
        </Text>
      </View>
      <Scroll class="shrink" scrollbar={false}>
        <View class="gap-5 pb-4">{props.children}</View>
      </Scroll>
    </Sheet>
  );
}
