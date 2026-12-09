// The playback settings: speed, quality (when the source has several levels), aspect, skipping the intro and the end credits (remembered per media), audio tracks and audio delay, subtitles and subtitle style, subtitle delay and the video information.
// It goes in a panel (ui/sheet) with one PanelSection per item. Subtitles list only the tracks the source really carries (the player no longer invents a CEA-608 track for an HLS without declared subtitles).
// After "自动" in the quality list comes the level playing now (which one the adaptation switched to).
import { computed, type JSX, Text, View } from "nsh";
import { formatDuration } from "../../lib/time";
import { type Quality, RATES, RESIZE_MODES, type ResizeMode, type Skip, SUBTITLE_SIZES, type SubtitleSize } from "../../store/player-prefs";
import { Button, Chip, createSelector, PanelSection, TABULAR } from "../../ui";
import type { StreamInfo, Track } from "../VideoPlayer";
import { DELAY_STEPS, formatDelay, stepDelay } from "./delay";
import { preferenceFor, tierLabel, tierOf } from "./quality";
import { infoFacts } from "./stream-info";
import { t } from "../../lib/i18n";

export function PlayerSettings(props: {
  rate: number;
  onRate: (rate: number) => void;
  resizeMode: ResizeMode;
  onResizeMode: (mode: ResizeMode) => void;
  skip: Skip;
  /** The current position and this episode's duration (seconds), for "设为当前". */
  time: number;
  duration: number;
  onSkip: (next: Partial<Skip>) => void;
  audio: Track[];
  text: Track[];
  textOff: boolean;
  onTrack: (type: "audio" | "text", id: string) => void;
  /** The selectable heights (highest first, empty with a single level) and the quality preference. */
  heights: number[];
  quality: Quality;
  onQuality: (next: Quality) => void;
  subtitleSize: SubtitleSize;
  onSubtitleSize: (size: SubtitleSize) => void;
  subtitleBox: boolean;
  onSubtitleBox: (box: boolean) => void;
  info: StreamInfo | null;
  subtitleDelay: number;
  onSubtitleDelay: (seconds: number) => void;
  audioDelay: number;
  onAudioDelay: (seconds: number) => void;
}) {
  const tier = computed(() => tierOf(props.quality, props.heights));
  const playing = computed(() => props.info?.video?.height ?? 0);
  const facts = computed(() => infoFacts(props.info));
  const isRate = createSelector(() => props.rate);
  const isTier = createSelector(tier);
  const isResize = createSelector(() => props.resizeMode);
  const isSubSize = createSelector(() => props.subtitleSize);
  return (
    <>
      <Row title={t("player.speed")}>
        <Each of={RATES}>
          {(rate) => <Chip label={`${rate()}×`} selected={isRate(rate())} onPress={() => props.onRate(rate())} />}
        </Each>
      </Row>
      <If when={props.heights.length > 1}>
        <Row title={t("player.quality")}>
          <Chip
            label={props.quality === "auto" && playing() > 0 ? t("player.quality_auto_playing", { tier: tierLabel(playing()) }) : t("player.quality_auto")}
            selected={props.quality === "auto"}
            onPress={() => props.onQuality("auto")}
          />
          <Each of={props.heights}>
            {(h) => (
              <Chip label={tierLabel(h())} selected={isTier(h())} onPress={() => props.onQuality(preferenceFor(h(), props.heights))} />
            )}
          </Each>
        </Row>
      </If>
      <Row title={t("player.aspect")}>
        <Each of={RESIZE_MODES}>
          {(r) => <Chip label={r().label()} selected={isResize(r().mode)} onPress={() => props.onResizeMode(r().mode)} />}
        </Each>
      </Row>
      <SkipRow
        title={t("player.skip_intro")}
        value={props.skip.intro}
        disabled={props.duration <= 0}
        onSet={() => props.onSkip({ intro: Math.round(props.time) })}
        onClear={() => props.onSkip({ intro: 0 })}
      />
      <SkipRow
        title={t("player.skip_outro")}
        value={props.skip.outro}
        disabled={props.duration <= 0}
        onSet={() => props.onSkip({ outro: Math.round(Math.max(0, props.duration - props.time)) })}
        onClear={() => props.onSkip({ outro: 0 })}
      />
      <If when={props.audio.length > 1}>
        <Row title={t("player.audio_track")}>
          <Each of={props.audio} key={(track) => track.id}>
            {(track) => <Chip label={track().label} selected={track().selected} onPress={() => props.onTrack("audio", track().id)} />}
          </Each>
        </Row>
      </If>
      <DelayRow title={t("player.audio_delay")} value={props.audioDelay} onChange={props.onAudioDelay} />
      <If when={props.text.length > 0}>
        <Row title={t("player.subtitles")}>
          <Chip label={t("player.off")} selected={props.textOff} onPress={() => props.onTrack("text", "")} />
          <Each of={props.text} key={(track) => track.id}>
            {(track) => <Chip label={track().label} selected={track().selected} onPress={() => props.onTrack("text", track().id)} />}
          </Each>
        </Row>
        <Row title={t("player.subtitle_size")}>
          <Each of={SUBTITLE_SIZES}>
            {(s) => <Chip label={s().label()} selected={isSubSize(s().size)} onPress={() => props.onSubtitleSize(s().size)} />}
          </Each>
        </Row>
        <Row title={t("player.subtitle_background")}>
          <Chip label={t("player.subtitle_outline")} selected={!props.subtitleBox} onPress={() => props.onSubtitleBox(false)} />
          <Chip label={t("player.subtitle_box")} selected={props.subtitleBox} onPress={() => props.onSubtitleBox(true)} />
        </Row>
        <DelayRow title={t("player.subtitle_delay")} value={props.subtitleDelay} onChange={props.onSubtitleDelay} />
      </If>
      <If when={facts().length > 0}>
        <PanelSection title={t("player.info")}>
          <View class="px-4">
            <Each of={facts()} key={(f) => f.label}>
              {(f) => (
                <View class="flex-row gap-3 py-1.5">
                  <Text class="w-20 text-[15px] text-muted-foreground">{f().label}</Text>
                  <Text class="flex-1 text-[15px] text-foreground">{f().value}</Text>
                </View>
              )}
            </Each>
          </View>
        </PanelSection>
      </If>
    </>
  );
}

