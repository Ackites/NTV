// The library's poster wall: the films scanned (across the playback sources) are grouped into posters by "the media matched". Pure functions, with the UI in pages/Library.
//
// - Films scraped to (or matched by hand with) the same media (media library plugin + entry id + season) go together, so a film in both Quark and WebDAV gets one poster
//   and opening it asks which source to play from;
// - unscraped ones go together by "normalized title + year + kind" with the source's poster (usually absent, so they are drawn as text posters);
// - one film on one source (found by two nested library directories) counts once;
// - sorted by most recently added (the time of the earliest scanned film in a poster, newest first) and by title within the same time.
import type { LibraryRoot } from "../../store/library";
import type { LibraryEntry, ScrapedMedia } from "../../store/library-index";
import { t } from "../i18n";
import { normalizeName } from "../match/title";

/** The media a film matched: undefined while unscraped (queued) and a null media when scraped without a match. */
export type Resolution = { catalog: string; media: ScrapedMedia | null; season: number | null } | undefined;

/** Filter bucket of a library wall tile: matched movies/series, or unscraped/unmatched `"other"` videos. */
export type WallKind = "movie" | "tv" | "other";

export interface WallTile {
  key: string;
  title: string;
  year: string | null;
  poster: string | null;
  /** The media library plugin the poster comes from (for the Referer of the image load); null for the source's own poster. */
  posterCatalog: string | null;
  kind: WallKind;
  /** Whether this tile matched a catalog entry via automatic scrape or manual match. */
  scraped: boolean;
  /** The media matched; without one, tapping plays directly or opens non-catalog detail. */
  match: { catalog: string; media: ScrapedMedia; season: number | null } | null;
  /** Some entries are still unscraped (false for matched tiles and entries whose root disables scraping). */
  pending: boolean;
  /** This film on each playback source. */
  entries: LibraryEntry[];
  addedAt: number;
}

export interface BuildWallOptions {
  /** Library roots used to determine whether an entry's owning root disables scraping (`scrape === false`). */
  roots?: readonly Pick<LibraryRoot, "instance" | "path" | "scrape">[];
  /** Custom predicate reporting whether metadata scraping is disabled for an entry's root. */
  isScrapeDisabled?: (entry: LibraryEntry) => boolean;
}

/** Cached Chinese collator when supported by Intl; falls back to fast code-unit comparison (matches QuickJS localeCompare). */
const zhCollator: Intl.Collator | null =
  typeof Intl !== "undefined" && typeof Intl.Collator === "function" ? new Intl.Collator("zh") : null;

const compareTitle = (a: string, b: string) => (zhCollator ? zhCollator.compare(a, b) : a < b ? -1 : a > b ? 1 : 0);
const compareTile = (a: WallTile, b: WallTile) => b.addedAt - a.addedAt || compareTitle(a.title, b.title);

function makeScrapeDisabledCheck(options?: BuildWallOptions): ((entry: LibraryEntry) => boolean) | null {
  if (options?.isScrapeDisabled) return options.isScrapeDisabled;
  const roots = options?.roots;
  if (!roots || roots.length === 0) return null;
  let disabled: Set<string> | null = null;
  for (const r of roots) {
    if (r.scrape === false) {
      disabled ??= new Set<string>();
      disabled.add(`${r.instance}|${r.path}`);
    }
  }
  if (!disabled) return null;
  const set = disabled;
  return (entry) => set.has(`${entry.instance}|${entry.root}`);
}

export function buildWall(
  entries: readonly LibraryEntry[],
  resolve: (entry: LibraryEntry) => Resolution,
  options?: BuildWallOptions,
): WallTile[] {
  const isDisabled = makeScrapeDisabledCheck(options);
  const tiles = new Map<string, WallTile>();
  for (const entry of entries) {
    // Manual matches explicitly chosen by the user still apply even on roots with automatic scraping disabled.
    const scrapeDisabled = !entry.manual && (isDisabled ? isDisabled(entry) : false);
    const r = scrapeDisabled ? undefined : resolve(entry);
    const media = r?.media ?? null;
    const scraped = media !== null;
    const entryPending = !scrapeDisabled && r === undefined;
    const key = scraped
      ? `m|${r!.catalog}|${media.id}|${r!.season ?? ""}`
      : `t|${normalizeName(entry.title)}|${entry.year ?? ""}|${entry.kind ?? ""}`;
    const tile = tiles.get(key);
    if (tile) {
      if (tile.entries.some((e) => e.instance === entry.instance && e.itemId === entry.itemId)) continue;
      tile.entries.push(entry);
      if (entry.addedAt < tile.addedAt) tile.addedAt = entry.addedAt;
      if (entryPending) tile.pending = true;
      if (!tile.poster && entry.poster) tile.poster = entry.poster;
      continue;
    }
    const season = scraped ? r!.season : null;
    tiles.set(key, {
      key,
      title: scraped ? (season ? `${media.title} ${t("media.season", { number: season })}` : media.title) : entry.title,
      year: media?.year ?? entry.year,
      poster: media?.poster ?? entry.poster,
      posterCatalog: media?.poster ? r!.catalog : null,
      kind: scraped ? media.kind : "other",
      scraped,
      match: scraped ? { catalog: r!.catalog, media, season } : null,
      pending: entryPending,
      entries: [entry],
      addedAt: entry.addedAt,
    });
  }
  const result = Array.from(tiles.values());
  if (result.length > 1) result.sort(compareTile);
  return result;
}
