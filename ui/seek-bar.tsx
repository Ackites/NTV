// The playback progress bar, used over the video (a translucent white track with a white progress and knob, matching the player). Dragging reports onSeeking and releasing onSeek.
// Half a knob of margin at each end keeps the knob whole at 0 and at the end instead of half cut off.
import { Slider } from "nsh/base";
import { t } from "../lib/i18n";

/** A Slider's value may be a range while the progress bar uses a single one. */
const single = (value: number | readonly number[]) => (typeof value === "number" ? value : (value[1] ?? 0));

export function SeekBar(props: {
  value: number;
  max: number;
  onSeeking: (seconds: number) => void;
  onSeek: (seconds: number) => void;
  class?: string;
}) {
  return (
    <Slider
      value={props.value}
      min={0}
      max={Math.max(props.max, 0.001)}
      step={0}
      accessibilityLabel={t("player.progress")}
      onChange={({ value }) => props.onSeeking(single(value))}
      onChangeEnd={({ value }) => props.onSeek(single(value))}
      class={`justify-center px-2 ${props.class ?? ""}`}
      trackClass="h-8 justify-center"
      indicatorClass="h-1 rounded-full bg-foreground/30"
      rangeClass="rounded-full bg-foreground"
      thumbClass="size-3.5 rounded-full bg-foreground"
    />
  );
}
