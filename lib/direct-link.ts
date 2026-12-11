// Unified direct link classification, parallel web-page metadata + resolver inspection,
// and route builders (`MediaDetail` and `Player`) under `catalog: "direct"`.
import { untracked } from "nsh";
import { type Episode, type PageMeta, type PlayLine, Resolvers, type Resolved, type Subtitle } from "ntv-native";
import type { Route } from "../nav";
import { refOf } from "../store/settings";
import type { MediaSnapshot } from "../store/snapshot";
import { abortError } from "./async";
import { withCancel } from "./cancel";
import { isMagnetUri } from "./direct-torrent";
import { errorMessage } from "./error";
import { t } from "./i18n";
import { DIRECT_CATALOG, directPageId, directUrlId } from "./non-catalog";
import { resolverFor } from "./playability";

/** Classified kind of raw user input pasted or passed to Open Link. */
export type DirectInputKind = "magnet" | "torrent" | "direct" | "web" | "invalid";

/** Normalized playable stream discovered for a direct video URL or resolved web page. */
export interface DirectLinkStream {
  label?: string;
  url: string;
  headers?: Record<string, string>;
  connections?: number;
  expiresAt?: number | null;
  subtitles?: Subtitle[];
}

/** Normalized inspection output returned by `inspectDirectLink`. */
export interface InspectedDirectLink {
  kind: "direct" | "web";
  url: string;
  finalUrl: string;
  title: string;
  poster?: string;
  streams: DirectLinkStream[];
  snapshot: MediaSnapshot;
  itemId: string;
  /** Name of the resolver plugin that resolved `streams`, when applicable. */
  resolverName?: string;
  /** MIME essence reported by `Resolvers.fetchPageMeta`, when available. */
  contentType?: string | null;
  /** Diagnostic error message if a matching resolver threw while page metadata succeeded. */
  resolveError?: string;
}

export interface InspectDirectLinkOptions {
  /** Optional AbortSignal cancelling both `Resolvers.fetchPageMeta` and any matching resolver plugin call. */
  signal?: AbortSignal;
  /** Optional fallback title when neither page metadata nor the URL filename provides a descriptive title. */
  title?: string;
}

const CONTROL_OR_NEWLINE_RE = /[\r\n\0-\x1f\x7f]/;
const TORRENT_EXT_RE = /\.torrent$/i;
const DIRECT_MEDIA_EXT_RE =
  /\.(m3u8|m3u|mpd|mp4|m4v|mkv|webm|mov|avi|ts|m2ts|mts|flv|f4v|wmv|mpg|mpeg|ogv|3gp|3g2|vob|rmvb|rm|asf|ism|mp3|aac|flac|m4a|ogg|opus|wav)$/i;
const DIRECT_STREAM_SCHEMES = new Set(["rtmp:", "rtmps:", "rtsp:", "mms:", "smb:"]);
const GENERIC_FILENAMES = new Set([
  "index",
  "playlist",
  "master",
  "manifest",
  "stream",
  "video",
  "play",
  "watch",
  "live",
  "media",
  "chunklist",
]);

let nextCancelSeq = 1;

function nonEmptyHeaders(headers?: Record<string, string> | null): Record<string, string> | undefined {
  if (!headers) return undefined;
  let out: Record<string, string> | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (!k || v === undefined || v === null) continue;
    out ??= {};
    out[k] = v;
  }
  return out;
}

function isDirectMediaMime(contentType: string | null | undefined): boolean {
  if (!contentType) return true;
  const ct = contentType.split(";")[0].trim().toLowerCase();
  if (!ct) return true;
  return (
    ct.startsWith("video/") ||
    ct.startsWith("audio/") ||
    ct === "application/vnd.apple.mpegurl" ||
    ct === "application/x-mpegurl" ||
    ct === "application/dash+xml" ||
    ct === "application/octet-stream" ||
    ct === "binary/octet-stream"
  );
}

