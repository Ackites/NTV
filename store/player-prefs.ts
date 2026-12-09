// The playback preferences: speed, aspect, quality and subtitle style (global) plus each media's intro and end credits skipping (recorded per media and shared by its episodes).
import { persisted } from "./persist";
import { type MediaKey, showKeyOf } from "./snapshot";
import { t } from "../lib/i18n";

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

const SCALE_BY_SIZE: Record<SubtitleSize, number> = {
  small: 0.8,
  normal: 1,
  large: 1.25,
  xlarge: 1.5,
};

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
  quality: Quality;
  subtitleSize: SubtitleSize;
  /** Subtitles use a translucent black background (a black outline otherwise). */
  subtitleBox: boolean;
  /** A media key (showKeyOf, shared by the seasons of a multi-season show since the intro and credits rarely change) → the skipping settings. */
  skips: Record<string, Skip>;
}

/** The skipping settings are remembered for this many media at most (dropping the earliest beyond). */
const MAX_SKIPS = 300;

const DEFAULTS: Prefs = { rate: 1, resizeMode: "fit", quality: "auto", subtitleSize: "normal", subtitleBox: false, skips: {} };

const state = persisted<Prefs>("ntv.player.v1", DEFAULTS, parsePrefs);

export const playbackRate = () => state.get().rate;
export const resizeMode = () => state.get().resizeMode;

export function setPlaybackRate(rate: number) {
  state.update((p) => (p.rate === rate ? p : { ...p, rate }));
}

export function setResizeMode(mode: ResizeMode) {
  state.update((p) => (p.resizeMode === mode ? p : { ...p, resizeMode: mode }));
}

export const quality = () => state.get().quality;
export function setQuality(next: Quality) {
  state.update((p) => (p.quality === next ? p : { ...p, quality: next }));
}

export const subtitleSize = () => state.get().subtitleSize;
export const subtitleBox = () => state.get().subtitleBox;
export function setSubtitleSize(size: SubtitleSize) {
  state.update((p) => (p.subtitleSize === size ? p : { ...p, subtitleSize: size }));
}
export function setSubtitleBox(box: boolean) {
  state.update((p) => (p.subtitleBox === box ? p : { ...p, subtitleBox: box }));
}

let styleCache: { size: SubtitleSize; box: boolean; style: { scale: number; box: boolean } } | null = null;

/** The subtitle style handed to the player: the font multiplier and whether the background is translucent (memoized object reference). */
export function subtitleStyle(): { scale: number; box: boolean } {
  const p = state.get();
  if (styleCache !== null && styleCache.size === p.subtitleSize && styleCache.box === p.subtitleBox) {
    return styleCache.style;
  }
  const style = { scale: SCALE_BY_SIZE[p.subtitleSize] ?? 1, box: p.subtitleBox };
  styleCache = { size: p.subtitleSize, box: p.subtitleBox, style };
  return style;
}

/** This media's skipping settings; shared frozen `{ intro: 0, outro: 0 }` when never set. */
export const skipOf = (m: MediaKey): Skip => state.get().skips[showKeyOf(m)] ?? NO_SKIP;

/** Changes this media's skipping settings, dropping the entry when both are 0 and keeping at most MAX_SKIPS in LRU insertion order. */
export function setSkip(m: MediaKey, next: Partial<Skip>) {
  const key = showKeyOf(m);
  state.update((p) => {
    const prev = p.skips[key] ?? NO_SKIP;
    const intro = next.intro ?? prev.intro;
    const outro = next.outro ?? prev.outro;
    if (intro === prev.intro && outro === prev.outro && (key in p.skips || (intro === 0 && outro === 0))) {
      return p;
    }
    const skips: Record<string, Skip> = { ...p.skips };
    delete skips[key];
    if (intro > 0 || outro > 0) {
      skips[key] = { intro, outro };
      const keys = Object.keys(skips);
      if (keys.length > MAX_SKIPS) {
        const overflow = keys.length - MAX_SKIPS;
        for (let i = 0; i < overflow; i++) delete skips[keys[i]];
      }
    }
    return { ...p, skips };
  });
}

const isResizeMode = (v: unknown): v is ResizeMode => v === "fit" || v === "fill" || v === "16:9" || v === "4:3";

const isQuality = (v: unknown): v is Quality =>
  v === "auto" || v === "highest" || (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 10_000);

const isSubtitleSize = (v: unknown): v is SubtitleSize => v === "small" || v === "normal" || v === "large" || v === "xlarge";

const seconds = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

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
    quality: isQuality(r.quality) ? r.quality : "auto",
    subtitleSize: isSubtitleSize(r.subtitleSize) ? r.subtitleSize : "normal",
    subtitleBox: r.subtitleBox === true,
    skips,
  };
}
