// The picture while casting: covers the local video and controls the TV directly via store/cast
// (back / forward 10 seconds, play / pause, progress bar, volume, cast settings, fullscreen episodes, and ending the cast).
import { signal, Text, View } from "nsh";
import type { CastState } from "ntv-player";
import { t } from "../../lib/i18n";
import { castPause, castPlay, castSeek, castStatus, castVolume } from "../../store/cast";
import { Button, GAP, Icon, IconButton, LAYOUT_SPACE, TABULAR } from "../../ui";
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

export function CastOverlay(props: {
  title: string;
  fullscreen: boolean;
  back?: "button" | "slot";
  onBack: () => void;
  onStop: () => void;
  onSettings?: () => void;
  onEpisodes?: () => void;
  onToggleFullscreen?: () => void;
}) {
  const s = () => castStatus();
  /** The position while the progress bar is dragged; null when it is not. */
  const scrub = signal<number | null>(null);
  const time = () => scrub() ?? s().position;
  const busy = () => s().state === "connecting" || s().state === "loading";
  const playing = () => s().state === "playing";
  const statusLine = () => {
    const cur = s();
    const base = `${cur.deviceName} · ${STATE_LABEL[cur.state]()}`;
    return cur.speed !== 1 ? `${base} · ${cur.speed}×` : base;
  };
  return (
    <View class="absolute inset-0 bg-player">
      <View class="absolute inset-x-0 top-0 flex-row items-center gap-2" classList={topBarInsets(props.fullscreen)}>
        <If when={(props.back ?? "button") === "button"} else={<View class="size-9" />}>
          <IconButton icon="back" label={t("common.back")} variant="video" size="sm" onPress={props.onBack} />
        </If>
        <View class={`flex-1 ${LAYOUT_SPACE.titleLockup}`}>
          <Text class="text-[15px] font-semibold text-scrim-foreground line-clamp-1">{props.title}</Text>
          <View class={`flex-row items-center ${GAP.tight}`}>
            <Icon name="cast" size="sm" tone="on-scrim" />
            <Text class="flex-1 text-[13px] text-scrim-foreground/70 line-clamp-1">{statusLine()}</Text>
          </View>
        </View>
        <If when={props.onEpisodes}>
          {(open) => <IconButton icon="list" label={t("player.episodes")} variant="video" size="sm" onPress={open()} />}
        </If>
        <If when={props.onSettings}>
          {(open) => <IconButton icon="gear" label={t("player.settings")} variant="video" size="sm" onPress={open()} />}
        </If>
        <Button label={t("cast.stop")} size="sm" variant="video" onPress={props.onStop} />
      </View>

      <View class="absolute inset-0 items-center justify-center gap-3" style={{ pointerEvents: "box-none" }}>
        <If when={s().error}>{(error) => <Text class="px-6 text-center text-[13px] text-destructive line-clamp-2">{error()}</Text>}</If>
        <TransportRow
          paused={!playing()}
          busy={busy()}
          seekable={s().duration > 0}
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
            <View class={`flex-row items-center ${GAP.tight}`} style={{ pointerEvents: "none" }}>
              <Icon name="volume" size="sm" tone="on-scrim" />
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

      <If when={s().duration > 0 || !!props.onToggleFullscreen}>
        <View
          class="absolute inset-x-0 bottom-0 flex-row items-center justify-end gap-3"
          classList={bottomBarInsets(props.fullscreen, !!props.onToggleFullscreen)}
        >
          <If when={s().duration > 0}>
            <TimeBar
              time={time()}
              duration={s().duration}
              onSeeking={(seconds) => scrub.set(seconds)}
              onSeek={(seconds) => {
                scrub.set(null);
                castSeek(seconds);
              }}
            />
          </If>
          <If when={props.onToggleFullscreen}>
            {(toggle) => (
              <IconButton
                icon={props.fullscreen ? "fullscreen-exit" : "fullscreen"}
                label={props.fullscreen ? t("player.exit_fullscreen") : t("player.fullscreen")}
                size="sm"
                onPress={toggle()}
              />
            )}
          </If>
        </View>
      </If>
    </View>
  );
}