function safeDecodeSegment(segment: string): string {
  if (!segment.includes("%")) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function hasTorrentFileStem(pathLike: string): boolean {
  const clean = pathLike.replace(/\\/g, "/");
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  if (!TORRENT_EXT_RE.test(base)) return false;
  const stem = base.slice(0, -".torrent".length).trim();
  return stem.length > 0 && !/^\.+$/.test(stem);
}

/**
 * Classifies raw pasted/deep-linked input synchronously into `"magnet"`, `"torrent"`, `"direct"`,
 * `"web"`, or `"invalid"`.
 */
export function classifyDirectInput(raw: string): DirectInputKind {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_NEWLINE_RE.test(trimmed)) return "invalid";
  if (isMagnetUri(trimmed)) return "magnet";

  // Try parsing as a standard URL first when a scheme is present (excluding Windows drive paths like `C:\...`).
  const hasUrlScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (hasUrlScheme) {
    if (/\s/.test(trimmed)) return "invalid";
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return "invalid";
    }
    const scheme = parsed.protocol.toLowerCase();
    if (scheme === "file:" || scheme === "content:") {
      return hasTorrentFileStem(safeDecodeSegment(parsed.pathname)) ? "torrent" : "invalid";
    }
    if (!parsed.hostname) return "invalid";
    if (DIRECT_STREAM_SCHEMES.has(scheme)) return "direct";
    if (scheme === "http:" || scheme === "https:") {
      const path = safeDecodeSegment(parsed.pathname);
      if (hasTorrentFileStem(path)) return "torrent";
      if (DIRECT_MEDIA_EXT_RE.test(path)) return "direct";
      return "web";
    }
    return "invalid";
  }

  // Reject non-URL schemes such as `javascript:...`, `data:...`, or `mailto:...` (allowing Windows `C:\...`).
  if (/^[a-z][a-z0-9+.-]{1,}:/i.test(trimmed)) return "invalid";

  // Local `.torrent` file paths or bare `.torrent` filenames.
  if (hasTorrentFileStem(trimmed)) return "torrent";

  return "invalid";
}

/** Derives a human-readable title fallback from a media or web URL's filename, parent segment, or host. */
export function deriveDirectTitle(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const segments = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map(safeDecodeSegment);

    for (let i = segments.length - 1; i >= 0; i--) {
      const stripped = segments[i].replace(DIRECT_MEDIA_EXT_RE, "").trim();
      if (!stripped) continue;
      if (i === segments.length - 1 && GENERIC_FILENAMES.has(stripped.toLowerCase())) {
        continue;
      }
      return stripped;
    }
    return parsed.hostname || url.trim();
  } catch {
    return url.trim();
  }
}

/**
 * Inspects a direct video/playlist URL or HTML web page URL:
 * - Runs any matching resolver plugin (`resolverFor(url)`) and `Resolvers.fetchPageMeta(url, cancelToken)` in parallel.
 * - Cancels both via `Resolvers.cancel(cancelToken)` and `Plugins.cancel(ticket)` when `opts.signal` aborts.
 * - Produces a normalized `InspectedDirectLink` backed by `catalog: "direct"` and self-contained `url:`/`page:` IDs.
 */
