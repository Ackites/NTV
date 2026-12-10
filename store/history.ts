// The playback history: one entry per media (media library plugin + entry) recording the playback source film used, the line, the episode and the position seen, most recent first and persisted on the device.
// A different source keeps the same entry: resuming finds the line by name and the episode by name or index on the new source.
// A multi-season show gets one entry recording the season last watched (the snapshot carrying the season number), which the detail page opens, and the other seasons have no resume position.
import { computed, untracked } from "nsh";
import type { PlayLine } from "ntv-native";
import { t } from "../lib/i18n";
import { firstPlayableLine, lineCanPlay } from "../lib/playability";
import { formatDuration } from "../lib/time";
import { persisted } from "./persist";
import { isSnapshot, type MediaKey, type MediaSnapshot, sameShow, showKeyOf } from "./snapshot";

export interface HistoryEntry {
  media: MediaSnapshot;
  /** The playback source instance and film id used. */
  instance: string;
  itemId: string;
  /** The line name, since the order a source gives its lines in may change and the line is found by name. */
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

const state = persisted<HistoryEntry[]>("ntv.history.v3", [], parseEntries);

/** Memoized O(1) lookup index keyed by `showKeyOf(entry.media)`. */
const indexByShow = computed(() => {
  const byShow = new Map<string, HistoryEntry>();
  for (const e of state.get()) {
    const key = showKeyOf(e.media);
    if (!byShow.has(key)) byShow.set(key, e);
  }
  return byShow;
});

/** Whether any playback history exists (equality-deduplicated so periodic playback ticks do not re-notify). */
export const hasHistory = computed(() => state.get().length > 0);
/** Number of history entries (equality-deduplicated so progress updates do not re-notify). */
export const historyCount = computed(() => state.get().length);
/** The whole history, most recent first. */
export const allHistory = () => state.get();

/** One media's history in O(1) (this season of a multi-season show); null without one. */
export function historyOf(m: MediaKey): HistoryEntry | null {
  const entry = indexByShow().get(showKeyOf(m));
  return entry && (entry.media.season ?? null) === (m.season ?? null) ? entry : null;
}

/** The season of a show last watched in O(1); null when never watched or without seasons. */
export const lastSeasonOf = (m: MediaKey): number | null => indexByShow().get(showKeyOf(m))?.media.season ?? null;

/** Records (or updates) a media's progress and moves it to the front (replacing the show's earlier entry for a multi-season show). */
export function recordHistory(entry: Omit<HistoryEntry, "updatedAt">) {
  const fresh: HistoryEntry = { ...entry, updatedAt: Date.now() };
  state.update((list) => {
    // Fast path during active playback: the current show is already at index 0.
    if (list.length > 0 && sameShow(list[0].media, entry.media)) {
      const next = list.slice();
      next[0] = fresh;
      return next;
    }
    const next: HistoryEntry[] = [fresh];
    for (let i = 0; i < list.length && next.length < MAX_ENTRIES; i++) {
      if (!sameShow(list[i].media, entry.media)) next.push(list[i]);
    }
    return next;
  });
}

export function removeHistory(m: MediaKey) {
  if (!untracked(indexByShow).has(showKeyOf(m))) return;
  state.update((list) => list.filter((e) => !sameShow(e.media, m)));
}

export const clearHistory = () => state.set([]);

/** Whether this episode is finished. */
const isFinished = (e: HistoryEntry) => e.duration > 0 && e.position >= e.duration - FINISH_MARGIN;

/** The share of this episode seen (0 to 1), 0 while the duration is unknown. */
export const progressOf = (e: HistoryEntry) => (e.duration > 0 ? Math.min(1, e.position / e.duration) : 0);

/** The card's caption: the episode with the time left, or the episode marked watched once finished. */
export function progressCaption(e: HistoryEntry): string {
  if (isFinished(e)) return t("history.finished", { episode: e.episodeName });
  return e.duration > 0 ? t("history.remaining", { episode: e.episodeName, time: formatDuration(e.duration - e.position) }) : e.episodeName;
}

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
  let line = lines.findIndex((l) => lineCanPlay(l) && l.name === entry.lineName);
  if (line < 0) line = firstPlayableLine(lines);
  if (line < 0) return null;
  const episodes = lines[line].episodes;
  if (episodes.length === 0) return null;
  let episode = episodes.findIndex((e) => e.name === entry.episodeName);
  if (episode < 0) episode = Math.min(Math.max(entry.episodeIndex, 0), episodes.length - 1);
  if (!isFinished(entry)) return { line, episode, position: entry.position };
  return { line, episode: episode + 1 < episodes.length ? episode + 1 : episode, position: 0 };
}

function isEntry(value: unknown): value is HistoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isSnapshot(v.media) &&
    typeof v.instance === "string" &&
    typeof v.itemId === "string" &&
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
  return Array.isArray(raw) ? raw.filter(isEntry).slice(0, MAX_ENTRIES) : null;
}
