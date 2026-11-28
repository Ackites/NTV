import { persisted } from "./persist";
import { type MediaKey, showKeyOf } from "./snapshot";

/** The selectable speeds. */
export const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

/** The aspect: fit shows the whole picture, fill covers and crops and 16:9 / 4:3 show it whole in that ratio. */
export type ResizeMode = "fit" | "fill" | "16:9" | "4:3";

/** The selectable aspects and their names. */
export const RESIZE_MODES: { mode: ResizeMode; label: string }[] = [
  { mode: "fit", label: "适应" },
  { mode: "fill", label: "填充" },
  { mode: "16:9", label: "16:9" },
  { mode: "4:3", label: "4:3" },
];

/** One media's skipping settings (seconds): the intro jumps from the start to intro and the end credits move on with outro seconds left; 0 for no skip. */
export interface Skip {
  intro: number;
  outro: number;
}

interface Prefs {
  rate: number;
  resizeMode: ResizeMode;
  /** A media key (showKeyOf, shared by the seasons of a multi-season show since the intro and credits rarely change) → the skipping settings. */
  skips: Record<string, Skip>;
}

/** The skipping settings are remembered for this many media at most (dropping the earliest beyond). */
const MAX_SKIPS = 300;

const DEFAULTS: Prefs = { rate: 1, resizeMode: "fit", skips: {} };

const state = persisted<Prefs>("ntv.player.v1", DEFAULTS, parsePrefs);

export const playbackRate = () => state.get().rate;
export const resizeMode = () => state.get().resizeMode;

export function setPlaybackRate(rate: number) {
  state.update((p) => ({ ...p, rate }));
}

export function setResizeMode(mode: ResizeMode) {
  state.update((p) => ({ ...p, resizeMode: mode }));
}

/** This media's skipping settings; 0 and 0 when never set. */
export const skipOf = (m: MediaKey): Skip => state.get().skips[showKeyOf(m)] ?? { intro: 0, outro: 0 };

/** Changes this media's skipping settings, dropping the entry when both are 0. */
export function setSkip(m: MediaKey, next: Partial<Skip>) {
  state.update((p) => {
    const key = showKeyOf(m);
    const skip = { ...(p.skips[key] ?? { intro: 0, outro: 0 }), ...next };
    const rest = Object.entries(p.skips).filter(([k]) => k !== key);
    const kept = skip.intro > 0 || skip.outro > 0 ? [...rest, [key, skip] as const] : rest;
    return { ...p, skips: Object.fromEntries(kept.slice(-MAX_SKIPS)) };
  });
}

const isResizeMode = (v: unknown): v is ResizeMode => RESIZE_MODES.some((r) => r.mode === v);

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
    skips,
  };
}