export async function inspectDirectLink(
  raw: string,
  opts?: InspectDirectLinkOptions,
): Promise<InspectedDirectLink> {
  const signal = opts?.signal;
  if (signal?.aborted) throw abortError();

  const url = raw.trim();
  const inputKind = classifyDirectInput(url);
  if (inputKind !== "direct" && inputKind !== "web") {
    throw new Error(t("torrent.invalidSource"));
  }

  const isHttp = /^https?:\/\//i.test(url);
  if (!isHttp) {
    const title = opts?.title?.trim() || deriveDirectTitle(url);
    const itemId = directUrlId(url);
    const snapshot: MediaSnapshot = {
      catalog: DIRECT_CATALOG,
      id: itemId,
      title,
      poster: null,
      backdrop: null,
      year: null,
      rating: null,
    };
    return {
      kind: "direct",
      url,
      finalUrl: url,
      title,
      streams: [{ url }],
      snapshot,
      itemId,
    };
  }

  const resolver = untracked(() => resolverFor(url));
  const cancelToken = `direct-link-${nextCancelSeq++}`;
  const onAbort = () => {
    try {
      Resolvers.cancel(cancelToken);
    } catch {
      // Best-effort cancellation when native Resolvers module is mocked without `cancel`.
    }
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw abortError();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  let metaResult: PromiseSettledResult<PageMeta>;
  let resolveResult: PromiseSettledResult<Resolved | null>;
  try {
    const metaPromise = Resolvers.fetchPageMeta(url, cancelToken);
    const resolvePromise = resolver
      ? withCancel(untracked(() => refOf(resolver)), signal, (bound) => Resolvers.resolve(bound, url))
      : Promise.resolve<Resolved | null>(null);
    const settled = Promise.allSettled([metaPromise, resolvePromise]);
    [metaResult, resolveResult] = signal
      ? await new Promise<[PromiseSettledResult<PageMeta>, PromiseSettledResult<Resolved | null>]>(
          (resolve, reject) => {
            const abortNow = () => reject(abortError());
            if (signal.aborted) {
              reject(abortError());
              return;
            }
            signal.addEventListener("abort", abortNow, { once: true });
            settled.then(
              (results) => {
                signal.removeEventListener("abort", abortNow);
                resolve(results);
              },
              (err) => {
                signal.removeEventListener("abort", abortNow);
                reject(err);
              },
            );
          },
        )
      : await settled;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  if (signal?.aborted) throw abortError();

  const meta = metaResult.status === "fulfilled" ? metaResult.value : null;
  const resolved = resolveResult.status === "fulfilled" ? resolveResult.value : null;
  const resolveError =
    resolveResult.status === "rejected" ? errorMessage(resolveResult.reason) : undefined;

  const metaSaysHtml = meta?.isHtml === true;
  const metaSaysDirectMedia = meta !== null && !meta.isHtml && isDirectMediaMime(meta.contentType);
  const finalUrl = meta?.finalUrl?.trim() || url;

  const streams: DirectLinkStream[] = [];
  if (resolved?.url) {
    streams.push({
      label: resolver?.manifest.name,
      url: resolved.url,
      headers: nonEmptyHeaders(resolved.headers),
      ...(resolved.connections != null ? { connections: resolved.connections } : {}),
      ...(resolved.expiresAt !== undefined ? { expiresAt: resolved.expiresAt } : {}),
      ...(resolved.subtitles && resolved.subtitles.length > 0 ? { subtitles: resolved.subtitles } : {}),
    });
  }

  let kind: "direct" | "web";
  if (streams.length > 0) {
    kind = inputKind === "direct" && !metaSaysHtml ? "direct" : "web";
  } else if (inputKind === "direct" && !metaSaysHtml) {
    kind = "direct";
    streams.push({ url: finalUrl });
  } else if (metaSaysDirectMedia) {
    kind = "direct";
    streams.push({ url: finalUrl });
  } else if (meta !== null) {
    kind = "web";
  } else {
    if (resolveResult.status === "rejected") {
      throw resolveResult.reason instanceof Error
        ? resolveResult.reason
        : new Error(errorMessage(resolveResult.reason));
    }
    if (metaResult.status === "rejected") {
      throw metaResult.reason instanceof Error
        ? metaResult.reason
        : new Error(errorMessage(metaResult.reason));
    }
    throw new Error(t("torrent.invalidSource"));
  }

  const itemId = kind === "direct" ? directUrlId(url) : directPageId(url);
  const title = meta?.title?.trim() || opts?.title?.trim() || deriveDirectTitle(finalUrl);
  const poster = meta?.image?.trim() || undefined;
  const snapshot: MediaSnapshot = {
    catalog: DIRECT_CATALOG,
    id: itemId,
    title,
    poster: poster ?? null,
    backdrop: null,
    year: null,
    rating: null,
  };

  return {
    kind,
    url,
    finalUrl,
    title,
    ...(poster ? { poster } : {}),
    streams,
    snapshot,
    itemId,
    ...(resolved?.url && resolver ? { resolverName: resolver.manifest.name } : {}),
    ...(meta?.contentType !== undefined ? { contentType: meta.contentType } : {}),
    ...(resolveError ? { resolveError } : {}),
  };
}

/** Builds a lightweight non-catalog `MediaDetail` route under `catalog: "direct"` for an inspected link. */
export function buildDirectLinkRoute(
  inspected: InspectedDirectLink,
): Extract<Route, { name: "media" }> {
  return {
    name: "media",
    catalog: inspected.snapshot.catalog,
    id: inspected.snapshot.id,
    title: inspected.snapshot.title,
    poster: inspected.snapshot.poster,
    backdrop: inspected.snapshot.backdrop,
    season: null,
  };
}

/**
 * Builds a `Player` route (`catalog: "direct"`, `instance: "direct"`) playing `inspected.streams[streamIndex]`.
 * Throws a localized error if `inspected.streams` is empty.
 */
export function buildDirectPlayRoute(
  inspected: InspectedDirectLink,
  streamIndex = 0,
  start = 0,
): Extract<Route, { name: "player" }> {
  if (inspected.streams.length === 0) {
    throw new Error(t("playback.no_resolver"));
  }
  const index =
    Number.isInteger(streamIndex) && streamIndex >= 0 && streamIndex < inspected.streams.length
      ? streamIndex
      : 0;
  const lineName =
    inspected.resolverName?.trim() ||
    (inspected.kind === "web" ? t("torrent.linkWeb") : t("torrent.linkDirect"));

  const episodes: Episode[] = inspected.streams.map((stream, i) => ({
    name:
      stream.label?.trim() ||
      (inspected.streams.length === 1 ? inspected.title : `${lineName} ${i + 1}`),
    url: stream.url,
    playable: true,
    resolve: false,
    headers: stream.headers ? { ...stream.headers } : {},
    key: inspected.streams.length === 1 ? inspected.itemId : `${inspected.itemId}#${i}`,
    connections: stream.connections ?? 1,
    subtitles: stream.subtitles ? stream.subtitles.map((s) => ({ ...s })) : [],
  }));

  const lines: PlayLine[] = [
    {
      name: lineName,
      playable: true,
      episodes,
    },
  ];

  return {
    name: "player",
    media: inspected.snapshot,
    instance: DIRECT_CATALOG,
    itemId: inspected.itemId,
    lines,
    line: 0,
    episode: index,
    start: Number.isFinite(start) && start > 0 ? start : 0,
  };
}