function Row(props: { title: string; children: JSX.Element }) {
  return (
    <PanelSection title={props.title}>
      <View class="flex-row flex-wrap gap-2 px-4">{props.children}</View>
    </PanelSection>
  );
}

/** The delay: −0.5, −0.1, the current value, +0.1 and +0.5, with a reset to zero when it is not 0. */
function DelayRow(props: { title: string; value: number; onChange: (seconds: number) => void }) {
  const step = (delta: number, text: string) => (
    <Button
      label={text}
      accessibilityLabel={
        delta > 0
          ? t("player.delay_more", { title: props.title, seconds: Math.abs(delta) })
          : t("player.delay_less", { title: props.title, seconds: Math.abs(delta) })
      }
      size="sm"
      variant="secondary"
      onPress={() => props.onChange(stepDelay(props.value, delta))}
    />
  );
  return (
    <PanelSection title={props.title}>
      <View class="flex-row flex-wrap items-center gap-2 px-4">
        {step(-DELAY_STEPS[1], `−${DELAY_STEPS[1]}`)}
        {step(-DELAY_STEPS[0], `−${DELAY_STEPS[0]}`)}
        <Text class="min-w-20 text-center text-[17px] text-foreground" style={TABULAR}>
          {formatDelay(props.value)}
        </Text>
        {step(DELAY_STEPS[0], `+${DELAY_STEPS[0]}`)}
        {step(DELAY_STEPS[1], `+${DELAY_STEPS[1]}`)}
        <If when={props.value !== 0}>
          <Button label={t("player.reset")} accessibilityLabel={t("player.reset_label", { title: props.title })} size="sm" variant="ghost" onPress={() => props.onChange(0)} />
        </If>
      </View>
    </PanelSection>
  );
}

/** The intro and the end credits: the set duration shows (unless it is off), "设为当前" takes the current position (the remaining duration for the credits) and "清除" turns it off. */
function SkipRow(props: { title: string; value: number; disabled: boolean; onSet: () => void; onClear: () => void }) {
  return (
    <PanelSection title={props.title}>
      <View class="flex-row items-center gap-2 px-4">
        <Text class="min-w-16 text-[17px] text-foreground" style={TABULAR}>
          {props.value > 0 ? formatDuration(props.value) : t("player.skip_off")}
        </Text>
        <Button
          label={t("player.set_current")}
          accessibilityLabel={t("player.set_current_label", { title: props.title })}
          size="sm"
          variant="secondary"
          disabled={props.disabled}
          onPress={props.onSet}
        />
        <If when={props.value > 0}>
          <Button label={t("common.clear")} accessibilityLabel={t("player.clear_label", { title: props.title })} size="sm" variant="ghost" onPress={props.onClear} />
        </If>
      </View>
    </PanelSection>
  );
}
