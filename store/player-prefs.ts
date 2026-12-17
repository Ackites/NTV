// The playback preferences: speed, aspect, decoder mode, quality, subtitle style, track language preferences and audio night mode (global) plus each media's intro and end credits skipping (recorded per media and shared by its episodes).
import { computed } from "nsh";
import { t } from "../lib/i18n";
import { persisted } from "./persist";
import { type MediaKey, showKeyOf } from "./snapshot";

/** The selectable speeds. */
export const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

/** The aspect: fit shows the whole picture, fill covers and crops and 16:9 / 4:3 show it whole in that ratio. */
export type ResizeMode = "fit" | "fill" | "16:9" | "4:3";

/** The selectable aspects and their names (read while rendering, so they follow the language). */
export const RESIZE_MODES: { mode: ResizeMode; label: () => string }[] = [
  { mode: "fit", label: () => t("player.aspect.fit") },
  { mode: "fill", label: () => t("player.aspect.fill") },
  { mode: "16:9", label: () => "16:9" },
  { mode: "4:3", label: () => "4:3" },
];

/** Video decoding mode: auto uses hardware decoding with automatic software fallback; software forces CPU decoding. */
export type DecoderMode = "auto" | "software";

/** Selectable decoder modes and their localized labels (read while rendering, so they follow the language). */
export const DECODER_MODES: { mode: DecoderMode; label: () => string }[] = [
  { mode: "auto", label: () => t("player.decoder.auto") },
  { mode: "software", label: () => t("player.decoder.software") },
];

/**
 * The quality preference (used when the source has several levels, see components/player/quality.ts): auto adapts and highest always takes the top level,
 * with a number being a height: the highest level not above it. What is remembered is the preference rather than a level, so the next film picks the closest level by it.
 */
export type Quality = "auto" | "highest" | number;

/** The subtitle size and its font multiplier. */
export type SubtitleSize = "small" | "normal" | "large" | "xlarge";
export const SUBTITLE_SIZES: { size: SubtitleSize; label: () => string; scale: number }[] = [
  { size: "small", label: () => t("player.subtitle_size.small"), scale: 0.8 },
  { size: "normal", label: () => t("player.subtitle_size.normal"), scale: 1 },
  { size: "large", label: () => t("player.subtitle_size.large"), scale: 1.25 },
  { size: "xlarge", label: () => t("player.subtitle_size.xlarge"), scale: 1.5 },
];

/** Preferred default audio track language (applied once per episode load unless overridden manually). */
export const AUDIO_LANG_PREFS = ["auto", "zh", "en", "ja", "ko", "original"] as const;
export type AudioLangPref = (typeof AUDIO_LANG_PREFS)[number];

/** Preferred default primary subtitle language (applied once per episode load unless overridden manually). */
export const SUBTITLE_LANG_PREFS = ["auto", "off", "zh-Hans", "zh-Hant", "zh", "en", "ja", "ko"] as const;
export type SubtitleLangPref = (typeof SUBTITLE_LANG_PREFS)[number];

/** Preferred default secondary subtitle language for dual-subtitle playback. */
export const SECONDARY_SUBTITLE_LANG_PREFS = ["off", "en", "zh-Hans", "zh-Hant", "zh", "ja", "ko"] as const;
export type SecondarySubtitleLangPref = (typeof SECONDARY_SUBTITLE_LANG_PREFS)[number];

/** Combined track language auto-selection preferences passed to the native player. */
export interface TrackPrefs {
  audioLang: AudioLangPref;
  subtitleLang: SubtitleLangPref;
  secondarySubtitleLang: SecondarySubtitleLangPref;
}

/** Audio bitstream passthrough mode: off decodes to PCM, auto follows connected sink capabilities, custom uses selected codecs. */
export type AudioPassthroughMode = "off" | "auto" | "custom";

/** Selectable audio passthrough modes and their localized labels (read while rendering, so they follow the language). */
export const AUDIO_PASSTHROUGH_MODES: { mode: AudioPassthroughMode; label: () => string }[] = [
  { mode: "off", label: () => t("player.audio_passthrough.off") },
  { mode: "auto", label: () => t("player.audio_passthrough.auto") },
  { mode: "custom", label: () => t("player.audio_passthrough.custom") },
];

