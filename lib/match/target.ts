// The match target: the information a media library's detail gives for comparing a playback source.
// Libraries differ (Douban, TMDB, third-party plugins) in what they can give: Douban has a Chinese title, alternative titles and a Douban id while TMDB has the original title, per-region titles and tmdb/imdb ids;
// both have the credits. Whatever there is gets used and a missing item takes no part in the comparison (costing no points).
// A multi-season show (one TMDB entry per show) is matched as the picked season: resource sites list each season as its own film, so the season number and that season's year have to line up
// and the external ids belong to the whole show without naming a season, so they are not used then.
import type { MediaDetail, MediaKind, Season } from "ntv-native";

export interface MatchTarget {
  /** The title (the library's, Chinese where possible). */
  title: string;
  /** The original title; null without one. */
  originalTitle: string | null;
  /** The alternative titles: other translations, traditional Chinese names and so on. */
  aliases: string[];
  year: string | null;
  /** A film or a series; null when unknown. */
  kind: MediaKind | null;
  /** The external ids (`douban`, `tmdb`, `imdb`) used for Chinese CMS matching; empty when a season is picked. */
  ids: Record<string, string>;
  /** Original show-level external ids (`detail.ids`) preserved even when a season is picked, for ID-addressed Stremio addons. */
  showIds?: Record<string, string>;
  /** The names of the directors and the cast. */
  people: string[];
  /** The picked season (used when the title states no season number); null without seasons. */
  season: number | null;
}

/** How many cast members take part: the first few are the most distinctive and resource sites usually list only those. */
const MAX_CAST = 15;

/** A media detail (plus the picked season of a multi-season show) → the match target. */
export function matchTargetOf(detail: MediaDetail, season: Season | null = null): MatchTarget {
  const m = detail.media;
  return {
    title: m.title,
    originalTitle: m.originalTitle ?? null,
    aliases: detail.aliases,
    year: (season ? season.year : null) ?? m.year ?? null,
    kind: m.kind,
    ids: season ? {} : detail.ids,
    showIds: detail.ids,
    people: [...detail.directors, ...detail.cast.slice(0, MAX_CAST)].map((p) => p.name),
    season: season?.number ?? null,
  };
}

/** The title alone (the detail failed to load or the media library plugin is gone). */
export function titleTarget(title: string): MatchTarget {
  return { title, originalTitle: null, aliases: [], year: null, kind: null, ids: {}, showIds: {}, people: [], season: null };
}
