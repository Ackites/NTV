// Stremio `meta` detail resolution and episode video mapping.
// Parses `stremio:<instanceId>` catalog keys and `<type>/<id>` item IDs, queries the originating
// addon first when it handles `meta`, and falls back across all enabled `meta` addons matching
// `(type, id)` (e.g., a catalog-only addon like Cyberflix falling back to Cinemeta for metadata).
import { untracked } from "nsh";
import {
  type MediaDetail,
  type Season,
  Stremio,
  type StremioMetaDetail,
  type StremioStream,
  type StremioVideo,
} from "ntv-native";
import {
  addonHandlesResource,
  formatStremioItemId,
  parseStremioItemId,
  stremioInstanceFromCatalog,
} from "./stremio-match";
import { addonByInstanceId, addonsForResource, type StremioAddonInstance } from "../store/stremio";

/** Wrapped Stremio `meta` response pairing NTV `MediaDetail` with episode video lookup maps. */
export interface StremioMediaDetailResult {
  detail: MediaDetail;
  stremioType: string;
  stremioId: string;
  addonInstanceId: string;
  addonName: string;
  defaultVideoId: string | null;
  videos: StremioVideo[];
  /** Lookup map keyed by `${season}:${episode}` for numeric season/episode videos. */
  videoBySeasonEpisode: Map<string, StremioVideo>;
  /** Lookup map keyed by exact `video.id`. */
  videoById: Map<string, StremioVideo>;
  /** Inline streams embedded directly in `meta.videos[].streams`, keyed by `video.id`. */
  inlineStreamsByVideoId: Map<string, StremioStream[]>;
  /** Full normalized `StremioMetaDetail` returned by the native client. */
  meta: StremioMetaDetail;
}

const YEAR_RE = /\b(18[89]\d|19\d\d|20\d\d|2100)\b/;

let nextCancelSeq = 1;

/** Allocates a unique string cancellation token for `Stremio.*` native calls. */
export function nextStremioToken(prefix = "stremio"): string {
  const id = nextCancelSeq;
  nextCancelSeq = nextCancelSeq >= 0x7fffffff ? 1 : nextCancelSeq + 1;
  return `${prefix}:${id}`;
}

/**
 * Binds an optional `AbortSignal` to a scope that issues unique per-request `Stremio.cancel` tokens.
 * Because Rust's `Stremio` cancel registry maps one active token string to one in-flight call,
 * every concurrent call in a fan-out must receive its own token from `nextToken()`.
 */
export function createStremioCancelScope(signal?: AbortSignal | null, prefix = "stremio") {
  const tokens: string[] = [];
  let aborted = signal?.aborted === true;

  const cancelAll = () => {
    aborted = true;
    for (const tok of tokens) Stremio.cancel(tok);
  };

  if (signal && !aborted) {
    signal.addEventListener("abort", cancelAll, { once: true });
  }

  return {
    isAborted: () => aborted || signal?.aborted === true,
    nextToken: (explicitToken?: string): string | undefined => {
      if (explicitToken && !signal) return explicitToken;
      if (!signal) return undefined;
      const tok = nextStremioToken(prefix);
      tokens.push(tok);
      if (aborted || signal.aborted) Stremio.cancel(tok);
      return tok;
    },
    dispose: () => {
      if (signal) signal.removeEventListener("abort", cancelAll);
    },
  };
}

/** Canonical lookup key for `(season, episode)` in `StremioMediaDetailResult.videoBySeasonEpisode`. */
export function seasonEpisodeKey(season: number, episode: number): string {
  return `${season}:${episode}`;
}

function extractYear(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = YEAR_RE.exec(raw);
  return match ? match[1] : null;
}

/**
 * Derives sorted NTV `Season[]` (season > 0) from Stremio `videos[]` when the native mapper did
 * not already produce seasons (for example, custom Stremio types outside `series`/`tv`/`anime`).
 */
