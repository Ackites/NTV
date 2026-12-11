// Direct magnet & `.torrent` file playback domain service:
// natural episode sorting for multi-file season packs, bounded LRU session metadata registry,
// `ntv-torrent://<infoHash>/<fileIdx>` URL codec, `Player` route builder, and stream resolver.
import { untracked } from "nsh";
import type { Episode, PlayLine } from "ntv-native";
import type { PlayMedia } from "ntv-player";
import { Torrent, type TorrentFileItem, type TorrentInspection } from "ntv-torrent";
import type { Route } from "../nav";
import {
  activeTorrentHandle,
  applyTorrentConfig,
  setActiveTorrentHandle,
  torrentSettings,
} from "../store/torrent";
import { formatBytes } from "./download-label";
import { t } from "./i18n";
import { DIRECT_CATALOG, directTorrentId } from "./non-catalog";

/** Internal URL scheme resolved by `lib/playability.ts` for direct magnet / `.torrent` episodes. */
export const DIRECT_TORRENT_SCHEME = "ntv-torrent://" as const;

/** Maximum accepted `.torrent` file size in bytes (16 MiB, matching `ext/ntv-torrent`). */
export const MAX_TORRENT_FILE_BYTES = 16 * 1024 * 1024;

/** Maximum number of inspected torrent metadata entries kept in the session LRU registry. */
export const MAX_DIRECT_TORRENT_SESSIONS = 16;

const INFO_HASH_HEX_RE = /^[0-9a-f]{40}$/i;
const DIRECT_TORRENT_URL_RE = /^ntv-torrent:\/\/([0-9a-f]{40})\/(\d+)$/i;
const MAGNET_PREFIX_RE = /^magnet:\?/i;
const NATURAL_TOKEN_RE = /\d+|\D+/g;
const VIDEO_EXT_RE = /\.(mkv|mp4|webm|avi|mov|m4v|ts|m2ts|iso)$/i;
const MAX_U32 = 0xffffffff;
const KB = 1024;
const MB = 1024 * 1024;

/** Parsed components of a `ntv-torrent://<infoHash>/<fileIdx>` episode URL. */
export interface ParsedDirectTorrentUrl {
  infoHash: string;
  fileIdx: number;
}

/** Session metadata cached per `infoHash` so multi-episode playback resolves without re-inspecting. */
export interface DirectTorrentSessionEntry {
  infoHash: string;
  name: string;
  sources: string[];
  files: TorrentFileItem[];
  isPrivate: boolean;
  torrentBytesBase64?: string | null;
}

const sessionRegistry = new Map<string, DirectTorrentSessionEntry>();
let nextResolveTokenSeq = 1;

function normalizeInfoHash(raw: string): string {
  const trimmed = raw.trim();
  if (!INFO_HASH_HEX_RE.test(trimmed)) {
    throw new Error(t("torrent.invalid_info_hash"));
  }
  return trimmed.toLowerCase();
}

function mergeSources(primary: readonly string[], secondary: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...primary, ...secondary]) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Returns true if `raw` begins with a case-insensitive `magnet:?` prefix. */
export function isMagnetUri(raw: string): boolean {
  return MAGNET_PREFIX_RE.test(raw.trim());
}

/** Encodes raw bytes to standard RFC 4648 base64 via NSH's native `Buffer`. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/** Formats a torrent file size compactly (`KB`, `MB`, `GB`) with tabular-friendly digits. */
export function formatTorrentFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < MB) {
    return `${Math.max(1, Math.round(bytes / KB))} KB`;
  }
  return formatBytes(bytes);
}

// ---------------------------------------------------------------- Natural sorting & episode titles

function compareDigitRuns(a: string, b: string): number {
  const normA = a.replace(/^0+/, "") || "0";
  const normB = b.replace(/^0+/, "") || "0";
  if (normA.length !== normB.length) return normA.length - normB.length;
  if (normA !== normB) return normA < normB ? -1 : 1;
  return 0;
}

/**
 * Deterministic locale-independent natural comparator for episode filenames and paths
 * (`S01E01` < `S01E02` < `S01E10`, `01` < `2` < `10`, `Season 2` < `Season 10`).
 */
