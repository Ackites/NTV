// The gesture hint: while a swipe seeks or adjusts the brightness or volume, or a long press speeds up, the current value shows over the picture.
// It sits over the video on a GlassTint base rather than glass, since sampling for glass would make the video picture shift (see GlassTint in ui/glass).
import { computed, Text, View } from "nsh";
import { formatDuration } from "../../lib/time";
import { GAP, GlassTint, Icon, PAD_X, PAD_Y, TABULAR } from "../../ui";
import { t } from "../../lib/i18n";

export type Hud =
  | { kind: "seek"; target: number; delta: number; duration: number }
  | { kind: "brightness" | "volume"; value: number }
  | { kind: "boost"; rate: number };

const POINTER_NONE = { pointerEvents: "none" } as const;

export function GestureHud(props: { hud: Hud }) {
  const boostHud = computed(() => (props.hud.kind === "boost" ? props.hud : null));
  const seekHud = computed(() => (props.hud.kind === "seek" ? props.hud : null));
  const levelHud = computed(() => (props.hud.kind === "brightness" || props.hud.kind === "volume" ? props.hud : null));
  const levelPercent = computed(() => Math.round((levelHud()?.value ?? 0) * 100));
  return (
    <View class="absolute inset-0 items-center justify-center" style={POINTER_NONE}>
      <If when={boostHud()}>
        {(hud) => (
          <View class="absolute top-4 flex-row items-center gap-2 overflow-hidden rounded-full px-4 py-2">
            <GlassTint />
            <Icon name="gauge" size="sm" />
            <Text class="text-[15px] font-semibold text-scrim-foreground">{`${hud().rate}×`}</Text>
          </View>
        )}
      </If>
      <If when={seekHud()}>
        {(hud) => (
          <View testID="player-seek-hud" class={`items-center ${GAP.tight} overflow-hidden rounded-[14px] ${PAD_X.container} ${PAD_Y.element}`}>
            <GlassTint class="rounded-[14px]" />
            <Text class="text-[22px] font-semibold text-scrim-foreground" style={TABULAR}>
              {`${formatDuration(hud().target)} / ${formatDuration(hud().duration)}`}
            </Text>
            <Text class="text-[15px] text-scrim-foreground/80" style={TABULAR}>
              {`${hud().delta >= 0 ? "+" : "-"}${formatDuration(Math.abs(hud().delta))}`}
            </Text>
          </View>
        )}
      </If>
      <If when={levelHud()}>
        {(hud) => (
          <View
            accessibilityLabel={
              hud().kind === "brightness"
                ? t("player.brightness_value", { percent: levelPercent() })
                : t("player.volume_value", { percent: levelPercent() })
            }
            class="w-48 flex-row items-center gap-3 overflow-hidden rounded-full px-4 py-3"
          >
            <GlassTint />
            <Icon name={hud().kind === "brightness" ? "sun" : "volume"} size="md" />
            <View class="h-1.5 flex-1 overflow-hidden rounded-full bg-scrim-foreground/30">
              <View class="h-full rounded-full bg-scrim-foreground" style={{ width: `${levelPercent()}%` }} />
            </View>
          </View>
        )}
      </If>
    </View>
  );
}
