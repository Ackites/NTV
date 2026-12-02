// A media snapshot, used by the playback history, the favorites and the "continue watching" cards. It stores only the fields needed to display and to reopen the detail, with the full information fetched from the media library plugin on the detail page.
//
// Seasons: when a media library presents a multi-season show as one entry (TMDB) every season is a separate "film" (with its own source binding, downloads and resume position)
// and the key carries the season number, while the favorites and the intro and end credits skipping go by the whole show (`sameShow`, `showKeyOf`). Libraries such as Douban list each season as its own entry, where the season number is empty.
import type { Media, Season } from "ntv-native";
import { t } from "../lib/i18n";

/** Locating a media: the media library plugin id plus the entry id inside it, with the season number for a multi-season show. */
export interface MediaKey {
  catalog: string;
  id: string;
  /** The season number; empty without seasons. */
  season?: number | null;
}

/** What opening a media detail needs: the location plus the title, poster and backdrop shown before the detail loads (from the card). */
export interface MediaRef extends MediaKey {
  title: string;
  poster?: string | null;
  backdrop?: string | null;
}

export interface MediaSnapshot extends MediaKey {
  title: string;
  poster: string | null;
  backdrop: string | null;
  year: string | null;
  rating: number | null;
}

/** The same show, whatever the season. */
export const sameShow = (a: MediaKey, b: MediaKey) => a.catalog === b.catalog && a.id === b.id;

/** The same film (the same season for a multi-season show). */
export const sameMedia = (a: MediaKey, b: MediaKey) => sameShow(a, b) && (a.season ?? null) === (b.season ?? null);

/** The whole show's string key. */
export const showKeyOf = (m: MediaKey) => `${m.catalog}|${m.id}`;

/** A media's string key (a list key, a binding's storage key), carrying the season number for a multi-season show. */
export const mediaKeyOf = (m: MediaKey) => (m.season ? `${showKeyOf(m)}|s${m.season}` : showKeyOf(m));

/** A season's name: the plugin's, or "Season N" in the language shown without one. A snapshot keeps the title it was taken with. */
export const seasonLabel = (s: Season) => s.title ?? t("media.season", { number: s.number });

/**
 * Builds a snapshot from an entry a media library plugin gives. With a season it is that season: the season name after the title and that season's poster and year.
 */
export function snapshotOf(catalog: string, m: Media, season?: Season | null): MediaSnapshot {
  return {
    catalog,
    id: m.id,
    title: season ? `${m.title} ${seasonLabel(season)}` : m.title,
    poster: season?.poster ?? m.poster ?? null,
    backdrop: m.backdrop ?? null,
    year: season?.year ?? m.year ?? null,
    rating: m.rating ?? null,
    ...(season ? { season: season.number } : {}),
  };
}

const optionalString = (v: unknown) => typeof v === "string" || v === null;

/** Validates a snapshot read from storage. */
export function isSnapshot(value: unknown): value is MediaSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.catalog === "string" &&
    typeof v.id === "string" &&
    typeof v.title === "string" &&
    optionalString(v.poster) &&
    optionalString(v.backdrop) &&
    optionalString(v.year) &&
    (typeof v.rating === "number" || v.rating === null) &&
    (v.season === undefined || v.season === null || (Number.isInteger(v.season) && (v.season as number) > 0))
  );
}