/** Supported IEC 61937 / HDMI audio passthrough codecs in canonical order. */
export const AUDIO_PASSTHROUGH_CODECS = ["ac3", "eac3", "dts", "dts-hd", "truehd"] as const;
export type AudioPassthroughCodec = (typeof AUDIO_PASSTHROUGH_CODECS)[number];

/** Display labels for selectable audio passthrough codecs. */
export const AUDIO_PASSTHROUGH_CODEC_LABELS: Record<AudioPassthroughCodec, string> = {
  ac3: "AC-3",
  eac3: "E-AC-3",
  dts: "DTS",
  "dts-hd": "DTS-HD",
  truehd: "TrueHD",
};

/** Audio passthrough preference handed to the native player. */
export interface AudioPassthrough {
  mode: AudioPassthroughMode;
  codecs: AudioPassthroughCodec[];
}

/** One media's skipping settings (seconds): the intro jumps from the start to intro and the end credits move on with outro seconds left; 0 for no skip. */
export interface Skip {
  intro: number;
  outro: number;
}

/** Shared frozen default skip value (eliminates per-tick object allocations on `onProgress`). */
const NO_SKIP: Skip = Object.freeze({ intro: 0, outro: 0 });

interface Prefs {
  rate: number;
  resizeMode: ResizeMode;
  decoderMode: DecoderMode;
  quality: Quality;
  subtitleSize: SubtitleSize;
  /** Subtitles use a translucent black background (a black outline otherwise). */
  subtitleBox: boolean;
  /** Default audio track language preference. */
  audioLang: AudioLangPref;
  /** Default primary subtitle language preference. */
  subtitleLang: SubtitleLangPref;
  /** Default secondary subtitle language preference. */
  secondarySubtitleLang: SecondarySubtitleLangPref;
  /** Enables dynamic range compression (`dynaudnorm`) for late-night listening. */
  audioNightMode: boolean;
  /** Audio bitstream passthrough mode and custom codec selection. */
  audioPassthrough: AudioPassthrough;
  /** A media key (showKeyOf, shared by the seasons of a multi-season show since the intro and credits rarely change) → the skipping settings. */
  skips: Record<string, Skip>;
}

/** The skipping settings are remembered for this many media at most (dropping the earliest beyond). */
const MAX_SKIPS = 300;
const DEFAULT_AUDIO_PASSTHROUGH: AudioPassthrough = {
  mode: "off",
  codecs: [...AUDIO_PASSTHROUGH_CODECS],
};
const DEFAULTS: Prefs = {
  rate: 1,
  resizeMode: "fit",
  decoderMode: "auto",
  quality: "auto",
  subtitleSize: "normal",
  subtitleBox: false,
  audioLang: "auto",
  subtitleLang: "auto",
  secondarySubtitleLang: "off",
  audioNightMode: false,
  audioPassthrough: DEFAULT_AUDIO_PASSTHROUGH,
  skips: {},
};
const state = persisted<Prefs>("ntv.player.v1", DEFAULTS, parsePrefs);

const setPref = <K extends keyof Prefs>(key: K, value: Prefs[K]) =>
  state.update((p) => (p[key] === value ? p : { ...p, [key]: value }));

export const playbackRate = () => state.get().rate;
export const resizeMode = () => state.get().resizeMode;
export const decoderMode = () => state.get().decoderMode;
export const quality = () => state.get().quality;
export const subtitleSize = () => state.get().subtitleSize;
export const subtitleBox = () => state.get().subtitleBox;
export const audioLang = () => state.get().audioLang;
export const subtitleLang = () => state.get().subtitleLang;
export const secondarySubtitleLang = () => state.get().secondarySubtitleLang;
export const audioNightMode = () => state.get().audioNightMode;