export function compareNatural(a: string, b: string): number {
  if (a === b) return 0;
  const tokensA = a.match(NATURAL_TOKEN_RE) ?? [];
  const tokensB = b.match(NATURAL_TOKEN_RE) ?? [];
  const shared = Math.min(tokensA.length, tokensB.length);

  for (let i = 0; i < shared; i++) {
    const ta = tokensA[i];
    const tb = tokensB[i];
    const aDigit = ta.charCodeAt(0) >= 48 && ta.charCodeAt(0) <= 57;
    const bDigit = tb.charCodeAt(0) >= 48 && tb.charCodeAt(0) <= 57;

    if (aDigit && bDigit) {
      const cmp = compareDigitRuns(ta, tb);
      if (cmp !== 0) return cmp;
      continue;
    }

    const la = ta.toLowerCase();
    const lb = tb.toLowerCase();
    if (la !== lb) return la < lb ? -1 : 1;
  }

  if (tokensA.length !== tokensB.length) return tokensA.length - tokensB.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function splitPathSegments(file: TorrentFileItem): { dirs: string[]; stem: string; ext: string } {
  const rawPath = (file.path || file.name).replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = rawPath.split("/").filter(Boolean);
  const basename = parts.length > 0 ? parts[parts.length - 1] : file.name;
  const dirs = parts.length > 1 ? parts.slice(0, -1) : [];
  const dot = basename.lastIndexOf(".");
  if (dot > 0 && dot < basename.length - 1) {
    return { dirs, stem: basename.slice(0, dot), ext: basename.slice(dot + 1) };
  }
  return { dirs, stem: basename, ext: "" };
}

/** Compares two `TorrentFileItem`s by natural folder hierarchy, then natural filename stem, then index. */
export function compareTorrentFiles(a: TorrentFileItem, b: TorrentFileItem): number {
  const pa = splitPathSegments(a);
  const pb = splitPathSegments(b);
  const sharedDirs = Math.min(pa.dirs.length, pb.dirs.length);

  for (let i = 0; i < sharedDirs; i++) {
    const cmp = compareNatural(pa.dirs[i], pb.dirs[i]);
    if (cmp !== 0) return cmp;
  }
  if (pa.dirs.length !== pb.dirs.length) return pa.dirs.length - pb.dirs.length;

  const stemCmp = compareNatural(pa.stem, pb.stem);
  if (stemCmp !== 0) return stemCmp;

  const extCmp = compareNatural(pa.ext, pb.ext);
  if (extCmp !== 0) return extCmp;

  return a.idx - b.idx;
}

/** Filters `files` to playable video files and returns a new array in natural playback order. */
export function sortTorrentVideoFiles(files: readonly TorrentFileItem[]): TorrentFileItem[] {
  return files.filter((f) => f.isVideo).sort(compareTorrentFiles);
}

/** Strips recognized video extensions from a basename for clean episode display titles. */
function stripVideoExtension(name: string): string {
  const trimmed = name.trim();
  const stripped = trimmed.replace(VIDEO_EXT_RE, "").trim();
  return stripped || trimmed;
}

/**
 * Formats a clean episode title for a video file inside a torrent, prefixing parent folder context
 * when multiple video files share the same basename (e.g. `Season 1/01.mkv` and `Season 2/01.mkv`).
 */
export function formatTorrentEpisodeTitle(
  file: TorrentFileItem,
  allVideos: readonly TorrentFileItem[],
): string {
  const baseName = file.name.trim() || file.path.trim() || `#${file.idx}`;
  const lower = baseName.toLowerCase();
  let duplicates = 0;
  for (const item of allVideos) {
    if ((item.name.trim() || item.path.trim()).toLowerCase() === lower) {
      duplicates += 1;
      if (duplicates > 1) break;
    }
  }
  const cleanBase = stripVideoExtension(baseName);
  if (duplicates <= 1) return cleanBase;

  const { dirs } = splitPathSegments(file);
  if (dirs.length === 0) return cleanBase;
  return `${dirs[dirs.length - 1]} / ${cleanBase}`;
}

/** Formats optional relative subfolder + file size caption for a row in `TorrentOpen`. */
export function formatTorrentFileCaption(file: TorrentFileItem, torrentName: string): string {
  const sizeLabel = formatTorrentFileSize(file.size);
  const { dirs } = splitPathSegments(file);
  const meaningfulDirs =
    dirs.length > 0 && dirs[0].toLowerCase() === torrentName.trim().toLowerCase() ? dirs.slice(1) : dirs;
  if (meaningfulDirs.length === 0) return sizeLabel;
  return `${meaningfulDirs.join("/")} · ${sizeLabel}`;
}

// ---------------------------------------------------------------- `ntv-torrent://` URL codec

/** Reports whether `url` uses the internal `ntv-torrent://` scheme. */
export function isDirectTorrentUrl(url: string): boolean {
  return url.trim().toLowerCase().startsWith(DIRECT_TORRENT_SCHEME);
}

/** Builds a canonical `ntv-torrent://<40-char-lowercase-hex>/<fileIdx>` episode URL. */
export function formatDirectTorrentUrl(infoHash: string, fileIdx: number): string {
  const normalized = normalizeInfoHash(infoHash);
  if (!Number.isInteger(fileIdx) || fileIdx < 0 || fileIdx > MAX_U32) {
    throw new Error(t("torrent.file_index_out_of_range", { index: fileIdx }));
  }
  return `${DIRECT_TORRENT_SCHEME}${normalized}/${fileIdx}`;
}

/** Parses a `ntv-torrent://<infoHash>/<fileIdx>` URL, returning `null` if malformed. */
export function parseDirectTorrentUrl(url: string): ParsedDirectTorrentUrl | null {
  const match = DIRECT_TORRENT_URL_RE.exec(url.trim());
  if (!match) return null;
  const fileIdx = Number(match[2]);
  if (!Number.isSafeInteger(fileIdx) || fileIdx < 0 || fileIdx > MAX_U32) return null;
  return {
    infoHash: match[1].toLowerCase(),
    fileIdx,
  };
}

/** Stable `PlayMedia.key` identity for a direct torrent file. */
export function directTorrentMediaKey(infoHash: string, fileIdx: number): string {
  return `torrent:${infoHash.trim().toLowerCase()}:${fileIdx}`;
}

// ---------------------------------------------------------------- Bounded LRU session registry

/**
 * Registers or refreshes inspected torrent metadata in the bounded session LRU registry
 * so `ntv-torrent://` episode switches in `Player` retain trackers, private flag, and `.torrent` bytes.
 */
export function registerDirectTorrent(
  inspection: TorrentInspection,
  torrentBytesBase64?: string | null,
): DirectTorrentSessionEntry {
  const infoHash = normalizeInfoHash(inspection.infoHash);
  const existing = sessionRegistry.get(infoHash);
  if (existing) {
    sessionRegistry.delete(infoHash);
  } else if (sessionRegistry.size >= MAX_DIRECT_TORRENT_SESSIONS) {
    const oldest = sessionRegistry.keys().next().value;
    if (oldest !== undefined) sessionRegistry.delete(oldest);
  }

  const trimmedBytes = torrentBytesBase64?.trim() || existing?.torrentBytesBase64 || null;
  const entry: DirectTorrentSessionEntry = {
    infoHash,
    name: inspection.name.trim() || existing?.name || infoHash,
    sources: mergeSources(inspection.sources, existing?.sources ?? []),
    files: inspection.files.map((f) => ({ ...f })),
    isPrivate: inspection.isPrivate,
    ...(trimmedBytes ? { torrentBytesBase64: trimmedBytes } : {}),
  };
  sessionRegistry.set(infoHash, entry);
  return entry;
}

/** Reads and promotes a session registry entry by `infoHash`, returning `null` on miss. */
export function getDirectTorrent(infoHash: string): DirectTorrentSessionEntry | null {
  const trimmed = infoHash.trim().toLowerCase();
  if (!INFO_HASH_HEX_RE.test(trimmed)) return null;
  const entry = sessionRegistry.get(trimmed);
  if (!entry) return null;
  sessionRegistry.delete(trimmed);
  sessionRegistry.set(trimmed, entry);
  return entry;
}

/** Clears all cached direct torrent session entries (intended for tests). */
export function clearDirectTorrentRegistry(): void {
  sessionRegistry.clear();
}

// ---------------------------------------------------------------- Route builder & stream resolver

/**
 * Registers `inspection` metadata and builds a `Player` route (`instance: "torrent"`) containing
 * every naturally sorted video file as a resolvable `ntv-torrent://<infoHash>/<fileIdx>` episode,
 * starting at `startFileIdx` (or `inspection.defaultFileIdx`, else the first sorted video).
 */
export function buildDirectTorrentRoute(
  inspection: TorrentInspection,
  startFileIdx?: number | null,
  torrentBytesBase64?: string | null,
): Extract<Route, { name: "player" }> {
  const entry = registerDirectTorrent(inspection, torrentBytesBase64);
  const videos = sortTorrentVideoFiles(entry.files);
  if (videos.length === 0) {
    throw new Error(t("torrent.noVideos"));
  }

  const preferredIdx = startFileIdx ?? inspection.defaultFileIdx ?? videos[0].idx;
  const matchedEpisode = videos.findIndex((f) => f.idx === preferredIdx);
  const startEpisode = matchedEpisode >= 0 ? matchedEpisode : 0;

  const episodes: Episode[] = videos.map((file) => ({
    name: formatTorrentEpisodeTitle(file, videos),
    url: formatDirectTorrentUrl(entry.infoHash, file.idx),
    playable: false,
    resolve: true,
    headers: {},
    key: directTorrentMediaKey(entry.infoHash, file.idx),
    connections: 1,
    subtitles: [],
  }));

  const lines: PlayLine[] = [
    {
      name: t("torrent.title"),
      playable: true,
      episodes,
    },
  ];

  return {
    name: "player",
    media: {
      catalog: DIRECT_CATALOG,
      id: directTorrentId(entry.infoHash),
      title: entry.name,
      poster: null,
      backdrop: null,
      year: null,
      rating: null,
    },
    instance: "torrent",
    itemId: entry.infoHash,
    lines,
    line: 0,
    episode: startEpisode,
    start: 0,
  };
}

/**
 * Resolves a `ntv-torrent://<infoHash>/<fileIdx>` URL into a playable loopback/external `PlayMedia`
 * by syncing `Torrent.configure`, enforcing the private-torrent-in-external-mode restriction,
 * starting the stream via `Torrent.startStream`, and updating `activeTorrentHandle`.
 */
export async function resolveDirectTorrentUrl(
  url: string,
  token?: string,
  signal?: AbortSignal,
): Promise<PlayMedia> {
  const parsed = parseDirectTorrentUrl(url);
  if (!parsed) {
    throw new Error(t("torrent.invalid_info_hash"));
  }
  if (signal?.aborted) {
    throw new Error(t("torrent.cancelled"));
  }

  const entry = getDirectTorrent(parsed.infoHash);
  const settings = untracked(torrentSettings);

  await applyTorrentConfig();
  if (signal?.aborted) {
    throw new Error(t("torrent.cancelled"));
  }

  // External Stremio Streaming Server cannot safely stream BEP 27 private torrents without raw metainfo upload.
  if (entry?.isPrivate && settings.mode === "external") {
    throw new Error(t("torrent.unsupportedExternalPrivate"));
  }

  const effectiveToken = token?.trim() || (signal ? `direct-torrent:${nextResolveTokenSeq++}` : undefined);
  const onAbort = () => {
    if (!effectiveToken) return;
    try {
      Torrent.cancel(effectiveToken);
    } catch {
      // Best-effort cancellation if the native Torrent module is mocked without `cancel`.
    }
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw new Error(t("torrent.cancelled"));
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const previousHandle = untracked(activeTorrentHandle);
  const fileEntry = entry?.files.find((f) => f.idx === parsed.fileIdx);

  try {
    const handle = await Torrent.startStream(
      {
        mode: settings.mode,
        infoHash: parsed.infoHash,
        fileIdx: parsed.fileIdx,
        sources: entry?.sources ?? [],
        filename: fileEntry?.name ?? null,
        externalServerUrl: settings.externalServerUrl || null,
        torrentBytesBase64: entry?.torrentBytesBase64 ?? null,
      },
      effectiveToken ?? null,
    );

    if (signal?.aborted) {
      void Torrent.stop(handle.handleId, false).catch(() => {});
      throw new Error(t("torrent.cancelled"));
    }

    setActiveTorrentHandle(handle);
    if (previousHandle && previousHandle.handleId !== handle.handleId) {
      // Stopping the prior handle revokes its loopback URL token while keeping shared season-pack torrents unpaused.
      void Torrent.stop(previousHandle.handleId, false).catch(() => {});
    }

    return {
      url: handle.url,
      headers: {},
      key: directTorrentMediaKey(parsed.infoHash, parsed.fileIdx),
      connections: 1,
      renewable: false,
      expiresAt: null,
      subtitles: [],
      streamHint: "auto",
      live: false,
    };
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
