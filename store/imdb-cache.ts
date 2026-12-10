// Bounded persisted LRU cache for Douban/catalog -> IMDb ID resolution ("ntv.imdb-bridge.v1").
// Keeps up to 500 entries with a 30-day positive TTL (resolved `tt...` IDs) and a 24-hour
// negative TTL (confirmed misses). Transient network/cancellation errors are never cached.
import { untracked } from "nsh";
import { Stremio, type StremioImdbResolveRequest } from "ntv-native";
import { persisted } from "./persist";

/** Maximum number of entries retained in LRU insertion order. */
export const IMDB_CACHE_MAX_ENTRIES = 500;
/** TTL for positive IMDb ID resolutions (30 days). */
export const IMDB_POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** TTL for negative (`null`) resolutions (24 hours). */
export const IMDB_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;

/** One cached IMDb resolution record. */
export interface ImdbCacheEntry {
  imdbId: string | null;
  expiresAt: number;
}

type ImdbCacheMap = Record<string, ImdbCacheEntry>;

const STORAGE_KEY = "ntv.imdb-bridge.v1";

const state = persisted<ImdbCacheMap>(STORAGE_KEY, {}, parseImdbCache);

/** In-flight resolution promises keyed by normalized cache key (coalesces concurrent calls without custom tokens). */
const inflight = new Map<string, Promise<string | null>>();

/** Formats a canonical cache key for a catalog media item (e.g. `douban:1292052`). */
export function imdbBridgeKey(catalog: string, id: string): string {
  return `${catalog.trim().toLowerCase()}:${id.trim()}`;
}

function normalizeCacheKey(raw: string): string {
  return raw.trim();
}

function normalizeImdbId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

/** Whether startup hydration from Storage has finished. */
export const imdbCacheLoaded = (): boolean => state.loaded();

/** Number of entries currently stored in the IMDb bridge cache (subscribed where read). */
export const imdbCacheSize = (): number => Object.keys(state.get()).length;

/**
 * Reads a fresh cached IMDb resolution for `cacheKey` without mutating state.
 * Returns:
 * - `string` (`tt...`) on a fresh positive hit
 * - `null` on a fresh negative hit
 * - `undefined` on a cache miss or expired entry
 */
export function getCachedImdbId(cacheKey: string, now = Date.now()): string | null | undefined {
  const key = normalizeCacheKey(cacheKey);
  if (!key) return undefined;
  const entry = state.get()[key];
  if (!entry || entry.expiresAt <= now) return undefined;
  return entry.imdbId;
}

/**
 * Inserts or updates `cacheKey` at the most-recently-used position with a 30d positive / 24h negative TTL,
 * pruning expired entries and evicting the oldest entries past `IMDB_CACHE_MAX_ENTRIES`.
 */
export function setCachedImdbId(cacheKey: string, imdbId: string | null, now = Date.now()): void {
  const key = normalizeCacheKey(cacheKey);
  if (!key) return;
  const normalized = normalizeImdbId(imdbId);
  const ttl = normalized !== null ? IMDB_POSITIVE_TTL_MS : IMDB_NEGATIVE_TTL_MS;
  const entry: ImdbCacheEntry = { imdbId: normalized, expiresAt: now + ttl };

  state.update((map) => {
    const next: ImdbCacheMap = {};
    for (const [k, v] of Object.entries(map)) {
      if (k !== key && v.expiresAt > now) next[k] = v;
    }
    next[key] = entry;
    const keys = Object.keys(next);
    for (let i = 0; i < keys.length - IMDB_CACHE_MAX_ENTRIES; i++) {
      delete next[keys[i]];
    }
    return next;
  });
}

/** Moves an existing fresh entry to the most-recently-used tail without changing its TTL. */
function touchCacheKey(key: string, now: number): void {
  state.update((map) => {
    const entry = map[key];
    if (!entry || entry.expiresAt <= now) return map;
    const keys = Object.keys(map);
    if (keys[keys.length - 1] === key) return map;
    const next: ImdbCacheMap = {};
    for (const [k, v] of Object.entries(map)) {
      if (k !== key && v.expiresAt > now) next[k] = v;
    }
    next[key] = entry;
    return next;
  });
}

/** Removes a single entry from the IMDb bridge cache. */
export function removeCachedImdbId(cacheKey: string): void {
  const key = normalizeCacheKey(cacheKey);
  if (!key) return;
  state.update((map) => {
    if (!(key in map)) return map;
    const { [key]: _removed, ...rest } = map;
    return rest;
  });
}

/** Clears every entry from the IMDb bridge cache. */
export function clearImdbCache(): void {
  state.set({});
}

/**
 * Resolves a catalog item's IMDb ID via the bounded persisted LRU cache and `Stremio.resolveImdbId`.
 *
 * - Returns fresh cached hits (`tt...`) and cached misses (`null`) immediately and promotes LRU recency.
 * - Coalesces concurrent uncancellable lookups for the same `cacheKey`.
 * - Rejections (network error or cancellation) are propagated and never cached.
 */
export async function resolveCachedImdbId(
  cacheKey: string,
  req: StremioImdbResolveRequest,
  token?: string | null,
): Promise<string | null> {
  const key = normalizeCacheKey(cacheKey);
  if (!key) {
    return normalizeImdbId(await Stremio.resolveImdbId(req, token));
  }

  const now = Date.now();
  const cached = untracked(() => getCachedImdbId(key, now));
  if (cached !== undefined) {
    touchCacheKey(key, now);
    return cached;
  }

  const cancelToken = token?.trim() ? token : undefined;
  if (!cancelToken) {
    const existing = inflight.get(key);
    if (existing) return existing;
  }

  const promise: Promise<string | null> = Stremio.resolveImdbId(req, cancelToken).then(
    (resolved) => {
      if (!cancelToken && inflight.get(key) === promise) inflight.delete(key);
      const normalized = normalizeImdbId(resolved);
      setCachedImdbId(key, normalized);
      return normalized;
    },
    (err) => {
      if (!cancelToken && inflight.get(key) === promise) inflight.delete(key);
      throw err;
    },
  );

  if (!cancelToken) {
    inflight.set(key, promise);
  }

  return promise;
}

// ---------------------------------------------------------------- Storage validation

function parseEntry(raw: unknown): ImdbCacheEntry | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (v.imdbId !== null && typeof v.imdbId !== "string") return null;
  if (typeof v.expiresAt !== "number" || !Number.isFinite(v.expiresAt)) return null;
  return {
    imdbId: normalizeImdbId(v.imdbId),
    expiresAt: v.expiresAt,
  };
}

/** Validates persisted cache map: non-objects are dropped, expired or malformed entries are skipped, and size is capped. */
function parseImdbCache(raw: unknown): ImdbCacheMap | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const now = Date.now();
  const entries: Array<[string, ImdbCacheEntry]> = [];
  for (const [rawKey, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = normalizeCacheKey(rawKey);
    if (!key) continue;
    const entry = parseEntry(value);
    if (!entry || entry.expiresAt <= now) continue;
    entries.push([key, entry]);
  }
  const kept = entries.slice(-IMDB_CACHE_MAX_ENTRIES);
  const out: ImdbCacheMap = {};
  for (const [k, v] of kept) out[k] = v;
  return out;
}