export const setPlaybackRate = (rate: number) => setPref("rate", rate);
export const setResizeMode = (mode: ResizeMode) => setPref("resizeMode", mode);
export const setDecoderMode = (mode: DecoderMode) => setPref("decoderMode", mode);
export const setQuality = (next: Quality) => setPref("quality", next);
export const setSubtitleSize = (size: SubtitleSize) => setPref("subtitleSize", size);
export const setSubtitleBox = (box: boolean) => setPref("subtitleBox", box);
export const setAudioLang = (lang: AudioLangPref) => setPref("audioLang", lang);
export const setSubtitleLang = (lang: SubtitleLangPref) => setPref("subtitleLang", lang);
export const setSecondarySubtitleLang = (lang: SecondarySubtitleLangPref) => setPref("secondarySubtitleLang", lang);
export const setAudioNightMode = (on: boolean) => setPref("audioNightMode", on);

/** Updates the global audio passthrough mode while preserving the user's custom codec selection. */
export function setAudioPassthroughMode(mode: AudioPassthroughMode) {
  state.update((p) =>
    p.audioPassthrough.mode === mode
      ? p
      : { ...p, audioPassthrough: { mode, codecs: p.audioPassthrough.codecs } },
  );
}

/** Toggles one codec in the custom audio passthrough codec list, keeping canonical order. */
export function toggleAudioPassthroughCodec(codec: AudioPassthroughCodec) {
  state.update((p) => {
    const has = p.audioPassthrough.codecs.includes(codec);
    const next = has
      ? p.audioPassthrough.codecs.filter((c) => c !== codec)
      : AUDIO_PASSTHROUGH_CODECS.filter((c) => c === codec || p.audioPassthrough.codecs.includes(c));
    return { ...p, audioPassthrough: { mode: p.audioPassthrough.mode, codecs: next } };
  });
}

/** Audio passthrough preference handed to the native player (memoized object reference). */
export const audioPassthrough = computed<AudioPassthrough>((prev?: AudioPassthrough) => {
  const cur = state.get().audioPassthrough;
  if (
    prev &&
    prev.mode === cur.mode &&
    prev.codecs.length === cur.codecs.length &&
    prev.codecs.every((c, i) => c === cur.codecs[i])
  ) {
    return prev;
  }
  return { mode: cur.mode, codecs: [...cur.codecs] };
});

/** The subtitle style handed to the player: the font multiplier and whether the background is translucent (memoized object reference). */
export const subtitleStyle = computed<{ scale: number; box: boolean }>((prev?: { scale: number; box: boolean }) => {
  const { subtitleSize: size, subtitleBox: box } = state.get();
  const scale = SUBTITLE_SIZES.find((s) => s.size === size)?.scale ?? 1;
  return prev && prev.scale === scale && prev.box === box ? prev : { scale, box };
});

/** Track language auto-selection preferences handed to the native player (memoized object reference). */
export const trackPrefs = computed<TrackPrefs>((prev?: TrackPrefs) => {
  const { audioLang: a, subtitleLang: s, secondarySubtitleLang: s2 } = state.get();
  return prev && prev.audioLang === a && prev.subtitleLang === s && prev.secondarySubtitleLang === s2
    ? prev
    : { audioLang: a, subtitleLang: s, secondarySubtitleLang: s2 };
});

/** This media's skipping settings; shared frozen `{ intro: 0, outro: 0 }` when never set. */
export const skipOf = (m: MediaKey): Skip => state.get().skips[showKeyOf(m)] ?? NO_SKIP;

/** Changes this media's skipping settings, dropping the entry when both are 0 and keeping at most MAX_SKIPS in LRU insertion order. */
export function setSkip(m: MediaKey, next: Partial<Skip>) {
  const key = showKeyOf(m);
  state.update((p) => {
    const prev = p.skips[key] ?? NO_SKIP;
    const intro = next.intro ?? prev.intro;
    const outro = next.outro ?? prev.outro;
    if (intro === prev.intro && outro === prev.outro && (key in p.skips || (intro === 0 && outro === 0))) return p;
    const skips: Record<string, Skip> = { ...p.skips };
    delete skips[key];
    if (intro > 0 || outro > 0) {
      skips[key] = { intro, outro };
      const keys = Object.keys(skips);
      for (let i = 0; i < keys.length - MAX_SKIPS; i++) delete skips[keys[i]];
    }
    return { ...p, skips };
  });
}

