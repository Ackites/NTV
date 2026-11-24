import { type AnimatedNode, View } from "nsh";
import { Icon } from "./icon";
import { Spinner } from "./spinner";

export const REFRESH_INDICATOR_HEIGHT = 64;

export function RefreshIndicator(props: { pull: AnimatedNode; refreshing: boolean }) {
  const pull = props.pull;
  const h = REFRESH_INDICATOR_HEIGHT;
  return (
    <View
      class="absolute inset-x-0 top-0 items-center justify-center"
      style={{ height: h, pointerEvents: "none" }}
    >
      <View
        class="size-10 items-center justify-center rounded-full border border-border bg-card"
        style={{
          opacity: pull.interpolate({ inputRange: [0, 20], outputRange: [0, 1] }),
          transform: [
            { translateY: pull.interpolate({ inputRange: [0, h], outputRange: [-24, 0] }) },
            { scale: pull.interpolate({ inputRange: [0, h], outputRange: [0.6, 1] }) },
          ],
        }}
      >
        <If
          when={props.refreshing}
          else={
            <View
              style={{
                transform: [{ rotate: pull.interpolate({ inputRange: [h * 0.5, h], outputRange: ["0deg", "180deg"] }) }],
              }}
            >
              <Icon name="chevron-down" tone="primary" />
            </View>
          }
        >
          <Spinner size="sm" />
        </If>
      </View>
    </View>
  );
}
