// Reactive localized labels and collision-free disambiguation for Stremio media types,
// catalog identifiers, directory sources, and catalog titles across Home, Discover, Search,
// Catalogs management, and Addon Detail screens.
//
// Every formatter calls `t(...)` at invocation time so live `en` <-> `zh` switches re-render
// immediately without storing stale pre-formatted strings in persisted stores.
import { t } from "./i18n";

/** Minimal catalog metadata needed to format a disambiguated display title. */
export interface StremioCatalogLabelEntry {
  title?: string | null;
  type: string;
  catalogId: string;
  instanceId: string;
  addonName?: string | null;
}

/** Display options for `formatStremioCatalogTitle`. */
export interface StremioCatalogTitleOptions {
  /** Whether to include the localized content type (e.g. `Popular · 电影`). Defaults to `true`. */
  includeType?: boolean;
  /** Whether to prefix the owning addon name (e.g. `Cinemeta · Popular · 电影`). Defaults to `false`. */
  includeAddonName?: boolean;
}

const KNOWN_ACRONYMS: Record<string, string> = {
  tv: "TV",
  imdb: "IMDb",
  tmdb: "TMDB",
  hd: "HD",
  uhd: "UHD",
  vod: "VOD",
  iptv: "IPTV",
  id: "ID",
  rss: "RSS",
  url: "URL",
};

/**
 * Splits a `camelCase`, `snake_case`, or `kebab-case` identifier into clean title-cased words,
 * preserving established acronyms (`TV`, `IMDb`, `TMDB`, etc.) and non-ASCII text unchanged.
 */
function humanizeIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const separated = trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!separated) return trimmed;
  return separated
    .split(" ")
    .map((word) => {
      const lower = word.toLowerCase();
      if (lower in KNOWN_ACRONYMS) return KNOWN_ACRONYMS[lower];
      if (!word) return "";
      const first = word[0];
      return first >= "a" && first <= "z" ? first.toUpperCase() + word.slice(1) : word;
    })
    .join(" ");
}

/**
 * Formats a Stremio content type (`all`, `movie`, `series`, `anime`, `channel`, `tv`,
 * `podcasts`, `other`, or a custom addon type) using localized UI labels when known.
 */
export function formatStremioType(type: string): string {
  const trimmed = type.trim();
  if (!trimmed) return "";
  // Note: `stremio.type.misc` is used instead of `.other` because `tools/locales.mjs`
  // treats `.one` / `.other` suffixes strictly as plural translation pairs.
  switch (trimmed.toLowerCase()) {
    case "all":
      return t("stremio.type.all");
    case "movie":
      return t("stremio.type.movie");
    case "series":
      return t("stremio.type.series");
    case "anime":
      return t("stremio.type.anime");
    case "channel":
      return t("stremio.type.channel");
    case "tv":
      return t("stremio.type.tv");
    case "podcast":
    case "podcasts":
      return t("stremio.type.podcasts");
    case "other":
      return t("stremio.type.misc");
    default:
      return humanizeIdentifier(trimmed);
  }
}

/**
 * Formats a Stremio catalog identifier (`top`, `year`, `imdbRating`, `last-videos`,
 * `calendar-videos`, or custom IDs) into a concise localized or humanized disambiguation label.
 */
export function formatStremioCatalogId(catalogId: string): string {
  const trimmed = catalogId.trim();
  if (!trimmed) return "";
  const compact = trimmed.toLowerCase().replace(/[\s_-]+/g, "");
  switch (compact) {
    case "top":
      return t("stremio.catalogId.top");
    case "year":
      return t("stremio.catalogId.year");
    case "imdbrating":
      return t("stremio.catalogId.imdbRating");
    case "lastvideos":
      return t("stremio.catalogId.lastVideos");
    case "calendarvideos":
      return t("stremio.catalogId.calendarVideos");
    default:
      return humanizeIdentifier(trimmed);
  }
}

/**
 * Formats an addon directory source label (`community`, `official`, or custom directory names),
 * localizing standard Stremio directory identifiers while preserving custom third-party names.
 */
export function formatStremioDirectoryName(catalogId: string, name?: string | null): string {
  const trimmedName = name?.trim() ?? "";
  const lowerId = catalogId.trim().toLowerCase();
  const lowerName = trimmedName.toLowerCase();
  if (lowerId === "community" && (!trimmedName || lowerName === "community")) {
    return t("stremio.directory.community");
  }
  if (lowerId === "official" && (!trimmedName || lowerName === "official")) {
    return t("stremio.directory.official");
  }
  return trimmedName || humanizeIdentifier(catalogId);
}

