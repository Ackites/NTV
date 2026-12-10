// Stremio playback domain service: target ID resolution across Stremio/TMDB/Douban catalogs,
// concurrent progressive stream fan-out with per-addon deduplication and inline stream merging,
// unified stream launching (direct URL, embedded/external P2P BitTorrent, YouTube, external URL),
// and `bingeGroup` auto-next episode resolution.
import { openUrl, untracked } from "nsh";
import {
  type Episode,
  type MediaDetail,
  type PlayLine,
  Stremio,
  type StremioStream,
  type StremioSubtitle,
} from "ntv-native";
import type { PlayMedia } from "ntv-player";
import { Torrent } from "ntv-torrent";
import { nav, type Route, type StremioPlayerContext } from "../nav";
import { imdbBridgeKey, resolveCachedImdbId } from "../store/imdb-cache";
import { pluginById } from "../store/plugins";
import { settingsOf } from "../store/settings";
import type { MediaSnapshot } from "../store/snapshot";
import { addonByInstanceId, enabledStremioAddons, type StremioAddonInstance } from "../store/stremio";
import {
  activeTorrentHandle,
  applyTorrentConfig,
  setActiveTorrentHandle,
  stopActiveTorrent,
  torrentSettings,
} from "../store/torrent";
import { errorMessage } from "./error";
import { t } from "./i18n";
import type { MatchTarget } from "./match/target";
import {
  addonHandlesResource,
  buildStremioVideoId,
  isStremioCatalog,
  parseStremioItemId,
  stremioInstanceFromCatalog,
} from "./stremio-match";
import {
  createStremioCancelScope,
  seasonEpisodeKey,
  type StremioMediaDetailResult,
} from "./stremio-meta";

/** One candidate `(type, videoId)` pair offered to Stremio stream addons. */
export interface StremioCandidateId {
  type: string;
  videoId: string;
}

/** Resolved Stremio stream query target across Stremio, TMDB, or Douban catalog items. */
export interface StremioTarget {
  type: string;
  videoId: string;
  showId: string;
  season: number | null;
  episode: number | null;
  /** Candidate `(type, videoId)` pairs in priority order (e.g. IMDb `tt...` + `tmdb:...`). */
  candidates: StremioCandidateId[];
  /** Inline streams embedded in `meta.videos[].streams` for this video, when present. */
  inlineStreams?: StremioStream[];
  /** Originating addon metadata for inline streams. */
  inlineAddon?: { instanceId: string; name: string; logo: string | null } | null;
}

/** Progressive per-addon stream query result delivered to `StreamPicker`. */
export interface AddonStreamGroup {
  addonInstanceId: string;
  addonName: string;
  addonLogo: string | null;
  streams: StremioStream[];
  error: string | null;
  /** True when streams came directly from `meta.videos[].streams`. */
  inline?: boolean;
}

/** Extra stream metadata not represented on `Episode` (kept in a bounded session map for `Player.tsx`). */
export interface StremioStreamExtras {
  responseHeaders?: Record<string, string> | null;
  inlineSubtitles?: StremioSubtitle[];
}

export type StreamLaunchResult =
  | { action: "player"; route: Extract<Route, { name: "player" }>; playMedia: PlayMedia }
  | { action: "external"; url: string }
  | { action: "error"; message: string };

