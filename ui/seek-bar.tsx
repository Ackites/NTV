// The playback progress bar, used over the video (a translucent white track with a white progress and knob, matching the player). Dragging reports onSeeking and releasing onSeek.
// Half a knob of margin at each end keeps the knob whole at 0 and at the end instead of half cut off; optional chapter markers align to that same `mx-2` track inset.
import { computed, View } from "nsh";
import { Slider } from "nsh/base";
import { t } from "../lib/i18n";

const POINTER_NONE = { pointerEvents: "none" } as const;

/** A Slider's value may be a range while the progress bar uses a single one. */
const single = (value: number | readonly number[]) => (typeof value === "number" ? value : (value[1] ?? 0));

/** Computes interior marker offsets as percentages `(0, 100)` along a positive finite duration. */
export function markerPercentages(markers: readonly number[] | undefined, max: number): number[] {
  if (!markers || markers.length === 0 || !Number.isFinite(max) || max <= 0) return [];
  const out: number[] = [];
  for (const time of markers) {
    if (Number.isFinite(time) && time > 0 && time < max) {
      out.push((time / max) * 100);
    }
  }
  return out;
}

export function SeekBar(props: {
  value: number;
  max: number;
  /** Optional chapter timestamps in seconds rendered as subtle vertical ticks along the track. */
  markers?: readonly number[];
  onSeeking: (seconds: number) => void;
  onSeek: (seconds: number) => void;
  accessibilityLabel?: string;
  class?: string;
}) {
  const ticks = computed(() => markerPercentages(props.markers, props.max));

  return (
    <View class={`relative justify-center ${props.class ?? ""}`}>
      <Slider
        value={props.value}
        min={0}
        max={Math.max(props.max, 0.001)}
        step={0}
        accessibilityLabel={props.accessibilityLabel ?? t("player.progress")}
        onChange={({ value }) => props.onSeeking(single(value))}
        onChangeEnd={({ value }) => props.onSeek(single(value))}
        class="justify-center px-2"
        trackClass="h-8 justify-center"
        indicatorClass="h-1 rounded-full bg-foreground/30"
        rangeClass="rounded-full bg-foreground"
        thumbClass="size-3.5 rounded-full bg-foreground"
      />
      <If when={ticks().length > 0}>
        {/* Aligned with Slider's `px-2` track inset; non-interactive so scrubbing stays uninterrupted. */}
        <View
          testID="seek-bar-markers"
          class="absolute inset-0 mx-2 justify-center"
          style={POINTER_NONE}
          accessibilityElementsHidden
        >
          <Each of={ticks()} key="index">
            {(pct, index) => (
              <View
                testID={`seek-bar-marker-${index()}`}
                class="absolute h-2 w-0.5 rounded-full bg-scrim-foreground/75"
                style={{ left: `${pct()}%`, marginLeft: -1 }}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