export function seasonsFromVideos(videos: readonly StremioVideo[]): Season[] {
  const bySeason = new Map<number, { count: number; year: string | null }>();
  for (const video of videos) {
    if (video.season == null || !Number.isInteger(video.season) || video.season <= 0) continue;
    let entry = bySeason.get(video.season);
    if (!entry) {
      entry = { count: 0, year: null };
      bySeason.set(video.season, entry);
    }
    entry.count += 1;
    const y = extractYear(video.released);
    if (y && (!entry.year || y < entry.year)) entry.year = y;
  }
  return Array.from(bySeason.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(0, 100)
    .map(([number, info]) => ({
      number,
      title: null,
      year: info.year,
      episodeCount: info.count,
      poster: null,
    }));
}

/** Wraps a normalized `StremioMetaDetail` and its serving addon into a `StremioMediaDetailResult`. */
export function buildStremioMediaDetailResult(
  meta: StremioMetaDetail,
  addon: Pick<StremioAddonInstance, "instanceId" | "manifest">,
): StremioMediaDetailResult {
  const videos = meta.videos ?? [];
  const videoBySeasonEpisode = new Map<string, StremioVideo>();
  const videoById = new Map<string, StremioVideo>();
  const inlineStreamsByVideoId = new Map<string, StremioStream[]>();

  for (const video of videos) {
    if (!video.id) continue;
    if (!videoById.has(video.id)) videoById.set(video.id, video);
    if (video.season != null && video.episode != null) {
      const key = seasonEpisodeKey(video.season, video.episode);
      if (!videoBySeasonEpisode.has(key)) videoBySeasonEpisode.set(key, video);
    }
    if (video.streams && video.streams.length > 0) {
      inlineStreamsByVideoId.set(video.id, video.streams);
    }
  }

  const seasons = meta.detail.seasons.length > 0 ? meta.detail.seasons : seasonsFromVideos(videos);
  const canonicalItemId = formatStremioItemId(meta.type, meta.id);
  const detail: MediaDetail = {
    ...meta.detail,
    media:
      meta.detail.media.id === canonicalItemId
        ? meta.detail.media
        : { ...meta.detail.media, id: canonicalItemId },
    seasons,
    episodeCount: meta.detail.episodeCount ?? (videos.length > 0 ? videos.length : null),
  };

  return {
    detail,
    stremioType: meta.type,
    stremioId: meta.id,
    addonInstanceId: addon.instanceId,
    addonName: addon.manifest.name,
    defaultVideoId: meta.defaultVideoId ?? null,
    videos,
    videoBySeasonEpisode,
    videoById,
    inlineStreamsByVideoId,
    meta,
  };
}

/** Compares two Stremio videos in ascending `(season, episode)` order while preserving original order on ties. */
function sortVideosForPlayback(videos: readonly StremioVideo[]): StremioVideo[] {
  const hasNumbering = videos.some((v) => v.season != null || v.episode != null);
  if (!hasNumbering) return videos.slice();
  return videos
    .map((video, index) => ({ video, index }))
    .sort((a, b) => {
      const sa = a.video.season ?? Number.MAX_SAFE_INTEGER;
      const sb = b.video.season ?? Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      const ea = a.video.episode ?? Number.MAX_SAFE_INTEGER;
      const eb = b.video.episode ?? Number.MAX_SAFE_INTEGER;
      if (ea !== eb) return ea - eb;
      return a.index - b.index;
    })
    .map((entry) => entry.video);
}

/**
 * Returns the episode videos belonging to `seasonNumber` (sorted ascending by episode number).
 * When `seasonNumber` is null (single-season series or unnumbered videos), prefers positive-season
 * episodes when present (excluding season 0 specials unless only specials/unnumbered videos exist).
 */
export function videosForSeason(result: StremioMediaDetailResult, seasonNumber: number | null): StremioVideo[] {
  if (result.videos.length === 0) return [];
  if (seasonNumber !== null) {
    const matched = result.videos.filter((v) => v.season === seasonNumber);
    return sortVideosForPlayback(matched);
  }
  const positiveSeasons = result.videos.filter((v) => v.season != null && v.season > 0);
  if (positiveSeasons.length > 0) {
    return sortVideosForPlayback(positiveSeasons);
  }
  return sortVideosForPlayback(result.videos);
}

/**
 * Finds the next chronological video after `currentVideoId` (or `(season, episode)`) inside `meta.videos`.
 * Skips season 0 specials when advancing from a regular season (`season >= 1`).
 */
export function nextVideoInMeta(
  result: StremioMediaDetailResult,
  currentVideoId: string,
  season?: number | null,
  episode?: number | null,
): StremioVideo | null {
  if (result.videos.length === 0) return null;
  const current =
    result.videoById.get(currentVideoId) ??
    (season != null && episode != null ? result.videoBySeasonEpisode.get(seasonEpisodeKey(season, episode)) : undefined);
  const regularOnly = (current?.season ?? season ?? 0) > 0;
  const pool = regularOnly
    ? result.videos.filter((v) => v.season == null || v.season > 0)
    : result.videos;
  const ordered = sortVideosForPlayback(pool);
  const idx = ordered.findIndex(
    (v) => v.id === currentVideoId || (current !== undefined && v.id === current.id),
  );
  if (idx >= 0 && idx + 1 < ordered.length) return ordered[idx + 1];
  return null;
}

/** Compact display label for a Stremio video chip (e.g. `E1 · Pilot` or the video title). */
export function formatStremioVideoLabel(video: StremioVideo, index?: number): string {
  const title = video.title.trim();
  const ep = video.episode;
  if (ep != null && Number.isInteger(ep)) {
    const prefix = `E${ep}`;
    if (!title || title.toLowerCase() === `episode ${ep}` || title === String(ep)) {
      return prefix;
    }
    return `${prefix} · ${title}`;
  }
  if (title) return title;
  return index != null ? `E${index + 1}` : video.id;
}

/**
 * Resolves Stremio `meta` detail for `(catalog, itemId)`.
 *
 * 1. Parses `catalog = stremio:<instanceId>` and `itemId = <type>/<id>`.
 * 2. Tries the originating addon first if it is enabled and declares `meta` for `(type, id)`.
 * 3. Falls back across all enabled `meta` addons matching `(type, id)` in user priority order.
 */
export async function fetchStremioMediaDetail(
  catalog: string,
  itemId: string,
  token?: string,
  signal?: AbortSignal,
): Promise<StremioMediaDetailResult | null> {
  const originInstanceId = stremioInstanceFromCatalog(catalog);
  const parsed = parseStremioItemId(itemId);
  if (!originInstanceId || !parsed) return null;

  const candidates: StremioAddonInstance[] = [];
  const seen = new Set<string>();

  const origin = untracked(() => addonByInstanceId(originInstanceId));
  if (origin && origin.enabled && addonHandlesResource(origin.manifest, "meta", parsed.type, parsed.id)) {
    candidates.push(origin);
    seen.add(origin.instanceId);
  }

  for (const addon of untracked(() => addonsForResource("meta", parsed.type, parsed.id))) {
    if (!seen.has(addon.instanceId)) {
      seen.add(addon.instanceId);
      candidates.push(addon);
    }
  }

  if (candidates.length === 0) return null;

  const scope = createStremioCancelScope(signal, "stremio-meta");
  let firstError: unknown = null;
  let sawNull = false;

  try {
    for (const addon of candidates) {
      if (scope.isAborted()) throw new Error("Cancelled");
      const reqToken = scope.nextToken(candidates.length === 1 ? token : undefined);
      try {
        const meta = await Stremio.fetchMeta(
          { transportUrl: addon.transportUrl, type: parsed.type, id: parsed.id },
          reqToken,
        );
        if (meta) return buildStremioMediaDetailResult(meta, addon);
        sawNull = true;
      } catch (err) {
        if (scope.isAborted()) throw err;
        firstError ??= err;
      }
    }
  } finally {
    scope.dispose();
  }

  if (sawNull || !firstError) return null;
  throw firstError;
}
