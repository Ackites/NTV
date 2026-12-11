// Opens an unscraped / non-media library tile or entry:
// fetches `Sources.detail(active.ref, entry.itemId)`:
// - if there is exactly 1 playable line containing 1 playable episode -> launches straight into `Player`
//   under `catalog: source:<instanceId>`, `id: entry.itemId` (resuming from saved history if any);
// - otherwise (multiple episodes/lines, unplayable/empty, unavailable source, or detail fetch error) ->
//   pushes the lightweight non-catalog `MediaDetail` route (`{ name: "media", catalog: source:<instanceId>, ... }`).
import { untracked } from "nsh";
import { type SourceDetail, Sources } from "ntv-native";
import { nav } from "../../nav";
import { historyOf, resumeTarget } from "../../store/history";
import { activate, instanceById } from "../../store/instances";
import type { LibraryEntry } from "../../store/library-index";
import type { MediaSnapshot } from "../../store/snapshot";
import { cancellable } from "../cancel";
import { sourceCatalogKey } from "../non-catalog";
import { canPlay, lineCanPlay } from "../playability";
import type { WallTile } from "./wall";

export interface OpenUnscrapedOptions {
  /** Optional cover/poster override (e.g. an `ntv-cover://` URI resolved by the Library wall). */
  poster?: string | null;
  /** Optional abort signal cancelling the `Sources.detail` call and suppressing navigation if aborted. */
  signal?: AbortSignal;
}

export type OpenUnscrapedResult =
  | { action: "player" }
  | { action: "media"; error?: unknown }
  | { action: "aborted" };

/**
 * Reports whether `detail` has exactly 1 playable line with 1 playable episode suitable for direct launch
 * into `Player`, returning the target `(line, episode)` indices or `null` when `MediaDetail` should open.
 */
export function singlePlayableTarget(detail: SourceDetail | null | undefined): { line: number; episode: number } | null {
  if (!detail) return null;
  let targetLine = -1;
  for (let i = 0; i < detail.lines.length; i++) {
    if (!lineCanPlay(detail.lines[i])) continue;
    if (targetLine !== -1) return null;
    targetLine = i;
  }
  if (targetLine < 0) return null;
  const episodes = detail.lines[targetLine].episodes;
  if (episodes.length !== 1 || !canPlay(episodes[0])) return null;
  return { line: targetLine, episode: 0 };
}

/**
 * Opens an unscraped `LibraryEntry` by probing `Sources.detail`:
 * launches straight into `Player` for single-line single-episode items, or opens non-catalog `MediaDetail` otherwise.
 */
export async function openUnscrapedEntry(
  entry: LibraryEntry,
  options: OpenUnscrapedOptions = {},
): Promise<OpenUnscrapedResult> {
  const { signal } = options;
  if (signal?.aborted) return { action: "aborted" };

  const catalog = sourceCatalogKey(entry.instance);
  const id = entry.itemId;
  const initialPoster = options.poster !== undefined ? options.poster : entry.poster;

  const saved = untracked(() => instanceById(entry.instance));
  const active = saved ? untracked(() => activate(saved)) : null;
  if (!active) {
    nav.push({
      name: "media",
      catalog,
      id,
      title: entry.title,
      poster: initialPoster ?? null,
      backdrop: null,
      season: null,
    });
    return { action: "media" };
  }

  let detail: SourceDetail | null = null;
  let fetchError: unknown;
  try {
    detail = await Sources.detail(signal ? cancellable(active.ref, signal) : active.ref, entry.itemId);
  } catch (err) {
    fetchError = err;
  }

  if (signal?.aborted) return { action: "aborted" };

  const title = detail?.item.title?.trim() || entry.title;
  const poster = initialPoster ?? detail?.item.poster ?? null;
  const target = singlePlayableTarget(detail);

  if (detail && target) {
    const prev = untracked(() => historyOf({ catalog, id }));
    const resume = prev ? resumeTarget(detail.lines, prev) : null;
    const start = resume && resume.line === target.line && resume.episode === target.episode ? resume.position : 0;
    const snapshot: MediaSnapshot = {
      catalog,
      id,
      title,
      poster,
      backdrop: null,
      year: entry.year ?? detail.item.year ?? null,
      rating: null,
    };
    nav.push({
      name: "player",
      media: snapshot,
      instance: entry.instance,
      itemId: entry.itemId,
      lines: detail.lines,
      line: target.line,
      episode: target.episode,
      start,
    });
    return { action: "player" };
  }

  nav.push({
    name: "media",
    catalog,
    id,
    title,
    poster,
    backdrop: null,
    season: null,
  });
  return fetchError !== undefined ? { action: "media", error: fetchError } : { action: "media" };
}

/** Convenience wrapper opening an unscraped `WallTile` (defaulting to its first entry and resolved poster). */
export function openUnscrapedTile(
  tile: WallTile,
  entry: LibraryEntry = tile.entries[0],
  options: OpenUnscrapedOptions = {},
): Promise<OpenUnscrapedResult> {
  return openUnscrapedEntry(entry, {
    ...options,
    poster: options.poster !== undefined ? options.poster : tile.poster,
  });
}
