// The library's poster wall: the films scanned (across the playback sources) are grouped into posters by "the media matched". Pure functions, with the UI in pages/Library.
//
// - Films scraped to (or matched by hand with) the same media (media library plugin + entry id + season) go together, so a film in both Quark and WebDAV gets one poster
//   and opening it asks which source to play from;
// - unscraped ones go together by "normalized title + year + kind" with the source's poster (usually absent, so they are drawn as text posters);
// - one film on one source (found by two nested library directories) counts once;
// - sorted by most recently added (the time of the earliest scanned film in a poster, newest first) and by title within the same time.
import type { LibraryEntry, ScrapedMedia } from "../../store/library-index";
import { t } from "../i18n";
import { normalizeName } from "../match/title";

/** The media a film matched: undefined while unscraped (queued) and a null media when scraped without a match. */
export type Resolution = { catalog: string; media: ScrapedMedia | null; season: number | null } | undefined;

export interface WallTile {
  key: string;
  title: string;
  year: string | null;
  poster: string | null;
  /** The media library plugin the poster comes from (for the Referer of the image load); null for the source's own poster. */
  posterCatalog: string | null;
  kind: "movie" | "tv" | null;
  /** The media matched; without one, opening it leads to picking by hand. */
  match: { catalog: string; media: ScrapedMedia; season: number | null } | null;
  /** Some are still unscraped (which only matters for posters without a match). */
  pending: boolean;
  /** This film on each playback source. */
  entries: LibraryEntry[];
  addedAt: number;
}

/** Cached Chinese collator when supported by Intl; falls back to fast code-unit comparison (matches QuickJS localeCompare). */
const zhCollator: Intl.Collator | null =
  typeof Intl !== "undefined" && typeof Intl.Collator === "function" ? new Intl.Collator("zh") : null;

const compareTitle = (a: string, b: string) => (zhCollator ? zhCollator.compare(a, b) : a < b ? -1 : a > b ? 1 : 0);
const compareTile = (a: WallTile, b: WallTile) => b.addedAt - a.addedAt || compareTitle(a.title, b.title);

export function buildWall(entries: readonly LibraryEntry[], resolve: (entry: LibraryEntry) => Resolution): WallTile[] {
  const tiles = new Map<string, WallTile>();
  for (const entry of entries) {
    const r = resolve(entry);
    const media = r?.media ?? null;
    const key = media
      ? `m|${r!.catalog}|${media.id}|${r!.season ?? ""}`
      : `t|${normalizeName(entry.title)}|${entry.year ?? ""}|${entry.kind ?? ""}`;
    const tile = tiles.get(key);
    if (tile) {
      if (tile.entries.some((e) => e.instance === entry.instance && e.itemId === entry.itemId)) continue;
      tile.entries.push(entry);
      if (entry.addedAt < tile.addedAt) tile.addedAt = entry.addedAt;
      if (r === undefined) tile.pending = true;
      if (!tile.poster && entry.poster) tile.poster = entry.poster;
      continue;
    }
    const season = media ? r!.season : null;
    tiles.set(key, {
      key,
      title: media ? (season ? `${media.title} ${t("media.season", { number: season })}` : media.title) : entry.title,
      year: media?.year ?? entry.year,
      poster: media?.poster ?? entry.poster,
      posterCatalog: media?.poster ? r!.catalog : null,
      kind: media?.kind ?? entry.kind,
      match: media ? { catalog: r!.catalog, media, season } : null,
      pending: r === undefined,
      entries: [entry],
      addedAt: entry.addedAt,
    });
  }
  const result = Array.from(tiles.values());
  if (result.length > 1) result.sort(compareTile);
  return result;
}
