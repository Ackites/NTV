import type { Media } from "ntv-native";

export interface MediaKey {
  ext: string;
  id: string;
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

export const sameMedia = (a: MediaKey, b: MediaKey) => a.ext === b.ext && a.id === b.id;

export function snapshotOf(ext: string, m: Media): MediaSnapshot {
  return {
    ext,
    id: m.id,
    title: m.title,
    poster: m.poster ?? null,
    backdrop: m.backdrop ?? null,
    year: m.year ?? null,
    rating: m.rating ?? null,
  };
}

const optionalString = (v: unknown) => typeof v === "string" || v === null;

/** Validates a snapshot read from storage. */
export function isSnapshot(value: unknown): value is MediaSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.ext === "string" &&
    typeof v.id === "string" &&
    typeof v.title === "string" &&
    optionalString(v.poster) &&
    optionalString(v.backdrop) &&
    optionalString(v.year) &&
    (typeof v.rating === "number" || v.rating === null)
  );
}
