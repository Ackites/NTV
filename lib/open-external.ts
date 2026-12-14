// Pure external launch, deep-link, second-instance argument, and file-drop classification & routing helpers.
// Treats all OS-delivered arguments and dropped paths as untrusted input.
import type { Episode, PlayLine } from "ntv-native";
import type { Route } from "../nav";
import { canPlayDisc } from "../store/capabilities";
import type { MediaSnapshot } from "../store/snapshot";
import { isMagnetUri } from "./direct-torrent";
import { t } from "./i18n";
import { DIRECT_CATALOG, directUrlId } from "./non-catalog";
import { isStremioDeepLink } from "./stremio-match";

const CONTROL_CHAR_RE = /[\r\n\0-\x1f\x7f]/;
const TORRENT_FILE_EXT_RE = /\.torrent$/i;
const LOCAL_MEDIA_EXT_RE = /\.(mkv|mp4|m4v|webm|avi|mov|ts|m2ts|mts|flv|f4v|wmv|mpg|mpeg|ogv|3gp|vob|rmvb|rm|asf)$/i;
const DISC_IMAGE_EXT_RE = /\.iso$/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const UNC_PATH_RE = /^\\\\[^\\]+\\[^\\]+/;

export type ExternalTarget =
  | { kind: "stremio"; url: string }
  | { kind: "magnet"; uri: string }
  | { kind: "torrent"; filePath: string }
  | { kind: "media"; filePath: string };

/** Reports whether a filesystem path or `file://` URI points to a `.torrent` file. */
export function isTorrentFilePath(raw: string): boolean {
  const cleaned = stripQuotes(raw.trim());
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned)) return false;
  return TORRENT_FILE_EXT_RE.test(normalizeLocalPath(cleaned));
}

/** Reports whether a filesystem path or `file://` URI points to a supported local video file. */
export function isLocalMediaFilePath(raw: string): boolean {
  const cleaned = stripQuotes(raw.trim());
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned)) return false;
  const normalized = normalizeLocalPath(cleaned);
  if (LOCAL_MEDIA_EXT_RE.test(normalized)) return true;
  return canPlayDisc() && DISC_IMAGE_EXT_RE.test(normalized);
}

/** Strips one matched pair of wrapping double/single quotes from a CLI argument. */
function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1).trim();
    }
  }
  return value;
}

/** Converts a `file://` URI (including Windows `file:///C:/...`) into a local path; leaves plain paths intact. */
export function normalizeLocalPath(raw: string): string {
  const trimmed = stripQuotes(raw.trim());
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const decoded = decodeURIComponent(parsed.pathname);
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      // UNC file URI: file://server/share/path -> \\server\share\path
      return `\\\\${parsed.hostname}${decoded.replace(/\//g, "\\")}`;
    }
    return /^\/[a-zA-Z]:\//.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return trimmed;
  }
}

/** Reports whether `p` is already an absolute path (Windows drive, UNC, or POSIX root). */
function isAbsolutePath(p: string): boolean {
  return WINDOWS_DRIVE_RE.test(p) || UNC_PATH_RE.test(p) || p.startsWith("/");
}

/** Resolves a possibly relative file path against `cwd` from a second-instance launch. */
export function resolveExternalPath(raw: string, cwd?: string): string {
  const normalized = normalizeLocalPath(raw);
  if (!normalized || isAbsolutePath(normalized)) return normalized;
  const base = cwd?.trim() ?? "";
  if (!base) return normalized;
  const sep = base.includes("\\") ? "\\" : "/";
  const trimmedBase = base.replace(/[\\/]+$/, "");
  const trimmedRel = normalized.replace(/^\.[\\/]/, "");
  return `${trimmedBase}${sep}${trimmedRel}`;
}

/**
 * Classifies one untrusted CLI argument or dropped file path into an actionable NTV target.
 * Flags starting with `-` (e.g. `--minimized`) are ignored.
 */
export function classifyExternalArg(raw: string, cwd?: string): ExternalTarget | null {
  const cleaned = stripQuotes(raw.trim());
  if (!cleaned || CONTROL_CHAR_RE.test(cleaned) || cleaned.startsWith("-")) return null;
  if (isStremioDeepLink(cleaned)) return { kind: "stremio", url: cleaned };
  if (isMagnetUri(cleaned)) return { kind: "magnet", uri: cleaned };
  const resolved = resolveExternalPath(cleaned, cwd);
  if (TORRENT_FILE_EXT_RE.test(resolved)) return { kind: "torrent", filePath: resolved };
  if (isLocalMediaFilePath(resolved)) return { kind: "media", filePath: resolved };
  return null;
}

/** Derives a clean display title (filename without extension) from a local filesystem path. */
export function localMediaTitle(filePath: string): string {
  const normalized = normalizeLocalPath(filePath).replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem.trim() || base || t("torrent.linkDirect");
}

/** Builds a direct `Player` route for playing a local video file opened from the OS or dropped onto the window. */
export function buildLocalMediaPlayRoute(filePath: string): Extract<Route, { name: "player" }> {
  const normalized = normalizeLocalPath(filePath);
  const title = localMediaTitle(normalized);
  const itemId = directUrlId(normalized);
  const media: MediaSnapshot = {
    catalog: DIRECT_CATALOG,
    id: itemId,
    title,
    poster: null,
    backdrop: null,
    year: null,
    rating: null,
  };
  const episode: Episode = {
    name: title,
    url: normalized,
    playable: true,
    resolve: false,
    headers: {},
    key: itemId,
    connections: 1,
    subtitles: [],
  };
  const lines: PlayLine[] = [{ name: t("torrent.linkDirect"), episodes: [episode], playable: true }];
  return {
    name: "player",
    media,
    instance: "direct",
    itemId,
    lines,
    line: 0,
    episode: 0,
    start: 0,
  };
}
