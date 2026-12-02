// The gesture hint: while a swipe seeks or adjusts the brightness or volume, or a long press speeds up, the current value shows over the picture.
// It sits over the video on a GlassTint base rather than glass, since sampling for glass would make the video picture shift (see GlassTint in ui/glass).
import { Text, View } from "nsh";
import { formatDuration } from "../../lib/time";
import { GlassTint, Icon } from "../../ui";
import { t } from "../../lib/i18n";

export type Hud =
  | { kind: "seek"; target: number; delta: number; duration: number }
  | { kind: "brightness" | "volume"; value: number }
  | { kind: "boost"; rate: number };

/** Takes one kind of hint, null when it is another (for If). */
function only<K extends Hud["kind"]>(hud: Hud, ...kinds: K[]): Extract<Hud, { kind: K }> | null {
  return (kinds as string[]).includes(hud.kind) ? (hud as Extract<Hud, { kind: K }>) : null;
}

export function GestureHud(props: { hud: Hud }) {
  return (
    <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
      <If when={only(props.hud, "boost")}>
        {(hud) => (
          <View class="absolute top-4 flex-row items-center gap-2 overflow-hidden rounded-full px-4 py-2">
            <GlassTint />
            <Icon name="gauge" size="sm" />
            <Text class="text-[15px] font-semibold text-scrim-foreground">{`${hud().rate}×`}</Text>
          </View>
        )}
      </If>
      <If when={only(props.hud, "seek")}>
        {(hud) => (
          <View class="items-center gap-1 overflow-hidden rounded-[14px] px-5 py-3">
            <GlassTint class="rounded-[14px]" />
            <Text class="text-[22px] font-semibold text-scrim-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              {`${formatDuration(hud().target)} / ${formatDuration(hud().duration)}`}
            </Text>
            <Text class="text-[15px] text-scrim-foreground/80" style={{ fontVariant: ["tabular-nums"] }}>
              {`${hud().delta >= 0 ? "+" : "-"}${formatDuration(Math.abs(hud().delta))}`}
            </Text>
          </View>
        )}
      </If>
      <If when={only(props.hud, "brightness", "volume")}>
        {(hud) => (
          <View
            accessibilityLabel={
        hud().kind === "brightness"
          ? t("player.brightness_value", { percent: Math.round(hud().value * 100) })
          : t("player.volume_value", { percent: Math.round(hud().value * 100) })
      }
            class="w-48 flex-row items-center gap-3 overflow-hidden rounded-full px-4 py-3"
          >
            <GlassTint />
            <Icon name={hud().kind === "brightness" ? "sun" : "volume"} size="md" />
            <View class="h-1.5 flex-1 overflow-hidden rounded-full bg-scrim-foreground/30">
              <View class="h-full rounded-full bg-scrim-foreground" style={{ width: `${Math.round(hud().value * 100)}%` }} />
            </View>
          </View>
        )}
      </If>
    </View>
  );
}
