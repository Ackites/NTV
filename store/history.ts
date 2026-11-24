import type { PlayLine } from "ntv-native";
import { persisted } from "./persist";

export interface HistoryEntry {
  api: string;
  vodId: string;
  name: string;
  pic: string | null;
  lineName: string;
  episodeIndex: number;
  episodeName: string;
  /** The position seen and the total duration (seconds). */
  position: number;
  duration: number;
  updatedAt: number;
}

/** The most entries kept. */
const MAX_ENTRIES = 200;

/** Less than this many seconds left counts as watched. */
const FINISH_MARGIN = 15;

const state = persisted<HistoryEntry[]>("ntv.history.v1", [], parseEntries);

const same = (e: HistoryEntry, api: string, vodId: string) => e.api === api && e.vodId === vodId;

/** The whole history, most recent first. */
export const allHistory = () => state.get();

export const historyOf = (api: string, vodId: string) => state.get().find((e) => same(e, api, vodId)) ?? null;

export function recordHistory(entry: Omit<HistoryEntry, "updatedAt">) {
  state.update((list) =>
    [{ ...entry, updatedAt: Date.now() }, ...list.filter((e) => !same(e, entry.api, entry.vodId))].slice(0, MAX_ENTRIES),
  );
}

export function removeHistory(api: string, vodId: string) {
  state.update((list) => list.filter((e) => !same(e, api, vodId)));
}

export function clearHistory() {
  state.set([]);
}

/** Whether this episode is finished. */
export const isFinished = (e: HistoryEntry) => e.duration > 0 && e.position >= e.duration - FINISH_MARGIN;

export interface ResumeTarget {
  line: number;
  episode: number;
  /** Where playback starts (seconds), 0 for the beginning. */
  position: number;
}

/**
 * The resume position: the line found by name (the first playable one without a hit) and the episode by name (by index without one).
 * A finished episode resumes at the start of the next one and the last episode replays from its start. Null without a playable line.
 */
export function resumeTarget(lines: readonly PlayLine[], entry: HistoryEntry): ResumeTarget | null {
  let line = lines.findIndex((l) => l.playable && l.name === entry.lineName);
  if (line < 0) line = lines.findIndex((l) => l.playable);
  if (line < 0) return null;
  const episodes = lines[line].episodes;
  if (episodes.length === 0) return null;
  let episode = episodes.findIndex((e) => e.name === entry.episodeName);
  if (episode < 0) episode = Math.min(Math.max(entry.episodeIndex, 0), episodes.length - 1);
  if (!isFinished(entry)) return { line, episode, position: entry.position };
  return episode + 1 < episodes.length ? { line, episode: episode + 1, position: 0 } : { line, episode, position: 0 };
}

function isEntry(value: unknown): value is HistoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.api === "string" &&
    typeof v.vodId === "string" &&
    typeof v.name === "string" &&
    (typeof v.pic === "string" || v.pic === null) &&
    typeof v.lineName === "string" &&
    typeof v.episodeIndex === "number" &&
    typeof v.episodeName === "string" &&
    typeof v.position === "number" &&
    typeof v.duration === "number" &&
    typeof v.updatedAt === "number"
  );
}

/** Validates the stored data: not an array is dropped entirely and individually damaged entries are skipped. */
function parseEntries(raw: unknown): HistoryEntry[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(isEntry).slice(0, MAX_ENTRIES);
}
