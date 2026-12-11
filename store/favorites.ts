// Favorites: one entry per media (media library plugin + entry), newest first and persisted on the device. A multi-season show is favorited as a whole (without a season number).
// Lightweight 90-day deletion tombstones are persisted alongside favorites so cross-device sync propagates removals cleanly instead of resurrecting deleted shows.
import { batch, computed, untracked } from "nsh";
import { persisted } from "./persist";
import { isSnapshot, type MediaKey, type MediaSnapshot, sameShow, showKeyOf } from "./snapshot";

export interface Favorite {
  media: MediaSnapshot;
  addedAt: number;
}

/** Map of `showKeyOf(media)` -> Unix timestamp (ms) when the favorite was removed. */
export type FavoriteTombstones = Record<string, number>;

/** The most entries kept. */
const MAX_ENTRIES = 500;
/** Deletion tombstones live for 90 days before pruning during export/merge/restore. */
export const FAVORITE_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Upper bound on stored tombstones to keep device Storage compact. */
const MAX_TOMBSTONES = 2000;

const state = persisted<Favorite[]>("ntv.favorites.v3", [], parseEntries);
const tombstones = persisted<FavoriteTombstones>("ntv.favorites.tombstones.v1", {}, parseFavoriteTombstones);

const favoriteKeys = computed(() => new Set(state.get().map((f) => showKeyOf(f.media))));

/** Number of favorited shows (equality-deduplicated). */
export const favoritesCount = computed(() => state.get().length);

/** Every favorite, newest first. */
export const allFavorites = () => state.get();

/** Whether it is favorited in O(1) (subscribed where read). */
export const isFavorite = (m: MediaKey) => favoriteKeys().has(showKeyOf(m));

/** Current local favorite deletion tombstones (subscribed where read). */
export const favoriteTombstones = (): FavoriteTombstones => tombstones.get();

/** Favorites or unfavorites it, returning whether it is favorited afterwards. */
export function toggleFavorite(media: MediaSnapshot): boolean {
  if (isFavorite(media)) {
    removeFavorite(media);
    return false;
  }
  const key = showKeyOf(media);
  const now = Date.now();
  batch(() => {
    state.update((list) => [{ media, addedAt: now }, ...list].slice(0, MAX_ENTRIES));
    tombstones.update((map) => {
      if (!(key in map)) return map;
      const { [key]: _removed, ...rest } = map;
      return rest;
    });
  });
  return true;
}

export function removeFavorite(m: MediaKey) {
  const key = showKeyOf(m);
  if (!untracked(favoriteKeys).has(key)) return;
  const now = Date.now();
  batch(() => {
    state.update((list) => list.filter((f) => !sameShow(f.media, m)));
    tombstones.update((map) => {
      const next = pruneFavoriteTombstones(map, now);
      next[key] = now;
      return capTombstones(next);
    });
  });
}

/** Re-inserts a removed entry at the front (undo a remove) and clears its deletion tombstone. */
export function addFavoriteBack(entry: Favorite) {
  // Only re-add when the user hasn't favorited it again in the meantime
  if (isFavorite(entry.media)) return;
  const key = showKeyOf(entry.media);
  batch(() => {
    state.update((list) => [entry, ...list].slice(0, MAX_ENTRIES));
    tombstones.update((map) => {
      if (!(key in map)) return map;
      const { [key]: _removed, ...rest } = map;
      return rest;
    });
  });
}

/** Clears every favorite and records deletion tombstones so removals propagate on sync. */
export function clearFavorites() {
  const current = untracked(state.get);
  const now = Date.now();
  batch(() => {
    if (current.length > 0) {
      tombstones.update((map) => {
        const next = pruneFavoriteTombstones(map, now);
        for (const fav of current) next[showKeyOf(fav.media)] = now;
        return capTombstones(next);
      });
    }
    state.set([]);
  });
}

/** Drops all recorded deletion tombstones (used by tests or full reset). */
export function clearFavoriteTombstones(): void {
  tombstones.set({});
}

/** Returns a pruned copy of `map`, dropping invalid timestamps and entries older than 90 days relative to `now`. */
export function pruneFavoriteTombstones(map: Readonly<FavoriteTombstones>, now = Date.now()): FavoriteTombstones {
  const out: FavoriteTombstones = {};
  for (const [key, deletedAt] of Object.entries(map)) {
    if (!key || typeof deletedAt !== "number" || !Number.isFinite(deletedAt) || deletedAt <= 0) continue;
    if (now - deletedAt > FAVORITE_TOMBSTONE_TTL_MS) continue;
    out[key] = deletedAt;
  }
  return out;
}

/** Exports active (non-expired) deletion tombstones for backup/sync without subscribing. */
export function exportFavoriteTombstones(now = Date.now()): FavoriteTombstones {
  return pruneFavoriteTombstones(untracked(tombstones.get), now);
}

/** Replaces local deletion tombstones from a validated backup/merge payload (pruning expired entries). */
export function restoreFavoriteTombstones(next: Readonly<FavoriteTombstones>, now = Date.now()): void {
  const parsed = parseFavoriteTombstones(next);
  if (!parsed) return;
  tombstones.set(capTombstones(pruneFavoriteTombstones(parsed, now)));
}

function capTombstones(map: FavoriteTombstones): FavoriteTombstones {
  const entries = Object.entries(map);
  if (entries.length <= MAX_TOMBSTONES) return map;
  entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out: FavoriteTombstones = {};
  for (let i = 0; i < MAX_TOMBSTONES; i++) {
    out[entries[i][0]] = entries[i][1];
  }
  return out;
}

function isFavoriteEntry(value: unknown): value is Favorite {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return isSnapshot(v.media) && typeof v.addedAt === "number";
}

/** Validates the stored data: not an array is dropped entirely and individually damaged entries are skipped. */
function parseEntries(raw: unknown): Favorite[] | null {
  return Array.isArray(raw) ? raw.filter(isFavoriteEntry).slice(0, MAX_ENTRIES) : null;
}

/** Validates a favorite tombstones map: non-objects return null; invalid entries are skipped. */
export function parseFavoriteTombstones(raw: unknown): FavoriteTombstones | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: FavoriteTombstones = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key) continue;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      out[key] = value;
    }
  }
  return out;
}
