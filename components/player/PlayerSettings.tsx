// The playback settings: speed, quality (when the source has several levels), aspect, decoder mode, skipping the intro and end credits (remembered per media), audio tracks and audio delay, subtitles and subtitle style, subtitle delay and video information.
// In cast mode (`casting: true`), local-only decoder/render controls are hidden and only TV-supported speed, skip intro/outro, and external subtitles are shown.
// Global preferences read and write store/player-prefs directly while per-session state (skip, tracks, delays, info) comes from props.
// Subtitles list only the tracks the source really carries (the player no longer invents a CEA-608 track for an HLS without declared subtitles).
import { computed, type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { formatDuration } from "../../lib/time";
import {
  AUDIO_LANG_PREFS,
  AUDIO_PASSTHROUGH_CODEC_LABELS,
  AUDIO_PASSTHROUGH_CODECS,
  AUDIO_PASSTHROUGH_MODES,
  type AudioLangPref,
  audioLang,
  audioNightMode,
  audioPassthrough,
  DECODER_MODES,
  decoderMode,
  playbackRate,
  quality,
  RATES,
  RESIZE_MODES,
  resizeMode,
  SECONDARY_SUBTITLE_LANG_PREFS,
  type SecondarySubtitleLangPref,
  secondarySubtitleLang,
  setAudioLang,
  setAudioNightMode,
  setAudioPassthroughMode,
  setDecoderMode,
  setPlaybackRate,
  setQuality,
  setResizeMode,
  setSecondarySubtitleLang,
  setSubtitleBox,
  setSubtitleLang,
  setSubtitleSize,
  type Skip,
  SUBTITLE_LANG_PREFS,
  type SubtitleLangPref,
  SUBTITLE_SIZES,
  subtitleBox,
  subtitleLang,
  subtitleSize,
  toggleAudioPassthroughCodec,
} from "../../store/player-prefs";
import { Button, Chip, createSelector, FORM, GAP, ListItem, PAD_Y, PanelSection, SelectRow, Separator, TABULAR, Toggle } from "../../ui";
import type { StreamInfo, Track } from "../VideoPlayer";
import { DELAY_STEPS, formatDelay, stepDelay } from "./delay";
import { preferenceFor, tierLabel, tierOf } from "./quality";
import { infoFacts } from "./stream-info";

type AnyLangPref = AudioLangPref | SubtitleLangPref | SecondarySubtitleLangPref;

function langPrefLabel(pref: AnyLangPref): string {
  switch (pref) {
    case "auto":
      return t("player.lang_auto");
    case "off":
      return t("player.off");
    case "original":
      return t("player.lang_original");
    case "zh-Hans":
      return t("player.lang_zh_hans");
    case "zh-Hant":
      return t("player.lang_zh_hant");
    case "zh":
      return t("player.lang_zh");
    case "en":
      return t("player.lang_en");
    case "ja":
      return t("player.lang_ja");
    case "ko":
      return t("player.lang_ko");
  }
}

export function PlayerSettings(props: {
  /** Cast mode: hides local-only controls and routes speed/subtitles to the DLNA renderer. */
  casting?: boolean;
  /** Current playback speed multiplier while casting. */
  castSpeed?: number;
  /** TV-supported playback speed multipliers while casting (speed row is shown only when > 1 option). */
  supportedSpeeds?: readonly number[];
  onCastSpeed?: (rate: number) => void;
  skip: Skip;
  /** The current position and this episode's duration (seconds), for "设为当前". */
  time: number;
  duration: number;
  /** Marks a live broadcast: hides VOD-only controls (playback speed and intro/outro skip). */
  live?: boolean;
  onSkip: (next: Partial<Skip>) => void;
  audio: Track[];
  text: Track[];
  textOff: boolean;
  /** Whether the secondary subtitle slot is currently turned off (defaults to true). */
  secondaryTextOff?: boolean;
  onTrack: (type: "audio" | "text" | "secondary-text", id: string) => void;
  /** Selectable heights (highest first, empty with a single level). */
  heights: number[];
  info: StreamInfo | null;
  subtitleDelay: number;
  onSubtitleDelay: (seconds: number) => void;
  audioDelay: number;
  onAudioDelay: (seconds: number) => void;
  /** Captures the active local video frame as this item's persistent cover (hidden when absent or casting). */
  onCaptureCover?: () => void;
}) {
  const desktop = FORM === "desktop";
  const isCasting = computed(() => props.casting === true);
  const isLive = computed(() => props.live === true || (props.live !== false && props.duration <= 0 && props.time > 0));
  const tier = computed(() => tierOf(quality(), props.heights));
  const playing = computed(() => props.info?.video?.height ?? 0);
  const facts = computed(() => infoFacts(props.info));
  const castSpeeds = computed(() => props.supportedSpeeds ?? []);
  const secondaryTextTracks = computed(() => props.text.filter((track) => track.secondarySupported !== false));
  const showSecondarySubtitles = computed(
    () => !isCasting() && !props.textOff && secondaryTextTracks().length > 0,
  );
  const audioLangOptions = computed(() => AUDIO_LANG_PREFS.map((value) => ({ value, label: langPrefLabel(value) })));
  const subtitleLangOptions = computed(() =>
    SUBTITLE_LANG_PREFS.map((value) => ({ value, label: langPrefLabel(value) })),
  );
  const secondarySubtitleLangOptions = computed(() =>
    SECONDARY_SUBTITLE_LANG_PREFS.map((value) => ({ value, label: langPrefLabel(value) })),
  );
  return (
    <>
      <If when={!isLive() && !isCasting()}>
        <ChipRow
          title={t("player.speed")}
          each={RATES}
          value={playbackRate()}
          label={(r) => `${r}×`}
          onSelect={setPlaybackRate}
        />
      </If>
      <If when={!isLive() && isCasting() && castSpeeds().length > 1}>
        <ChipRow
          title={t("player.speed")}
          each={castSpeeds()}
          value={props.castSpeed ?? 1}
          label={(r) => `${r}×`}
          onSelect={(r) => props.onCastSpeed?.(r)}
        />
      </If>
      <If when={!isCasting() && props.heights.length > 1}>
        <ChipRow
          title={t("player.quality")}
          each={props.heights}
          value={tier()}
          label={tierLabel}
          onSelect={(h) => setQuality(preferenceFor(h, props.heights))}
          leading={
            <Chip
              label={
                quality() === "auto" && playing() > 0
                  ? t("player.quality_auto_playing", { tier: tierLabel(playing()) })
                  : t("player.quality_auto")
              }
              selected={quality() === "auto"}
              onPress={() => setQuality("auto")}
            />
          }
        />
      </If>
      <If when={!isCasting()}>
        <ChipRow
          title={t("player.aspect")}
          each={RESIZE_MODES}
          keyOf={(r) => r.mode}
          value={resizeMode()}
          label={(r) => r.label()}
          onSelect={(r) => setResizeMode(r.mode)}
        />
        {/* Global video decoding mode preference ("auto" hardware+fallback vs forced "software" CPU decode). */}
        <ChipRow
          title={t("player.decoder")}
          each={DECODER_MODES}
          keyOf={(d) => d.mode}
          value={decoderMode()}
          label={(d) => d.label()}
          onSelect={(d) => setDecoderMode(d.mode)}
        />
      </If>
      <If when={!isLive()}>
        <View class={desktop ? GAP.tight : GAP.section}>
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
        </View>
      </If>
      <If when={!isCasting() && props.audio.length > 1}>
        <Row title={t("player.audio_track")}>
          <Each of={props.audio} key={(track) => track.id}>
            {(track) => <Chip label={track().label} selected={track().selected} onPress={() => props.onTrack("audio", track().id)} />}
          </Each>
        </Row>
      </If>
      <If when={!isCasting()}>
        <PanelSection title={t("player.audio_passthrough")}>
          <View class="gap-2 px-4">
            <View class="flex-row flex-wrap gap-2">
              <Each of={AUDIO_PASSTHROUGH_MODES} key={(m) => m.mode}>
                {(m) => (
                  <Chip
                    label={m().label()}
                    accessibilityLabel={`${t("player.audio_passthrough")}: ${m().label()}`}
                    selected={audioPassthrough().mode === m().mode}
                    onPress={() => setAudioPassthroughMode(m().mode)}
                  />
                )}
              </Each>
            </View>
            <If when={audioPassthrough().mode === "custom"}>
              <View class="flex-row flex-wrap gap-2">
                <Each of={AUDIO_PASSTHROUGH_CODECS} key={(c) => c}>
                  {(codec) => (
                    <Chip
                      label={AUDIO_PASSTHROUGH_CODEC_LABELS[codec()]}
                      accessibilityLabel={`${t("player.audio_passthrough")}: ${AUDIO_PASSTHROUGH_CODEC_LABELS[codec()]}`}
                      selected={audioPassthrough().codecs.includes(codec())}
                      onPress={() => toggleAudioPassthroughCodec(codec())}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>
        </PanelSection>
        <ListItem
          title={t("player.audio_night_mode")}
          trailing={
            <Toggle
              checked={audioNightMode()}
              onChange={setAudioNightMode}
              label={t("player.audio_night_mode")}
            />
          }
        />
        <DelayRow title={t("player.audio_delay")} value={props.audioDelay} onChange={props.onAudioDelay} />
      </If>
      <If when={props.text.length > 0}>
        <Row title={t("player.subtitles")}>
          <Chip label={t("player.off")} selected={props.textOff} onPress={() => props.onTrack("text", "")} />
          <Each of={props.text} key={(track) => track.id}>
            {(track) => <Chip label={track().label} selected={track().selected} onPress={() => props.onTrack("text", track().id)} />}
          </Each>
        </Row>
        <If when={showSecondarySubtitles()}>
          <Row title={t("player.secondary_subtitle")}>
            <Chip
              label={t("player.off")}
              accessibilityLabel={`${t("player.secondary_subtitle")}: ${t("player.off")}`}
              selected={props.secondaryTextOff !== false}
              onPress={() => props.onTrack("secondary-text", "")}
            />
            <Each of={secondaryTextTracks()} key={(track) => track.id}>
              {(track) => (
                <Chip
                  label={track().label}
                  accessibilityLabel={`${t("player.secondary_subtitle")}: ${track().label}`}
                  selected={track().secondarySelected === true}
                  disabled={track().selected}
                  onPress={() => props.onTrack("secondary-text", track().id)}
                />
              )}
            </Each>
          </Row>
        </If>
        <If when={!isCasting()}>
          <ChipRow
            title={t("player.subtitle_size")}
            each={SUBTITLE_SIZES}
            keyOf={(s) => s.size}
            value={subtitleSize()}
            label={(s) => s.label()}
            onSelect={(s) => setSubtitleSize(s.size)}
          />
          <Row title={t("player.subtitle_background")}>
            <Chip label={t("player.subtitle_outline")} selected={!subtitleBox()} onPress={() => setSubtitleBox(false)} />
            <Chip label={t("player.subtitle_box")} selected={subtitleBox()} onPress={() => setSubtitleBox(true)} />
          </Row>
          <DelayRow title={t("player.subtitle_delay")} value={props.subtitleDelay} onChange={props.onSubtitleDelay} />
        </If>
      </If>
      <If when={!isCasting()}>
        <View>
          <SelectRow
            label={t("player.audio_lang")}
            value={audioLang()}
            options={audioLangOptions()}
            onChange={(value) => setAudioLang(value as AudioLangPref)}
          />
          <Separator />
          <SelectRow
            label={t("player.subtitle_lang")}
            value={subtitleLang()}
            options={subtitleLangOptions()}
            onChange={(value) => setSubtitleLang(value as SubtitleLangPref)}
          />
          <Separator />
          <SelectRow
            label={t("player.secondary_subtitle_lang")}
            value={secondarySubtitleLang()}
            options={secondarySubtitleLangOptions()}
            onChange={(value) => setSecondarySubtitleLang(value as SecondarySubtitleLangPref)}
          />
        </View>
      </If>
      <If when={!isCasting() && !!props.onCaptureCover}>
        <ListItem
          title={t("player.set_cover")}
          chevron={false}
          onPress={() => props.onCaptureCover?.()}
        />
      </If>
      <If when={!isCasting() && facts().length > 0}>
        <PanelSection title={t("player.info")}>
          <View class="px-4">
            <Each of={facts()} key={(f) => f.label}>
              {(f) => (
                <View class={`flex-row ${GAP.element} ${PAD_Y.compact}`}>
                  <Text class={`w-20 ${desktop ? "text-[13px]" : "text-[15px]"} text-muted-foreground`}>{f().label}</Text>
                  <Text class={`flex-1 ${desktop ? "text-[13px]" : "text-[15px]"} text-foreground`}>{f().value}</Text>
                </View>
              )}
            </Each>
          </View>
        </PanelSection>
      </If>
    </>
  );
}

function Row(props: { title: string; center?: boolean; children: JSX.Element }) {
  return (
    <PanelSection title={props.title}>
      <View class={`flex-row flex-wrap gap-2 px-4 ${props.center ? "items-center" : ""}`}>{props.children}</View>
    </PanelSection>
  );
}

/** A wrapping row of selectable chips with O(1) `createSelector` selection updates. */
function ChipRow<T, K = T>(props: {
  title: string;
  each: readonly T[];
  value: K;
  keyOf?: (item: T) => K;
  label: (item: T) => string;
  onSelect: (item: T) => void;
  leading?: JSX.Element;
}) {
  const isSelected = createSelector(() => props.value);
  const keyOf = (item: T): K => (props.keyOf ? props.keyOf(item) : (item as unknown as K));
  return (
    <Row title={props.title}>
      {props.leading}
      <Each of={props.each}>
        {(item) => (
          <Chip
            label={props.label(item())}
            selected={isSelected(keyOf(item()))}
            onPress={() => props.onSelect(item())}
          />
        )}
      </Each>
    </Row>
  );
}

/** The delay: −0.5, −0.1, the current value, +0.1 and +0.5, with a reset to zero when it is not 0. */
function DelayRow(props: { title: string; value: number; onChange: (seconds: number) => void }) {
  const desktop = FORM === "desktop";
  const step = (delta: number) => (
    <Button
      label={`${delta > 0 ? "+" : "−"}${Math.abs(delta)}`}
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
    <Row title={props.title} center>
      {step(-DELAY_STEPS[1])}
      {step(-DELAY_STEPS[0])}
      <Text class={`${desktop ? "min-w-14 text-[14px]" : "min-w-20 text-[17px]"} text-center text-foreground`} style={TABULAR}>
        {formatDelay(props.value)}
      </Text>
      {step(DELAY_STEPS[0])}
      {step(DELAY_STEPS[1])}
      <If when={props.value !== 0}>
        <Button
          label={t("player.reset")}
          accessibilityLabel={t("player.reset_label", { title: props.title })}
          size="sm"
          variant="ghost"
          onPress={() => props.onChange(0)}
        />
      </If>
    </Row>
  );
}

/** The intro and end credits: compact single horizontal row on desktop (`[label] [value] [设为当前] [清除?]`), stacked `Row` on mobile/tablet. */
function SkipRow(props: { title: string; value: number; disabled: boolean; onSet: () => void; onClear: () => void }) {
  if (FORM === "desktop") {
    return (
      <View class={`min-h-10 flex-row items-center ${GAP.compact} px-4`}>
        <Text class="min-w-0 flex-1 text-[14px] text-foreground line-clamp-1">{props.title}</Text>
        <Text class="text-[13px] text-muted-foreground" style={TABULAR}>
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
          <Button
            label={t("common.clear")}
            accessibilityLabel={t("player.clear_label", { title: props.title })}
            size="sm"
            variant="ghost"
            onPress={props.onClear}
          />
        </If>
      </View>
    );
  }
  return (
    <Row title={props.title} center>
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
        <Button
          label={t("common.clear")}
          accessibilityLabel={t("player.clear_label", { title: props.title })}
          size="sm"
          variant="ghost"
          onPress={props.onClear}
        />
      </If>
    </Row>
  );
}
