// Favorites: one entry per media (media library plugin + entry), newest first and persisted on the device. A multi-season show is favorited as a whole (without a season number).
import { persisted } from "./persist";
import { isSnapshot, type MediaKey, type MediaSnapshot, sameShow } from "./snapshot";

export interface Favorite {
  media: MediaSnapshot;
  addedAt: number;
}

/** The most entries kept. */
const MAX_ENTRIES = 500;

const state = persisted<Favorite[]>("ntv.favorites.v3", [], parseEntries);

/** Every favorite, newest first. */
export const allFavorites = () => state.get();

/** Whether it is favorited (subscribed where read). */
export const isFavorite = (m: MediaKey) => state.get().some((f) => sameShow(f.media, m));

/** Favorites or unfavorites it, returning whether it is favorited afterwards. */
export function toggleFavorite(media: MediaSnapshot): boolean {
  if (isFavorite(media)) {
    removeFavorite(media);
    return false;
  }
  state.update((list) => [{ media, addedAt: Date.now() }, ...list].slice(0, MAX_ENTRIES));
  return true;
}

export function removeFavorite(m: MediaKey) {
  state.update((list) => list.filter((f) => !sameShow(f.media, m)));
}

/** Re-inserts a removed entry at the front (undo a remove). */
export function addFavoriteBack(entry: Favorite) {
  // Only re-add when the user hasn't favorited it again in the meantime
  if (!isFavorite(entry.media)) {
    state.update((list) => [entry, ...list].slice(0, MAX_ENTRIES));
  }
}

export function clearFavorites() {
  state.set([]);
}

function isFavoriteEntry(value: unknown): value is Favorite {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return isSnapshot(v.media) && typeof v.addedAt === "number";
}

/** Validates the stored data: not an array is dropped entirely and individually damaged entries are skipped. */
function parseEntries(raw: unknown): Favorite[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(isFavoriteEntry).slice(0, MAX_ENTRIES);
}