export interface LaunchStremioStreamOptions {
  stream: StremioStream & { subtitles?: StremioSubtitle[] };
  addon?: Pick<StremioAddonInstance, "instanceId"> & { manifest?: { name: string }; name?: string } | null;
  target: Pick<StremioTarget, "type" | "videoId" | "showId" | "season" | "episode">;
  media: MediaSnapshot;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
  start?: number;
  /** Navigation action after preparing a playable stream (`"push"` by default; `"none"` for in-player switching). */
  navigate?: "push" | "replace" | "none";
  /** Optional cancellation token forwarded to `Torrent.startStream`. */
  token?: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const PLAYABLE_SCHEMES = new Set(["http:", "https:", "rtmp:", "rtsp:", "rtsps:", "ftp:", "ftps:"]);
const STREAM_EXTRAS_MAX = 32;
const streamExtrasMap = new Map<string, StremioStreamExtras>();

/** Remembers optional `responseHeaders` / inline subtitles for a stream key until consumed by `Player.tsx`. */
export function registerStremioStreamExtras(key: string, extras: StremioStreamExtras): void {
  if (!key) return;
  if (!extras.responseHeaders && (!extras.inlineSubtitles || extras.inlineSubtitles.length === 0)) return;
  if (streamExtrasMap.size >= STREAM_EXTRAS_MAX) {
    const oldest = streamExtrasMap.keys().next().value;
    if (oldest !== undefined) streamExtrasMap.delete(oldest);
  }
  streamExtrasMap.set(key, extras);
}

/** Reads registered extra stream metadata (response headers, inline subtitles) for `key`, if any. */
export function getStremioStreamExtras(key: string | null | undefined): StremioStreamExtras | null {
  if (!key) return null;
  return streamExtrasMap.get(key) ?? null;
}

/** Reports whether a Stremio stream type should be treated as a live broadcast. */
export function isLiveStremioType(type: string): boolean {
  const lower = type.trim().toLowerCase();
  return lower === "tv" || lower === "channel";
}

/** Reports whether `stream` can be played inside NTV's built-in player. */
export function isInAppPlayableStream(stream: StremioStream): boolean {
  return (
    (stream.kind === "url" && !!stream.url?.trim()) ||
    (stream.kind === "torrent" && !!stream.infoHash?.trim())
  );
}

/** Stable identity key for highlighting the active stream across `StreamPicker` refreshes. */
export function stremioStreamIdentity(addonInstanceId: string, stream: StremioStream): string {
  const payload =
    stream.kind === "url"
      ? (stream.url ?? "")
      : stream.kind === "torrent"
        ? `${stream.infoHash ?? ""}:${stream.fileIdx ?? ""}`
        : stream.kind === "youtube"
          ? (stream.ytId ?? "")
          : stream.kind === "external"
            ? (stream.externalUrl ?? "")
            : `${stream.unsupportedReason ?? "empty"}:${stream.name ?? ""}:${stream.title ?? ""}`;
  return `${addonInstanceId}|${stream.kind}|${payload}`;
}

/** Formats a single-line human-readable stream label for the player header. */
export function formatStreamSummary(stream: StremioStream): string | null {
  const parts = [stream.name, stream.title]
    .map((s) => s?.replace(/\s+/g, " ").trim() ?? "")
    .filter(Boolean);
  if (parts.length === 0) return null;
  return parts.join(" · ");
}

function isStremioMetaResult(value: unknown): value is StremioMediaDetailResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "stremioType" in value &&
    "stremioId" in value &&
    "videos" in value &&
    "detail" in value
  );
}

function isMediaDetail(value: unknown): value is MediaDetail {
  return typeof value === "object" && value !== null && "media" in value && "ids" in value;
}

function isMatchTarget(value: unknown): value is MatchTarget {
  return typeof value === "object" && value !== null && "title" in value && "ids" in value && !("media" in value);
}

