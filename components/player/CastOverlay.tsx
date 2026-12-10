// The picture while casting: covers the local video and controls the TV directly via store/cast
// (back / forward 10 seconds, play / pause, progress bar, volume and ending the cast).
import { signal, Text, View } from "nsh";
import type { CastState } from "ntv-player";
import { t } from "../../lib/i18n";
import { castPause, castPlay, castSeek, castStatus, castVolume } from "../../store/cast";
import { Button, Icon, IconButton, TABULAR } from "../../ui";
import { bottomBarInsets, TimeBar, topBarInsets, TransportRow } from "./PlayerControls";

/** State label (casting view only shows while casting; idle appears only for the instant before a cast starts). */
const STATE_LABEL: Record<CastState, () => string> = {
  idle: () => "",
  connecting: () => t("cast.state.connecting"),
  loading: () => t("cast.state.loading"),
  playing: () => t("cast.state.playing"),
  paused: () => t("cast.state.paused"),
  stopped: () => t("cast.state.stopped"),
  error: () => t("cast.state.error"),
};

/** How much a volume button changes it by (0 to 100). */
const VOLUME_STEP = 5;

export function CastOverlay(props: { title: string; fullscreen: boolean; onBack: () => void; onStop: () => void }) {
  const s = () => castStatus();
  /** The position while the progress bar is dragged; null when it is not. */
  const scrub = signal<number | null>(null);
  const time = () => scrub() ?? s().position;
  const busy = () => s().state === "connecting" || s().state === "loading";
  const playing = () => s().state === "playing";
  return (
    <View class="absolute inset-0 bg-player">
      <View class="absolute inset-x-0 top-0 flex-row items-center gap-3" classList={topBarInsets(props.fullscreen)}>
        <IconButton icon="back" label={t("common.back")} variant="video" size="sm" onPress={props.onBack} />
        <View class="flex-1 gap-0.5">
          <Text class="text-[15px] font-semibold text-scrim-foreground line-clamp-1">{props.title}</Text>
          <View class="flex-row items-center gap-1.5">
            <Icon name="cast" size="sm" />
            <Text class="flex-1 text-[13px] text-scrim-foreground/70 line-clamp-1">
              {`${s().deviceName} · ${STATE_LABEL[s().state]()}`}
            </Text>
          </View>
        </View>
        <Button label={t("cast.stop")} size="sm" variant="video" onPress={props.onStop} />
      </View>

      <View class="absolute inset-0 items-center justify-center gap-3" style={{ pointerEvents: "box-none" }}>
        <If when={s().error}>{(error) => <Text class="px-6 text-center text-[13px] text-destructive line-clamp-2">{error()}</Text>}</If>
        <TransportRow
          paused={!playing()}
          busy={busy()}
          gap="gap-8"
          onToggle={() => (playing() ? castPause() : castPlay())}
          onSkip={(delta) => castSeek(Math.max(0, s().position + delta))}
        />
        <If when={s().volume >= 0}>
          <View class="flex-row items-center gap-3">
            <IconButton
              icon="minus"
              label={t("cast.volume_down")}
              size="sm"
              variant="video"
              onPress={() => castVolume(Math.max(0, s().volume - VOLUME_STEP))}
            />
            <View class="flex-row items-center gap-1.5" style={{ pointerEvents: "none" }}>
              <Icon name="volume" size="sm" />
              <Text class="min-w-8 text-[13px] text-scrim-foreground" style={TABULAR}>
                {String(Math.round(s().volume))}
              </Text>
            </View>
            <IconButton
              icon="plus"
              label={t("cast.volume_up")}
              size="sm"
              variant="video"
              onPress={() => castVolume(Math.min(100, s().volume + VOLUME_STEP))}
            />
          </View>
        </If>
      </View>

      <If when={s().duration > 0}>
        <View
          class="absolute inset-x-0 bottom-0 flex-row items-center gap-3"
          classList={bottomBarInsets(props.fullscreen, false)}
        >
          <TimeBar
            time={time()}
            duration={s().duration}
            onSeeking={(seconds) => scrub.set(seconds)}
            onSeek={(seconds) => {
              scrub.set(null);
              castSeek(seconds);
            }}
          />
        </View>
      </If>
    </View>
  );
}
