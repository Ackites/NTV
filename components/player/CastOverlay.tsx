// The picture while casting: it covers the local video, the top bar shows the title and "device · state" and it controls the TV — back / forward 10 seconds, play / pause, the progress bar, the volume and ending the cast.
// It only displays and reports actions while the playback page reads the state from store/cast.
import { signal, Text, View } from "nsh";
import type { CastState, CastStatus } from "ntv-player";
import { formatDuration } from "../../lib/time";
import { Button, Icon, IconButton, SeekBar, Spinner } from "../../ui";
import { t } from "../../lib/i18n";

/** The state text (the casting view only shows while casting and idle appears only for the instant before a cast starts). */
function stateLabel(state: CastState): string {
  switch (state) {
    case "idle":
      return "";
    case "connecting":
      return t("cast.state.connecting");
    case "loading":
      return t("cast.state.loading");
    case "playing":
      return t("cast.state.playing");
    case "paused":
      return t("cast.state.paused");
    case "stopped":
      return t("cast.state.stopped");
    case "error":
      return t("cast.state.error");
  }
}

/** How much a volume button changes it by (0 to 100). */
const VOLUME_STEP = 5;

export function CastOverlay(props: {
  status: CastStatus;
  title: string;
  fullscreen: boolean;
  onBack: () => void;
  onPlay: () => void;
  onPause: () => void;
  onSeek: (seconds: number) => void;
  onVolume: (volume: number) => void;
  onStop: () => void;
}) {
  const s = () => props.status;
  /** The position while the progress bar is dragged; null when it is not. */
  const scrub = signal<number | null>(null);
  const time = () => scrub() ?? s().position;
  const busy = () => s().state === "connecting" || s().state === "loading";
  return (
    <View class="absolute inset-0 bg-player">
      <View
        class="absolute inset-x-0 top-0 flex-row items-center gap-3"
        classList={{
          "pl-[calc(env(safe-area-inset-left)+12px)] pr-[calc(env(safe-area-inset-right)+12px)] pt-[calc(env(safe-area-inset-top)+8px)]": props.fullscreen,
          "px-3 pt-2": !props.fullscreen,
        }}
      >
        <IconButton icon="back" label={t("common.back")} variant="video" size="sm" onPress={props.onBack} />
        <View class="flex-1 gap-0.5">
          <Text class="text-[15px] font-semibold text-scrim-foreground line-clamp-1">{props.title}</Text>
          <View class="flex-row items-center gap-1.5">
            <Icon name="cast" size="sm" />
            <Text class="flex-1 text-[13px] text-scrim-foreground/70 line-clamp-1">{`${s().deviceName} · ${stateLabel(s().state)}`}</Text>
          </View>
        </View>
        <Button label={t("cast.stop")} size="sm" variant="video" onPress={props.onStop} />
      </View>

      <View class="absolute inset-0 items-center justify-center gap-3" style={{ pointerEvents: "box-none" }}>
        <If when={s().error}>{(error) => <Text class="px-6 text-center text-[13px] text-destructive line-clamp-2">{error()}</Text>}</If>
        <View class="flex-row items-center gap-8">
          <IconButton icon="skip-back" label={t("player.skip_back")} variant="video" onPress={() => props.onSeek(Math.max(0, s().position - 10))} />
          <If
            when={!busy()}
            else={
              <View class="size-16 items-center justify-center">
                <Spinner size="lg" />
              </View>
            }
          >
            <IconButton
              icon={s().state === "playing" ? "pause" : "play"}
              label={s().state === "playing" ? t("player.pause") : t("playback.play")}
              variant="video"
              size="lg"
              onPress={s().state === "playing" ? props.onPause : props.onPlay}
            />
          </If>
          <IconButton icon="skip-forward" label={t("player.skip_forward")} variant="video" onPress={() => props.onSeek(s().position + 10)} />
        </View>
        <If when={s().volume >= 0}>
          <View class="flex-row items-center gap-3">
            <IconButton icon="minus" label={t("cast.volume_down")} size="sm" variant="video" onPress={() => props.onVolume(Math.max(0, s().volume - VOLUME_STEP))} />
            <View class="flex-row items-center gap-1.5" style={{ pointerEvents: "none" }}>
              <Icon name="volume" size="sm" />
              <Text class="min-w-8 text-[13px] text-scrim-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {String(Math.round(s().volume))}
              </Text>
            </View>
            <IconButton icon="plus" label={t("cast.volume_up")} size="sm" variant="video" onPress={() => props.onVolume(Math.min(100, s().volume + VOLUME_STEP))} />
          </View>
        </If>
      </View>

      <If when={s().duration > 0}>
        <View
          class="absolute inset-x-0 bottom-0 flex-row items-center gap-3"
          classList={{
            "pl-[calc(env(safe-area-inset-left)+16px)] pr-[calc(env(safe-area-inset-right)+16px)] pb-[calc(env(safe-area-inset-bottom)+4px)]": props.fullscreen,
            "px-4 pb-1": !props.fullscreen,
          }}
        >
          <Text class="min-w-11 text-[13px] text-scrim-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {formatDuration(time())}
          </Text>
          <SeekBar
            value={time()}
            max={s().duration}
            class="flex-1"
            onSeeking={(seconds) => scrub.set(seconds)}
            onSeek={(seconds) => {
              scrub.set(null);
              props.onSeek(seconds);
            }}
          />
          <Text class="min-w-11 text-right text-[13px] text-scrim-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {`-${formatDuration(Math.max(0, s().duration - time()))}`}
          </Text>
        </View>
      </If>
    </View>
  );
}