function pushCandidate(list: StremioCandidateId[], seen: Set<string>, type: string, videoId: string): void {
  const trimmedType = type.trim();
  const trimmedId = videoId.trim();
  if (!trimmedType || !trimmedId) return;
  const key = `${trimmedType}|${trimmedId}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ type: trimmedType, videoId: trimmedId });
}

function configuredTmdbToken(): string | null {
  return untracked(() => {
    const tmdb = pluginById("tmdb");
    if (!tmdb) return null;
    const token = settingsOf(tmdb).TMDB_TOKEN?.trim();
    return token || null;
  });
}

function extractNumericSuffix(id: string): string | null {
  const slash = id.indexOf("/");
  const tail = slash >= 0 ? id.slice(slash + 1) : id;
  return /^\d+$/.test(tail) ? tail : null;
}

function validateHttpExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function validatePlayableStreamUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!PLAYABLE_SCHEMES.has(parsed.protocol.toLowerCase())) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function formatEpisodeLabel(
  season: number | null | undefined,
  episode: number | null | undefined,
  episodeTitle: string | null | undefined,
  fallbackTitle: string,
): string {
  const cleanTitle = episodeTitle?.trim();
  if (season != null && episode != null && Number.isInteger(season) && Number.isInteger(episode)) {
    const code = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
    return cleanTitle && cleanTitle !== code ? `${code} · ${cleanTitle}` : code;
  }
  if (episode != null && Number.isInteger(episode)) {
    const code = `E${episode}`;
    return cleanTitle && cleanTitle !== code ? `${code} · ${cleanTitle}` : code;
  }
  return cleanTitle || fallbackTitle;
}

/**
 * Resolves a catalog item (Stremio, TMDB, or Douban) into a `StremioTarget` carrying the canonical
 * `(type, videoId)` plus every matching candidate ID for Stremio `stream` addon fan-out.
 *
 * - Stremio catalog items use exact `(stremioType, videoIdOverride ?? matchedVideo.id ?? defaultVideoId ?? stremioId)`.
 * - TMDB items preserve `detail.ids.imdb` (and `MatchTarget.showIds.imdb`) AND `tmdb:<id>` so both
 *   IMDb-prefixed and TMDB-prefixed stream addons match concurrently.
 * - Douban items (or other NTV catalogs lacking IMDb/TMDB IDs) resolve via `resolveCachedImdbId`.
 */
export async function resolveStremioTarget(
  catalog: string,
  id: string,
  detail: StremioMediaDetailResult | MediaDetail | MatchTarget | null | undefined,
  season?: number | null,
  episode?: number | null,
  videoIdOverride?: string | null,
  token?: string,
): Promise<StremioTarget | null> {
  const candidates: StremioCandidateId[] = [];
  const seen = new Set<string>();
  const override = videoIdOverride?.trim() || null;

  // 1. Stremio catalog items: exact Stremio type, videoId, and optional inline video streams.
  if (isStremioCatalog(catalog)) {
    const stremioMeta = isStremioMetaResult(detail) ? detail : null;
    const parsed = parseStremioItemId(id);
    const stremioType = stremioMeta?.stremioType ?? parsed?.type ?? null;
    const stremioId = stremioMeta?.stremioId ?? parsed?.id ?? null;
    if (!stremioType || !stremioId) return null;

    const matchedVideo =
      (override ? stremioMeta?.videoById.get(override) : undefined) ??
      (season != null && episode != null
        ? stremioMeta?.videoBySeasonEpisode.get(seasonEpisodeKey(season, episode))
        : undefined) ??
      (stremioMeta?.defaultVideoId ? stremioMeta.videoById.get(stremioMeta.defaultVideoId) : undefined);

    const effSeason = matchedVideo?.season ?? season ?? null;
    const effEpisode = matchedVideo?.episode ?? episode ?? null;

    const primaryVideoId =
      override ??
      matchedVideo?.id ??
      (effSeason != null && effEpisode != null
        ? buildStremioVideoId(stremioId, effSeason, effEpisode)
        : (stremioMeta?.defaultVideoId ?? stremioId));

    pushCandidate(candidates, seen, stremioType, primaryVideoId);

    // Also include IMDb candidate when Stremio item ID uses another prefix (e.g. kitsu:/tmdb:) and detail carries imdb.
    const imdbId = stremioMeta?.detail.ids.imdb?.trim();
    if (imdbId) {
      pushCandidate(
        candidates,
        seen,
        stremioType,
        effSeason != null && effEpisode != null ? buildStremioVideoId(imdbId, effSeason, effEpisode) : imdbId,
      );
    }

    const inlineStreams =
      stremioMeta?.inlineStreamsByVideoId.get(primaryVideoId) ??
      (matchedVideo?.streams.length ? matchedVideo.streams : undefined);

    const originInstanceId = stremioMeta?.addonInstanceId ?? stremioInstanceFromCatalog(catalog);
    const originAddon = originInstanceId ? untracked(() => addonByInstanceId(originInstanceId)) : null;

    return {
      type: stremioType,
      videoId: candidates[0].videoId,
      showId: stremioId,
      season: effSeason,
      episode: effEpisode,
      candidates,
      ...(inlineStreams && inlineStreams.length > 0 ? { inlineStreams } : {}),
      inlineAddon: originInstanceId
        ? {
            instanceId: originInstanceId,
            name: stremioMeta?.addonName ?? originAddon?.manifest.name ?? t("stremio.streams"),
            logo: originAddon?.manifest.logo ?? null,
          }
        : null,
    };
  }

  // 2. NTV catalog items (TMDB, Douban, third-party NTV catalog plugins).
  let ids: Record<string, string> = {};
  let kind: "movie" | "tv" | null = null;
  let title = "";
  let originalTitle: string | null = null;
  let aliases: string[] = [];
  let year: string | null = null;

  if (isStremioMetaResult(detail)) {
    ids = detail.detail.ids;
    kind = detail.detail.media.kind;
    title = detail.detail.media.title;
    originalTitle = detail.detail.media.originalTitle ?? null;
    aliases = detail.detail.aliases;
    year = detail.detail.media.year ?? null;
  } else if (isMediaDetail(detail)) {
    ids = detail.ids;
    kind = detail.media.kind;
    title = detail.media.title;
    originalTitle = detail.media.originalTitle ?? null;
    aliases = detail.aliases;
    year = detail.media.year ?? null;
  } else if (isMatchTarget(detail)) {
    ids = detail.showIds && Object.keys(detail.showIds).length > 0 ? detail.showIds : detail.ids;
    kind = detail.kind;
    title = detail.title;
    originalTitle = detail.originalTitle;
    aliases = detail.aliases;
    year = detail.year;
  }

  if (!kind) {
    kind = id.startsWith("tv/") ? "tv" : "movie";
  }
  const stremioType = kind === "tv" ? "series" : "movie";
  const epSeason = stremioType === "series" ? (season ?? null) : null;
  const epEpisode = stremioType === "series" ? (episode ?? null) : null;

  if (override) {
    pushCandidate(candidates, seen, stremioType, override);
  }

  let imdbId = ids.imdb?.trim() || null;
  const tmdbId = ids.tmdb?.trim() || (catalog === "tmdb" ? extractNumericSuffix(id) : null);
  const tvdbId = ids.tvdb?.trim() || null;

  // Resolve Douban (or any non-Stremio catalog lacking IMDb/TMDB IDs) through the cached IMDb bridge.
  if (!imdbId && title.trim() && (catalog === "douban" || !tmdbId)) {
    imdbId = await resolveCachedImdbId(
      imdbBridgeKey(catalog, id),
      {
        title: title.trim(),
        originalTitle,
        aliases,
        year,
        kind,
        tmdbToken: configuredTmdbToken(),
      },
      token,
    );
  }

  if (imdbId) {
    pushCandidate(candidates, seen, stremioType, buildStremioVideoId(imdbId, epSeason, epEpisode));
  }
  if (tmdbId) {
    pushCandidate(candidates, seen, stremioType, buildStremioVideoId(`tmdb:${tmdbId}`, epSeason, epEpisode));
  }
  if (tvdbId) {
    pushCandidate(candidates, seen, stremioType, buildStremioVideoId(`tvdb:${tvdbId}`, epSeason, epEpisode));
  }

  if (candidates.length === 0) return null;

  const showId = imdbId ?? (tmdbId ? `tmdb:${tmdbId}` : tvdbId ? `tvdb:${tvdbId}` : candidates[0].videoId);

  return {
    type: stremioType,
    videoId: candidates[0].videoId,
    showId,
    season: epSeason,
    episode: epEpisode,
    candidates,
  };
}

function dedupStreams(addonInstanceId: string, streams: readonly StremioStream[]): StremioStream[] {
  const seen = new Set<string>();
  const out: StremioStream[] = [];
  for (const s of streams) {
    const key = stremioStreamIdentity(addonInstanceId, s);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/**
 * Queries all enabled Stremio `stream` addons matching any candidate in `targets` concurrently
 * via `Promise.allSettled`, deduplicating to at most one query per addon and delivering each
 * addon's settled result incrementally via `onAddonResult`. Also merges inline `video.streams`
 * from `meta` when present.
 */
export async function queryStremioStreams(
  targets: StremioTarget | readonly StremioCandidateId[] | null,
  onAddonResult?: (group: AddonStreamGroup) => void,
  token?: string,
  signal?: AbortSignal,
): Promise<AddonStreamGroup[]> {
  if (!targets) return [];

  const targetObj = Array.isArray(targets) ? null : (targets as StremioTarget);
  const candidates: readonly StremioCandidateId[] = targetObj ? targetObj.candidates : (targets as readonly StremioCandidateId[]);
  const inlineStreams = targetObj?.inlineStreams ?? [];
  const inlineAddon = targetObj?.inlineAddon ?? null;

  const matched: Array<{ addon: StremioAddonInstance; candidate: StremioCandidateId }> = [];
  const addons = untracked(() => enabledStremioAddons());

  for (const addon of addons) {
    for (const candidate of candidates) {
      if (addonHandlesResource(addon.manifest, "stream", candidate.type, candidate.videoId)) {
        matched.push({ addon, candidate });
        break;
      }
    }
  }

  const inlineGroup: AddonStreamGroup | null =
    inlineStreams.length > 0
      ? {
          addonInstanceId: inlineAddon?.instanceId ?? "inline",
          addonName: inlineAddon?.name ?? t("stremio.streams"),
          addonLogo: inlineAddon?.logo ?? null,
          streams: dedupStreams(inlineAddon?.instanceId ?? "inline", inlineStreams),
          error: null,
          inline: true,
        }
      : null;

  const mergedInlineIntoMatched =
    inlineGroup !== null && matched.some((m) => m.addon.instanceId === inlineGroup.addonInstanceId);

  if (inlineGroup && !mergedInlineIntoMatched) {
    onAddonResult?.(inlineGroup);
  }

  if (matched.length === 0) {
    return inlineGroup ? [inlineGroup] : [];
  }

  const scope = createStremioCancelScope(signal, "stremio-streams");
  const orderedResults = new Array<AddonStreamGroup>(matched.length);

  try {
    await Promise.allSettled(
      matched.map(async ({ addon, candidate }, idx) => {
        const reqToken = scope.nextToken(matched.length === 1 ? token : undefined);
        const prependInline =
          mergedInlineIntoMatched && inlineGroup && inlineGroup.addonInstanceId === addon.instanceId
            ? inlineGroup.streams
            : [];
        try {
          const remote = await Stremio.fetchStreams(
            {
              transportUrl: addon.transportUrl,
              type: candidate.type,
              id: candidate.videoId,
            },
            reqToken,
          );
          if (scope.isAborted()) return;
          const combined = prependInline.length > 0 ? [...prependInline, ...remote] : remote;
          const group: AddonStreamGroup = {
            addonInstanceId: addon.instanceId,
            addonName: addon.manifest.name,
            addonLogo: addon.manifest.logo ?? null,
            streams: dedupStreams(addon.instanceId, combined),
            error: null,
          };
          orderedResults[idx] = group;
          onAddonResult?.(group);
        } catch (err) {
          if (scope.isAborted()) return;
          const group: AddonStreamGroup = {
            addonInstanceId: addon.instanceId,
            addonName: addon.manifest.name,
            addonLogo: addon.manifest.logo ?? null,
            streams: prependInline.length > 0 ? dedupStreams(addon.instanceId, prependInline) : [],
            error: prependInline.length > 0 ? null : errorMessage(err),
          };
          orderedResults[idx] = group;
          onAddonResult?.(group);
        }
      }),
    );
  } finally {
    scope.dispose();
  }

  const finalGroups = orderedResults.filter((g): g is AddonStreamGroup => g !== undefined);
  if (inlineGroup && !mergedInlineIntoMatched) {
    return [inlineGroup, ...finalGroups];
  }
  return finalGroups;
}

/**
 * Launches a selected Stremio stream across all supported kinds:
 * - `url`: builds `PlayLine` / `PlayMedia` with `headers`, `streamHint: "auto"`, `live`, and navigates to `player`.
 * - `torrent`: syncs `Torrent.configure`, starts P2P/external stream via `Torrent.startStream`, tracks handle in `store/torrent`, and navigates to `player`.
 * - `youtube`: validates `ytId` strictly and opens `https://www.youtube.com/watch?v=...` via `openUrl`.
 * - `external`: validates `http(s)` URL and opens via `openUrl`.
 * - `unsupported`: returns a non-playable error without crashing.
 */
export async function launchStremioStream(options: LaunchStremioStreamOptions): Promise<StreamLaunchResult> {
  const { stream, addon, target, media, episodeTitle, start = 0, navigate = "push", token } = options;
  const effSeason = options.season ?? target.season ?? null;
  const effEpisode = options.episode ?? target.episode ?? null;
  const addonInstanceId = addon?.instanceId ?? null;
  const addonName =
    addon?.manifest?.name ??
    addon?.name ??
    (addonInstanceId ? untracked(() => addonByInstanceId(addonInstanceId)?.manifest.name) : null) ??
    t("stremio.streams");

  if (stream.kind === "unsupported") {
    return { action: "error", message: t("stremio.stream.unsupported") };
  }

  if (stream.kind === "youtube") {
    const ytId = stream.ytId?.trim() ?? "";
    if (!YOUTUBE_ID_RE.test(ytId)) {
      return { action: "error", message: t("stremio.externalFailed") };
    }
    const url = `https://www.youtube.com/watch?v=${ytId}`;
    try {
      const res = await openUrl(url);
      if (!res.opened) return { action: "error", message: t("stremio.externalFailed") };
      return { action: "external", url };
    } catch {
      return { action: "error", message: t("stremio.externalFailed") };
    }
  }

  if (stream.kind === "external") {
    const safeUrl = validateHttpExternalUrl(stream.externalUrl);
    if (!safeUrl) {
      return { action: "error", message: t("stremio.externalFailed") };
    }
    try {
      const res = await openUrl(safeUrl);
      if (!res.opened) return { action: "error", message: t("stremio.externalFailed") };
      return { action: "external", url: safeUrl };
    } catch {
      return { action: "error", message: t("stremio.externalFailed") };
    }
  }

  const live = isLiveStremioType(target.type);
  const episodeName = formatEpisodeLabel(effSeason, effEpisode, episodeTitle, media.title);
  const streamTitle = formatStreamSummary(stream);

  if (stream.kind === "url") {
    const safeUrl = validatePlayableStreamUrl(stream.url);
    if (!safeUrl) {
      return { action: "error", message: t("stremio.stream.unsupported") };
    }
    const headers = stream.headers ? { ...stream.headers } : {};
    const key = `stremio:url:${safeUrl}`;

    registerStremioStreamExtras(key, {
      responseHeaders: stream.responseHeaders ?? null,
      inlineSubtitles: stream.subtitles,
    });

    const playMedia: PlayMedia = {
      url: safeUrl,
      headers,
      key,
      connections: 1,
      renewable: false,
      expiresAt: null,
      subtitles: [],
      streamHint: "auto",
      live,
      ...(stream.responseHeaders ? { responseHeaders: { ...stream.responseHeaders } } : {}),
    };

    const ep: Episode = {
      name: episodeName,
      url: safeUrl,
      playable: true,
      resolve: false,
      headers,
      key,
      connections: 1,
      subtitles: [],
    };
    const lines: PlayLine[] = [{ name: addonName, playable: true, episodes: [ep] }];
    const stremio: StremioPlayerContext = {
      type: target.type,
      videoId: target.videoId,
      showId: target.showId,
      season: effSeason,
      episode: effEpisode,
      addonInstanceId,
      bingeGroup: stream.bingeGroup ?? null,
      live,
      filename: stream.filename ?? null,
      videoSize: stream.videoSize ?? null,
      torrentHandleId: null,
      streamTitle,
    };

    const route: Extract<Route, { name: "player" }> = {
      name: "player",
      media,
      instance: addonInstanceId ? `stremio:${addonInstanceId}` : "stremio",
      itemId: target.videoId,
      lines,
      line: 0,
      episode: 0,
      start: live ? 0 : start,
      stremio,
    };

    if (navigate !== "none") {
      await stopActiveTorrent(false).catch(() => {});
    }
    if (navigate === "push") nav.push(route);
    else if (navigate === "replace") nav.replace(route);
    return { action: "player", route, playMedia };
  }

  if (stream.kind === "torrent") {
    const infoHash = stream.infoHash?.trim() ?? "";
    if (!infoHash) {
      return { action: "error", message: t("torrent.invalid_info_hash") };
    }
    try {
      const previousHandle = untracked(activeTorrentHandle);
      await applyTorrentConfig();
      const settings = untracked(torrentSettings);
      const handle = await Torrent.startStream(
        {
          mode: settings.mode,
          infoHash,
          fileIdx: stream.fileIdx ?? null,
          sources: stream.sources ?? [],
          filename: stream.filename ?? null,
          externalServerUrl: settings.externalServerUrl || null,
        },
        token,
      );
      setActiveTorrentHandle(handle);
      if (previousHandle && previousHandle.handleId !== handle.handleId) {
        void Torrent.stop(previousHandle.handleId, false).catch(() => {});
      }

      const key = `stremio:torrent:${infoHash}:${handle.fileIdx}`;
      registerStremioStreamExtras(key, {
        inlineSubtitles: stream.subtitles,
      });

      const playMedia: PlayMedia = {
        url: handle.url,
        headers: {},
        key,
        connections: 1,
        renewable: false,
        expiresAt: null,
        subtitles: [],
        streamHint: "auto",
        live: false,
      };

      const ep: Episode = {
        name: episodeName,
        url: handle.url,
        playable: true,
        resolve: false,
        headers: {},
        key,
        connections: 1,
        subtitles: [],
      };
      const lines: PlayLine[] = [{ name: addonName, playable: true, episodes: [ep] }];
      const stremio: StremioPlayerContext = {
        type: target.type,
        videoId: target.videoId,
        showId: target.showId,
        season: effSeason,
        episode: effEpisode,
        addonInstanceId,
        bingeGroup: stream.bingeGroup ?? null,
        live: false,
        filename: stream.filename ?? (handle.fileName || null),
        videoSize: stream.videoSize ?? (handle.fileSize > 0 ? handle.fileSize : null),
        torrentHandleId: handle.handleId,
        streamTitle,
      };

      const route: Extract<Route, { name: "player" }> = {
        name: "player",
        media,
        instance: addonInstanceId ? `stremio:${addonInstanceId}` : "stremio",
        itemId: target.videoId,
        lines,
        line: 0,
        episode: 0,
        start,
        stremio,
      };

      if (navigate === "push") nav.push(route);
      else if (navigate === "replace") nav.replace(route);
      return { action: "player", route, playMedia };
    } catch (err) {
      return { action: "error", message: t("torrent.streamFailed", { reason: errorMessage(err) }) };
    }
  }

  return { action: "error", message: t("stremio.stream.unsupported") };
}

/**
 * Stops any previously active torrent stream before launching or switching to a replacement stream.
 * Safe no-op when no torrent handle is active.
 */
export async function stopPreviousTorrentIfAny(): Promise<void> {
  await stopActiveTorrent(false);
}

/**
 * Queries the same `addonInstanceId` for `nextVideoId` and returns the first in-app playable stream
 * (`url` or `torrent`) whose `bingeGroup` matches `stremioCtx.bingeGroup`, or `null` when absent
 * (signaling the UI to open `StreamPicker` instead).
 */
export async function resolveBingeNextStream(
  stremioCtx: Pick<StremioPlayerContext, "type" | "addonInstanceId" | "bingeGroup">,
  nextVideoId: string,
  token?: string,
): Promise<StremioStream | null> {
  const addonId = stremioCtx.addonInstanceId?.trim();
  const group = stremioCtx.bingeGroup?.trim();
  const nextId = nextVideoId.trim();
  if (!addonId || !group || !nextId) return null;

  const addon = untracked(() => addonByInstanceId(addonId));
  if (!addon || !addon.enabled) return null;
  if (!addonHandlesResource(addon.manifest, "stream", stremioCtx.type, nextId)) return null;

  try {
    const streams = await Stremio.fetchStreams(
      {
        transportUrl: addon.transportUrl,
        type: stremioCtx.type,
        id: nextId,
      },
      token,
    );
    return streams.find((s) => isInAppPlayableStream(s) && s.bingeGroup === group) ?? null;
  } catch {
    return null;
  }
}
