// Pure domain helpers for Stremio catalog identifiers, item IDs, resource/idPrefixes routing,
// episode video ID formatting, and catalog extra capability inspection.
import type { StremioCatalogSpec, StremioManifest } from "ntv-native";

/** Catalog prefix distinguishing Stremio addon items from built-in/JS NTV catalog plugins. */
export const STREMIO_CATALOG_PREFIX = "stremio:";

/**
 * Matches already-qualified episode video IDs so `buildStremioVideoId` passes them through untouched:
 * - IMDb episode video IDs (`tt0903747:1:2`)
 * - Namespaced episode video IDs (`kitsu:123:5`, `tmdb:1399:1:2`, `tvdb:81189:2:4`)
 */
const EXPLICIT_EPISODE_VIDEO_ID = /^(?:tt\d+:\d+:\d+|[^:]+:[^:]+:\d+(?::\d+)?)$/;

/** Parsed `<type>/<id>` Stremio item identifier. */
export interface ParsedStremioItemId {
  type: string;
  id: string;
}

/** Reports whether `catalog` refers to a Stremio addon instance (`stremio:<instanceId>`). */
export function isStremioCatalog(catalog: string): boolean {
  return catalog.startsWith(STREMIO_CATALOG_PREFIX) && catalog.length > STREMIO_CATALOG_PREFIX.length;
}

/** Builds the NTV `MediaKey.catalog` string for a Stremio addon instance. */
export function stremioCatalogKey(instanceId: string): string {
  return `${STREMIO_CATALOG_PREFIX}${instanceId}`;
}

/** Extracts the Stremio `instanceId` from a `stremio:<instanceId>` catalog key, or null. */
export function stremioInstanceFromCatalog(catalog: string): string | null {
  return isStremioCatalog(catalog) ? catalog.slice(STREMIO_CATALOG_PREFIX.length) : null;
}

/** Formats a Stremio `(type, id)` pair as an NTV `MediaKey.id` (`<type>/<id>`), preserving colons inside `id`. */
export function formatStremioItemId(type: string, id: string): string {
  return `${type}/${id}`;
}

/**
 * Parses an NTV Stremio item ID (`<type>/<id>`) by splitting on the first `/`,
 * preserving colons (`kitsu:123`, `tmdb:550`) and any subsequent slashes inside `id`.
 * Returns null when either side is empty or `/` is missing.
 */
export function parseStremioItemId(raw: string): ParsedStremioItemId | null {
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash >= raw.length - 1) return null;
  const type = raw.slice(0, slash);
  const id = raw.slice(slash + 1);
  return type && id ? { type, id } : null;
}

/**
 * Exact Stremio Protocol v3 resource routing predicate (mirrors Rust `StremioManifest::handles`).
 *
 * Returns true iff `manifest.resources` contains a `StremioResourceSpec` matching `resource` whose
 * effective types (`spec.types` when non-empty, else top-level `manifest.types`) include `type`,
 * AND when `id` is supplied, `id` starts with at least one prefix in `spec.idPrefixes ?? manifest.idPrefixes`
 * (an absent or empty prefix list matches all IDs).
 */
export function addonHandlesResource(
  manifest: StremioManifest,
  resource: string,
  type: string,
  id?: string | null,
): boolean {
  for (const spec of manifest.resources) {
    if (spec.name !== resource) continue;
    const effectiveTypes = spec.types.length > 0 ? spec.types : manifest.types;
    if (!effectiveTypes.includes(type)) continue;
    if (id !== undefined && id !== null) {
      const effectivePrefixes = spec.idPrefixes ?? manifest.idPrefixes;
      if (effectivePrefixes && effectivePrefixes.length > 0) {
        if (!effectivePrefixes.some((prefix) => id.startsWith(prefix))) continue;
      }
    }
    return true;
  }
  return false;
}

/**
 * Builds a Stremio stream/subtitle video ID from `baseId` and optional `(season, episode)`.
 *
 * - Movies, channels, or calls without valid non-negative integer `season` and `episode` pass `baseId` through unchanged.
 * - Explicit episode video IDs (e.g. `tt0903747:1:2`, `kitsu:123:5`, `tmdb:1399:1:2`) pass through unchanged.
 * - Series show IDs (e.g. `tt0903747`, `tmdb:1399`) append `:<season>:<episode>`.
 */
export function buildStremioVideoId(
  baseId: string,
  season?: number | null,
  episode?: number | null,
): string {
  const trimmed = baseId.trim();
  if (!trimmed) return "";
  if (
    season === undefined ||
    season === null ||
    episode === undefined ||
    episode === null ||
    !Number.isInteger(season) ||
    !Number.isInteger(episode) ||
    season < 0 ||
    episode < 0
  ) {
    return trimmed;
  }
  const suffix = `:${season}:${episode}`;
  if (trimmed.endsWith(suffix) || EXPLICIT_EPISODE_VIDEO_ID.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed}${suffix}`;
}

/** Reports whether `catalog` requires a `search` extra parameter (cannot be fetched bare on Home). */
export function catalogRequiresSearch(catalog: StremioCatalogSpec): boolean {
  return catalog.extra.some((extra) => extra.name === "search" && extra.isRequired);
}

/** Reports whether `catalog` accepts a `search` extra parameter. */
export function catalogSupportsSearch(catalog: StremioCatalogSpec): boolean {
  return catalog.extra.some((extra) => extra.name === "search");
}

/** Returns the declared `genre` extra options for `catalog` (empty when absent). */
export function catalogGenres(catalog: StremioCatalogSpec): string[] {
  const genre = catalog.extra.find((extra) => extra.name === "genre");
  return genre ? [...genre.options] : [];
}

/** Reports whether `raw` is a non-empty `stremio://` deep-link URL. */
export function isStremioDeepLink(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^stremio:\/\//i.test(trimmed)) return false;
  const rest = trimmed.slice("stremio://".length).replace(/^\/+/, "");
  return rest.length > 0 && !/\s/.test(trimmed);
}

/** Reports whether `raw` is a Stremio addon URL (`stremio://...` or `http(s)://.../manifest.json`). */
export function isStremioAddonUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (isStremioDeepLink(trimmed)) return true;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.pathname.toLowerCase().endsWith("/manifest.json");
  } catch {
    return false;
  }
}