function baseTitleOf(entry: StremioCatalogLabelEntry): string {
  return entry.title?.trim() || entry.catalogId.trim();
}

function entryIdentityKey(entry: StremioCatalogLabelEntry): string {
  return `${entry.instanceId}|${entry.type.trim().toLowerCase()}|${entry.catalogId.trim()}`;
}

function deduplicateSiblings(
  entry: StremioCatalogLabelEntry,
  siblings: readonly StremioCatalogLabelEntry[],
): StremioCatalogLabelEntry[] {
  const seen = new Set<string>();
  const out: StremioCatalogLabelEntry[] = [];
  const add = (item: StremioCatalogLabelEntry) => {
    const key = entryIdentityKey(item);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  for (const item of siblings) add(item);
  add(entry);
  return out;
}

/**
 * Computes the base + optional localized type + same-addon `catalogId` disambiguation label
 * for `item` against deduplicated `allEntries` (before cross-addon name disambiguation).
 */
function labelBeforeAddon(
  item: StremioCatalogLabelEntry,
  allEntries: readonly StremioCatalogLabelEntry[],
  includeType: boolean,
): string {
  const base = baseTitleOf(item);
  const parts: string[] = base ? [base] : [];
  const lowerBase = base.toLowerCase();
  const lowerType = item.type.trim().toLowerCase();

  const typeLabel = includeType ? formatStremioType(item.type) : "";
  if (typeLabel && typeLabel.toLowerCase() !== lowerBase) {
    parts.push(typeLabel);
  }

  // Disambiguate catalogs within the same addon & type sharing the same base title
  // (e.g. Cinemeta's `year` vs `imdbRating` when both declare `Featured`).
  const sameScopeCollisions = allEntries.filter(
    (other) =>
      other.instanceId === item.instanceId &&
      other.type.trim().toLowerCase() === lowerType &&
      baseTitleOf(other).toLowerCase() === lowerBase &&
      other.catalogId.trim() !== item.catalogId.trim(),
  );

  if (sameScopeCollisions.length > 0) {
    const formattedId = formatStremioCatalogId(item.catalogId);
    const formattedCollides = sameScopeCollisions.some(
      (other) => formatStremioCatalogId(other.catalogId).toLowerCase() === formattedId.toLowerCase(),
    );
    const qualifier = formattedCollides ? item.catalogId.trim() : formattedId;
    if (
      qualifier &&
      qualifier.toLowerCase() !== lowerBase &&
      qualifier.toLowerCase() !== typeLabel.toLowerCase()
    ) {
      parts.push(qualifier);
    }
  }

  return parts.join(" · ");
}

/**
 * Formats a clear, localized, collision-free Stremio catalog display title.
 *
 * - Starts from `entry.title || entry.catalogId`.
 * - Appends localized `formatStremioType(entry.type)` when `includeType !== false` and distinct from base.
 * - Appends `formatStremioCatalogId(entry.catalogId)` when multiple catalogs in the same addon and type
 *   share the same base title (e.g. `Featured · 电影 · 年份` vs `Featured · 电影 · IMDb 评分`).
 * - Prefixes `addonName` when `includeAddonName` is set, or appends `addonName` when another addon
 *   in `siblings` produces the same formatted label.
 */
export function formatStremioCatalogTitle(
  entry: StremioCatalogLabelEntry,
  siblings: readonly StremioCatalogLabelEntry[],
  options?: StremioCatalogTitleOptions,
): string {
  const includeType = options?.includeType !== false;
  const includeAddonName = options?.includeAddonName === true;
  const allEntries = deduplicateSiblings(entry, siblings);

  const label = labelBeforeAddon(entry, allEntries, includeType);
  const addonName = entry.addonName?.trim() ?? "";
  const lowerBase = baseTitleOf(entry).toLowerCase();

  if (includeAddonName) {
    if (addonName && addonName.toLowerCase() !== lowerBase) {
      return label ? `${addonName} · ${label}` : addonName;
    }
    return label;
  }

  if (addonName && addonName.toLowerCase() !== lowerBase) {
    const lowerLabel = label.toLowerCase();
    const crossAddonCollision = allEntries.some(
      (other) =>
        other.instanceId !== entry.instanceId &&
        labelBeforeAddon(other, allEntries, includeType).toLowerCase() === lowerLabel,
    );
    if (crossAddonCollision) {
      return label ? `${label} · ${addonName}` : addonName;
    }
  }

  return label;
}
