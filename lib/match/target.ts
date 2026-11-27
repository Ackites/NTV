// The match target: the information a media library's detail gives for comparing a playback source.
// Libraries differ (Douban, TMDB, third-party plugins) in what they can give: Douban has a Chinese title, alternative titles and a Douban id while TMDB has the original title, per-region titles and tmdb/imdb ids;
// both have the credits. Whatever there is gets used and a missing item takes no part in the comparison (costing no points).
import type { MediaDetail } from "ntv-native";

export interface MatchTarget {
  /** The title (the library's, Chinese where possible). */
  title: string;
  /** The original title; null without one. */
  originalTitle: string | null;
  /** The alternative titles: other translations, traditional Chinese names and so on. */
  aliases: string[];
  year: string | null;
  /** A film or a series; null when unknown. */
  kind: "movie" | "tv" | null;
  /** The external ids (`douban`, `tmdb`, `imdb`). */
  ids: Record<string, string>;
  /** The names of the directors and the cast. */
  people: string[];
}

/** How many cast members take part: the first few are the most distinctive and resource sites usually list only those. */
const MAX_CAST = 15;

export function matchTargetOf(detail: MediaDetail): MatchTarget {
  const m = detail.media;
  return {
    title: m.title,
    originalTitle: m.originalTitle ?? null,
    aliases: detail.aliases,
    year: m.year ?? null,
    kind: m.kind === "movie" || m.kind === "tv" ? m.kind : null,
    ids: detail.ids,
    people: [...detail.directors, ...detail.cast.slice(0, MAX_CAST)].map((p) => p.name),
  };
}

/** The title alone (the detail failed to load or the media library plugin is gone). */
export function titleTarget(title: string): MatchTarget {
  return { title, originalTitle: null, aliases: [], year: null, kind: null, ids: {}, people: [] };
}
