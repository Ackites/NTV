import { persisted } from "./persist";

export interface Favorite {
  api: string;
  vodId: string;
  name: string;
  pic: string | null;
  remarks: string | null;
  addedAt: number;
}

/** The most entries kept. */
const MAX_ENTRIES = 500;

const state = persisted<Favorite[]>("ntv.favorites.v1", [], parseEntries);

const same = (f: Favorite, api: string, vodId: string) => f.api === api && f.vodId === vodId;

/** Every favorite, newest first. */
export const allFavorites = () => state.get();

/** Whether it is favorited (subscribed where read). */
export const isFavorite = (api: string, vodId: string) => state.get().some((f) => same(f, api, vodId));

/** Favorites or unfavorites it, returning whether it is favorited afterwards. */
export function toggleFavorite(entry: Omit<Favorite, "addedAt">): boolean {
  if (isFavorite(entry.api, entry.vodId)) {
    removeFavorite(entry.api, entry.vodId);
    return false;
  }
  state.update((list) => [{ ...entry, addedAt: Date.now() }, ...list].slice(0, MAX_ENTRIES));
  return true;
}

export function removeFavorite(api: string, vodId: string) {
  state.update((list) => list.filter((f) => !same(f, api, vodId)));
}

export function clearFavorites() {
  state.set([]);
}

const optionalString = (v: unknown) => typeof v === "string" || v === null;

function isFavoriteEntry(value: unknown): value is Favorite {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.api === "string" &&
    typeof v.vodId === "string" &&
    typeof v.name === "string" &&
    optionalString(v.pic) &&
    optionalString(v.remarks) &&
    typeof v.addedAt === "number"
  );
}

/** Validates the stored data: not an array is dropped entirely and individually damaged entries are skipped. */
function parseEntries(raw: unknown): Favorite[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(isFavoriteEntry).slice(0, MAX_ENTRIES);
}