const isResizeMode = (v: unknown): v is ResizeMode => RESIZE_MODES.some((m) => m.mode === v);
const isDecoderMode = (v: unknown): v is DecoderMode => DECODER_MODES.some((m) => m.mode === v);
const isSubtitleSize = (v: unknown): v is SubtitleSize => SUBTITLE_SIZES.some((s) => s.size === v);
const isQuality = (v: unknown): v is Quality =>
  v === "auto" || v === "highest" || (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 10_000);
const isAudioLang = (v: unknown): v is AudioLangPref => (AUDIO_LANG_PREFS as readonly unknown[]).includes(v);
const isSubtitleLang = (v: unknown): v is SubtitleLangPref => (SUBTITLE_LANG_PREFS as readonly unknown[]).includes(v);
const isSecondarySubtitleLang = (v: unknown): v is SecondarySubtitleLangPref =>
  (SECONDARY_SUBTITLE_LANG_PREFS as readonly unknown[]).includes(v);
const isAudioPassthroughMode = (v: unknown): v is AudioPassthroughMode =>
  AUDIO_PASSTHROUGH_MODES.some((m) => m.mode === v);
const isAudioPassthroughCodec = (v: unknown): v is AudioPassthroughCodec =>
  (AUDIO_PASSTHROUGH_CODECS as readonly unknown[]).includes(v);
const seconds = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

function parseAudioPassthrough(raw: unknown): AudioPassthrough {
  if (typeof raw !== "object" || raw === null) {
    return { mode: "off", codecs: [...AUDIO_PASSTHROUGH_CODECS] };
  }
  const obj = raw as Partial<Record<keyof AudioPassthrough, unknown>>;
  const mode: AudioPassthroughMode = isAudioPassthroughMode(obj.mode) ? obj.mode : "off";
  if (!Array.isArray(obj.codecs)) {
    return { mode, codecs: [...AUDIO_PASSTHROUGH_CODECS] };
  }
  const selected = new Set(obj.codecs.filter(isAudioPassthroughCodec));
  const codecs = AUDIO_PASSTHROUGH_CODECS.filter((c) => selected.has(c));
  return { mode, codecs };
}

function parsePrefs(raw: unknown): Prefs | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Partial<Record<keyof Prefs, unknown>>;
  const skips: Record<string, Skip> = {};
  if (typeof r.skips === "object" && r.skips !== null) {
    for (const [key, value] of Object.entries(r.skips as Record<string, unknown>)) {
      const v = (value ?? {}) as Partial<Record<keyof Skip, unknown>>;
      const skip = { intro: seconds(v.intro), outro: seconds(v.outro) };
      if (skip.intro > 0 || skip.outro > 0) skips[key] = skip;
    }
  }
  return {
    rate: typeof r.rate === "number" && (RATES as readonly number[]).includes(r.rate) ? r.rate : 1,
    resizeMode: isResizeMode(r.resizeMode) ? r.resizeMode : "fit",
    decoderMode: isDecoderMode(r.decoderMode) ? r.decoderMode : "auto",
    quality: isQuality(r.quality) ? r.quality : "auto",
    subtitleSize: isSubtitleSize(r.subtitleSize) ? r.subtitleSize : "normal",
    subtitleBox: r.subtitleBox === true,
    audioLang: isAudioLang(r.audioLang) ? r.audioLang : "auto",
    subtitleLang: isSubtitleLang(r.subtitleLang) ? r.subtitleLang : "auto",
    secondarySubtitleLang: isSecondarySubtitleLang(r.secondarySubtitleLang) ? r.secondarySubtitleLang : "off",
    audioNightMode: r.audioNightMode === true,
    audioPassthrough: parseAudioPassthrough(r.audioPassthrough),
    skips,
  };
}
