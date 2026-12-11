// Pure domain helpers for non-catalog media items (`source:<instanceId>` and `direct`)
// and deterministic cover cache keys / `ntv-cover://` URIs shared across Library, History, Favorites,
// MediaDetail, Player, Open Link, and Backup/Sync.
import { createHash } from "crypto";

/** Catalog prefix for unscraped playback-source entries (e.g. `source:<instanceId>`). */
export const SOURCE_CATALOG_PREFIX = "source:" as const;

/** Unified catalog identifier for direct links (direct video URLs, resolved web pages, magnets, and `.torrent` files). */
export const DIRECT_CATALOG = "direct" as const;

/** Internal URI scheme for locally cached or user-picked covers managed by the native Cover Engine. */
export const NTV_COVER_SCHEME = "ntv-cover://" as const;

const COVER_KEY_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/** Supported self-contained direct item ID kinds under `catalog: "direct"`. */
export type DirectItemKind = "url" | "page" | "magnet" | "torrent";

/** Parsed components of a self-contained `direct` item ID. */
export interface ParsedDirectItemId {
  kind: DirectItemKind;
  value: string;
}

const DIRECT_ID_PREFIXES: readonly { kind: DirectItemKind; prefix: string }[] = [
  { kind: "url", prefix: "url:" },
  { kind: "page", prefix: "page:" },
  { kind: "magnet", prefix: "magnet:" },
  { kind: "torrent", prefix: "torrent:" },
];

// ---------------------------------------------------------------- Non-catalog classification

/** Reports whether `catalog` identifies a playback-source item (`source:<non-empty instanceId>`). */
export function isSourceCatalog(catalog: string): boolean {
  return catalog.startsWith(SOURCE_CATALOG_PREFIX) && catalog.length > SOURCE_CATALOG_PREFIX.length;
}

/** Builds the catalog key `source:<instanceId>` for an unscraped playback-source item. */
export function sourceCatalogKey(instanceId: string): string {
  return `${SOURCE_CATALOG_PREFIX}${instanceId}`;
}

/** Extracts the playback source `instanceId` from `source:<instanceId>`, or `null` for any other catalog. */
export function sourceInstanceFromCatalog(catalog: string): string | null {
  return isSourceCatalog(catalog) ? catalog.slice(SOURCE_CATALOG_PREFIX.length) : null;
}

/** Reports whether `catalog` is the unified `"direct"` catalog. */
export function isDirectCatalog(catalog: string): boolean {
  return catalog === DIRECT_CATALOG;
}

/** Reports whether `catalog` represents a non-catalog item (`source:<instanceId>` or `"direct"`). */
export function isNonCatalog(catalog: string): boolean {
  return isSourceCatalog(catalog) || isDirectCatalog(catalog);
}

// ---------------------------------------------------------------- Direct item IDs

/** Builds a stable self-contained ID for a direct video or playlist URL (`url:<url>`). */
export function directUrlId(url: string): string {
  return `url:${url.trim()}`;
}

/** Builds a stable self-contained ID for a web page URL resolved via a resolver plugin (`page:<url>`). */
export function directPageId(url: string): string {
  return `page:${url.trim()}`;
}

/** Builds a stable self-contained ID for a magnet URI (`magnet:<uri>`). */
export function directMagnetId(uri: string): string {
  return `magnet:${uri.trim()}`;
}

/** Builds a stable self-contained ID for a BitTorrent infoHash (`torrent:<lowercase-infoHash>`). */
export function directTorrentId(infoHash: string): string {
  return `torrent:${infoHash.trim().toLowerCase()}`;
}

/** Parses a self-contained `direct` item ID (`url:`, `page:`, `magnet:`, or `torrent:`), returning `null` if invalid or empty. */
export function parseDirectItemId(id: string): ParsedDirectItemId | null {
  for (const { kind, prefix } of DIRECT_ID_PREFIXES) {
    if (!id.startsWith(prefix)) continue;
    const value = id.slice(prefix.length).trim();
    if (!value) return null;
    return {
      kind,
      value: kind === "torrent" ? value.toLowerCase() : value,
    };
  }
  return null;
}

// ---------------------------------------------------------------- Deterministic cover keys & URIs

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Reports whether `key` satisfies the safe cover cache key constraint (`[a-zA-Z0-9_-]{1,128}`). */
export function isValidCoverKey(key: string): boolean {
  return COVER_KEY_RE.test(key);
}

/** Deterministic safe cover cache key for a playback-source entry `(instanceId, itemId)`. */
export function coverKeyForEntry(instanceId: string, itemId: string): string {
  return `entry_${sha256Hex(`entry\0${instanceId}\0${itemId}`)}`;
}

/** Deterministic safe cover cache key for a `"direct"` catalog item ID. */
export function coverKeyForDirect(directId: string): string {
  return `direct_${sha256Hex(`direct\0${directId}`)}`;
}

/** Formats a validated cover key into an internal `ntv-cover://<key>` URI. */
export function ntvCoverUri(key: string): string {
  if (!isValidCoverKey(key)) {
    throw new Error(`Invalid cover key: ${key}`);
  }
  return `${NTV_COVER_SCHEME}${key}`;
}

/** Extracts and validates the cover key from an `ntv-cover://<key>` URI, returning `null` if malformed or unsafe. */
export function parseNtvCoverUri(uri: string): string | null {
  if (!uri.startsWith(NTV_COVER_SCHEME)) return null;
  const key = uri.slice(NTV_COVER_SCHEME.length);
  return isValidCoverKey(key) ? key : null;
}

/** Reports whether `uri` is a valid `ntv-cover://<key>` URI. */
export function isNtvCoverUri(uri: string): boolean {
  return parseNtvCoverUri(uri) !== null;
}
