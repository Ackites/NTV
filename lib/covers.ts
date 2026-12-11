// 4-layer Cover Engine TypeScript bridge:
// - Layer 1: sidecar images (`http(s)://`, `smb://`, or source-resolved `fid:...`) fetched with
//   dynamic runtime credentials (never persisted in index/history/backups) via `Covers.fetchImage`.
// - Layers 2 & 3: embedded container artwork & keyframe thumbnails extracted via `Covers.extractVideo`
//   only when explicitly opted in (`allowVideoExtract: true` for visible items).
// - Layer 4: persistent custom covers (`saveCustomCover` / `resetCustomCover` / in-player `captureCover`)
//   taking precedence over auto-cached covers and triggering fine-grained reactive UI refreshes.
//
// Invariants:
// - Per-source network concurrency cap = 2 (keyed by source instance ID or `"direct"`).
// - In-flight deduplication by `key` with clean `allowVideoExtract: false -> true` escalation.
// - Session negative cache split by phase (sidecar vs video extraction), invalidated on mutations.
// - Shared byte- and count-bounded LRU Blob URL cache owned solely by this module: URLs are
//   revoked only on cache eviction or explicit invalidation, never on single-consumer unmount.
import { batch, type Signal, signal, untracked } from "nsh";
import { type Episode, Resolvers, type SourceDetail, Sources } from "ntv-native";
import { Covers } from "ntv-player";
import { activate, type Instance, instanceById } from "../store/instances";
import type { LibraryEntry } from "../store/library-index";
import { refOf } from "../store/settings";
import { abortError, createLimiter, joinFlight } from "./async";
import { withCancel } from "./cancel";
import { isDirectTorrentUrl } from "./direct-torrent";
import type { WallTile } from "./library/wall";
import {
  coverKeyForEntry,
  isNtvCoverUri,
  isValidCoverKey,
  NTV_COVER_SCHEME,
  ntvCoverUri,
} from "./non-catalog";
import { canPlay, lineCanPlay, resolverFor } from "./playability";

/** Maximum concurrent remote cover fetches/extractions per playback source instance (or `"direct"`). */
export const COVER_SOURCE_CONCURRENCY = 2;
/** Maximum number of decoded cover `blob:` URLs kept in memory simultaneously. */
export const COVER_BLOB_MAX_ENTRIES = 200;
/** Maximum total decoded image byte budget kept in the `blob:` URL LRU cache (32 MiB). */
export const COVER_BLOB_MAX_BYTES = 32 * 1024 * 1024;
/** Maximum number of recently displayed cover keys tracked for push refresh on `notifyCoverChanged`. */
const MAX_OBSERVED_KEYS = 512;

export interface EnsureEntryCoverOptions {
  /** Allow Layers 2 & 3 video probing & keyframe extraction (set `true` only for visible items). */
  allowVideoExtract?: boolean;
  /** Optional AbortSignal cancelling queued work and plugin calls without negative-caching. */
  signal?: AbortSignal;
}

export interface EnsureDirectCoverOptions {
  /** When `true`, probes `url` with `Covers.extractVideo` instead of `Covers.fetchImage`. */
  isVideo?: boolean;
  /** Optional AbortSignal cancelling queued work without negative-caching. */
  signal?: AbortSignal;
}

interface BlobEntry {
  url: string;
  bytes: number;
}

interface BlobFlight {
  promise: Promise<string | null>;
  waiters: number;
  rev: number;
}

interface EnsureFlight {
  allowVideoExtract: boolean;
  promise: Promise<string | null>;
  waiters: number;
  controller: AbortController;
}

type Limiter = ReturnType<typeof createLimiter>;

// ---------------------------------------------------------------- Module state

/** Global epoch bumped by `clearCoverCache()` so all reactive `coverRevision(key)` readers re-evaluate. */
const cacheEpoch = signal(0);
/** Fine-grained per-key revision signals incremented only when that key's cover changes. */
const keyRevisions = new Map<string, Signal<number>>();
/** Fine-grained per-key cached blob URL signals so `<Artwork>` reacts even on `null -> blob:` transitions. */
const blobSignals = new Map<string, Signal<string | null>>();
/** MRU set of cover keys currently/recently observed by `<Artwork>` / `cachedCoverBlobUrl`. */
const observedKeys = new Set<string>();

/** Shared LRU cache mapping `key -> { url, bytes }` (single owner of `URL.revokeObjectURL`). */
const blobCache = new Map<string, BlobEntry>();
let blobCacheBytes = 0;

/** Active `Covers.get(key)` reads deduplicated by key. */
const blobInFlight = new Map<string, BlobFlight>();
/** Active `ensureEntryCover` / `ensureDirectCover` pipelines deduplicated by key. */
const ensureInFlight = new Map<string, EnsureFlight>();

/** Per-source concurrency limiters (cap = `COVER_SOURCE_CONCURRENCY`). */
const sourceLimiters = new Map<string, Limiter>();

/** Session negative caches split by layer so a Layer 1 miss never blocks a later Layer 2/3 probe. */
const failedSidecarKeys = new Set<string>();
const failedVideoKeys = new Set<string>();

// ---------------------------------------------------------------- Internal reactive & LRU helpers

function getLimiter(sourceKey: string): Limiter {
  let limiter = sourceLimiters.get(sourceKey);
  if (!limiter) {
    limiter = createLimiter(COVER_SOURCE_CONCURRENCY);
    sourceLimiters.set(sourceKey, limiter);
  }
  return limiter;
}

function getRevisionSignal(key: string): Signal<number> {
  let sig = keyRevisions.get(key);
  if (!sig) {
    sig = signal(0);
    keyRevisions.set(key, sig);
  }
  return sig;
}

function getBlobSignal(key: string): Signal<string | null> {
  let sig = blobSignals.get(key);
  if (!sig) {
    sig = signal<string | null>(blobCache.get(key)?.url ?? null);
    blobSignals.set(key, sig);
  }
  return sig;
}

function peekRevision(key: string): number {
  const local = keyRevisions.get(key);
  return (local ? untracked(local) : 0) + untracked(cacheEpoch);
}

function recordObserved(key: string): void {
  if (observedKeys.has(key)) {
    observedKeys.delete(key);
  } else if (observedKeys.size >= MAX_OBSERVED_KEYS) {
    const oldest = observedKeys.values().next().value;
    if (oldest !== undefined) observedKeys.delete(oldest);
  }
  observedKeys.add(key);
}

function touchBlob(key: string, entry: BlobEntry): void {
  blobCache.delete(key);
  blobCache.set(key, entry);
}

function evictBlob(key: string): void {
  const existing = blobCache.get(key);
  if (!existing) return;
  blobCache.delete(key);
  blobCacheBytes = Math.max(0, blobCacheBytes - existing.bytes);
  URL.revokeObjectURL(existing.url);
}

function evictBlobLru(keepKey: string): void {
  if (blobCache.size <= COVER_BLOB_MAX_ENTRIES && blobCacheBytes <= COVER_BLOB_MAX_BYTES) return;
  for (const [key, entry] of blobCache) {
    if (blobCache.size <= COVER_BLOB_MAX_ENTRIES && blobCacheBytes <= COVER_BLOB_MAX_BYTES) break;
    if (key === keepKey || blobCache.size <= 1) continue;
    blobCache.delete(key);
    blobCacheBytes = Math.max(0, blobCacheBytes - entry.bytes);
    blobSignals.get(key)?.set(null);
    URL.revokeObjectURL(entry.url);
  }
}

function detectImageMime(bytes: Uint8Array): string {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x50 &&
    bytes[11] === 0x42
  ) {
    return "image/webp";
  }
  return "image/jpeg";
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const trimmed = base64.trim();
  if (!trimmed) return new Uint8Array(0);
  const buf = Buffer.from(trimmed, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function nonEmptyHeaders(headers?: Record<string, string> | null): Record<string, string> | undefined {
  if (!headers) return undefined;
  let out: Record<string, string> | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (!k || v === undefined || v === null) continue;
    out ??= {};
    out[k] = v;
  }
  return out;
}

function isAbortErr(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

// ---------------------------------------------------------------- URL & dynamic credential helpers

/** Reports whether `url` uses a remote scheme accepted by native `Covers` (`http://`, `https://`, or `smb://`) with a non-empty host. */
export function isRemoteCoverUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    return (scheme === "http:" || scheme === "https:" || scheme === "smb:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Reports whether `poster` represents a source-provided sidecar image reference
 * (`http(s)://`, `smb://`, or a plugin-resolved reference such as `fid:...`), excluding `ntv-cover://`.
 */
export function isSidecarPosterUrl(poster: string | null | undefined): boolean {
  if (!poster) return false;
  const trimmed = poster.trim();
  if (!trimmed || trimmed.startsWith(NTV_COVER_SCHEME)) return false;
  if (isRemoteCoverUrl(trimmed)) return true;
  // Opaque source-resolvable references (e.g. Quark `fid:12345`).
  return /^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(trimmed);
}

function normalizeSmbUrl(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("\\\\") ? `smb://${trimmed.slice(2).replace(/\\/g, "/")}` : trimmed;
}

function sameOriginOrHost(targetUrl: string, baseUrl: string): boolean {
  try {
    const target = new URL(normalizeSmbUrl(targetUrl));
    const base = new URL(normalizeSmbUrl(baseUrl));
    if (target.protocol !== base.protocol) return false;
    if (target.protocol === "smb:") {
      return target.host.toLowerCase() === base.host.toLowerCase();
    }
    return target.origin === base.origin;
  } catch {
    return false;
  }
}

function buildBasicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

/**
 * Computes runtime-only authentication headers for a sidecar cover URL from the owning source instance.
 * Credentials are never persisted on `LibraryEntry.poster` and are restricted to same-origin/host matches.
 */
function dynamicSidecarHeaders(instance: Instance | null, posterUrl: string): Record<string, string> | undefined {
  if (!instance) return undefined;
  const username = instance.config.username;
  if (!username) return undefined;
  const baseUrl = instance.config.url?.trim();
  if (baseUrl && !sameOriginOrHost(posterUrl, baseUrl)) return undefined;
  const isSmb = posterUrl.toLowerCase().startsWith("smb://");
  if (isSmb || instance.plugin === "webdav" || instance.plugin === "smb" || !!baseUrl) {
    return { Authorization: buildBasicAuthHeader(username, instance.config.password ?? "") };
  }
  return undefined;
}

function pickRepresentativeEpisode(detail: SourceDetail | null | undefined): Episode | null {
  if (!detail) return null;
  for (const line of detail.lines) {
    if (!lineCanPlay(line)) continue;
    for (const ep of line.episodes) {
      if (!canPlay(ep) || isDirectTorrentUrl(ep.url)) continue;
      return ep;
    }
  }
  return null;
}

// ---------------------------------------------------------------- Public reactive revision & Blob URL API

/**
 * Reactive Solid/NSH revision counter for a cover key.
 * Increments whenever `notifyCoverChanged(key)` or `clearCoverCache()` runs so UI components and
 * `lib/remote-image.ts` re-render immediately upon cover extraction, custom save, or reset.
 */
export function coverRevision(key: string): number {
  if (!isValidCoverKey(key)) return 0;
  return getRevisionSignal(key)() + cacheEpoch();
}

/**
 * Marks `key` as changed: clears its session negative cache, evicts & revokes any stale `blob:` URL,
 * bumps its reactive revision signal, and triggers a deduplicated background refresh if currently observed by UI.
 */
export function notifyCoverChanged(key: string): void {
  if (!isValidCoverKey(key)) return;
  failedSidecarKeys.delete(key);
  failedVideoKeys.delete(key);
  blobInFlight.delete(key);

  batch(() => {
    evictBlob(key);
    blobSignals.get(key)?.set(null);
    getRevisionSignal(key).update((v) => v + 1);
  });

  if (observedKeys.has(key)) {
    void resolveCoverBlobUrl(key).catch(() => {});
  }
}

/**
 * Synchronously reads an already-decoded cover `blob:` URL from the shared LRU cache while
 * subscribing reactively to `coverRevision(key)` and blob readiness updates.
 */
export function cachedCoverBlobUrl(key: string): string | null {
  if (!isValidCoverKey(key)) return null;
  // Subscribe to both revision mutations and async blob population.
  coverRevision(key);
  const sigUrl = getBlobSignal(key)();
  recordObserved(key);
  const hit = blobCache.get(key);
  if (!hit) return null;
  touchBlob(key, hit);
  return sigUrl ?? hit.url;
}

/**
 * Loads `Covers.get(key)` base64, decodes it into a typed `Blob`, and caches the resulting
 * `URL.createObjectURL` handle in the bounded LRU cache.
 *
 * Callers MUST NOT call `URL.revokeObjectURL` on the returned handle; revocation happens strictly
 * on LRU eviction or explicit invalidation (`notifyCoverChanged` / `clearCoverCache`).
 */
export function resolveCoverBlobUrl(key: string, signal?: AbortSignal): Promise<string | null> {
  if (!isValidCoverKey(key)) return Promise.resolve(null);
  if (signal?.aborted) return Promise.reject(abortError());

  const hit = blobCache.get(key);
  if (hit) {
    touchBlob(key, hit);
    return Promise.resolve(hit.url);
  }

  const currentRev = peekRevision(key);
  const existing = blobInFlight.get(key);
  if (existing && existing.rev === currentRev) {
    return joinFlight(existing, signal, () => {});
  }

  const flight: BlobFlight = { promise: null!, waiters: 0, rev: currentRev };
  flight.promise = loadCoverBlob(key, currentRev).finally(() => {
    if (blobInFlight.get(key) === flight) blobInFlight.delete(key);
  });
  blobInFlight.set(key, flight);
  return joinFlight(flight, signal, () => {});
}

async function loadCoverBlob(key: string, startRev: number, attempt = 0): Promise<string | null> {
  let base64: string | null;
  try {
    base64 = await Covers.get(key);
  } catch {
    return null;
  }

  // If `notifyCoverChanged` or `clearCoverCache` fired while reading, discard stale bytes and retry cleanly.
  if (peekRevision(key) !== startRev) {
    if (attempt >= 2) return null;
    const latestRev = peekRevision(key);
    const active = blobInFlight.get(key);
    if (active && active.rev === latestRev) return active.promise;
    return loadCoverBlob(key, latestRev, attempt + 1);
  }

  if (!base64) {
    blobSignals.get(key)?.set(null);
    return null;
  }

  const bytes = decodeBase64ToBytes(base64);
  if (bytes.byteLength === 0) {
    blobSignals.get(key)?.set(null);
    return null;
  }

  // Re-check before allocating an Object URL in case an invalidation occurred synchronously.
  if (peekRevision(key) !== startRev) {
    if (attempt >= 2) return null;
    const latestRev = peekRevision(key);
    const active = blobInFlight.get(key);
    if (active && active.rev === latestRev) return active.promise;
    return loadCoverBlob(key, latestRev, attempt + 1);
  }

  const blob = new Blob([bytes], { type: detectImageMime(bytes) });
  const blobUrl = URL.createObjectURL(blob);

  const prev = blobCache.get(key);
  if (prev) {
    blobCacheBytes = Math.max(0, blobCacheBytes - prev.bytes);
    URL.revokeObjectURL(prev.url);
  }
  blobCache.delete(key);
  blobCache.set(key, { url: blobUrl, bytes: bytes.byteLength });
  blobCacheBytes += bytes.byteLength;
  evictBlobLru(key);
  blobSignals.get(key)?.set(blobUrl);
  return blobUrl;
}

// ---------------------------------------------------------------- 4-layer cover orchestration

async function resolveSidecarTarget(
  entry: LibraryEntry,
  signal: AbortSignal,
): Promise<{ url: string; headers?: Record<string, string> } | null> {
  const poster = entry.poster?.trim();
  if (!poster || !isSidecarPosterUrl(poster)) return null;

  const saved = untracked(() => instanceById(entry.instance));

  if (isRemoteCoverUrl(poster)) {
    return { url: poster, headers: dynamicSidecarHeaders(saved, poster) };
  }

  // Plugin-specific sidecar reference (e.g. Quark `fid:...`): resolve dynamically via `Sources.resolve`.
  const active = saved ? untracked(() => activate(saved)) : null;
  if (!active) return null;

  const resolved = await withCancel(active.ref, signal, (bound) => Sources.resolve(bound, poster));
  if (signal.aborted || !resolved || !isRemoteCoverUrl(resolved.url)) return null;
  return { url: resolved.url, headers: nonEmptyHeaders(resolved.headers) };
}

async function resolveVideoTarget(
  entry: LibraryEntry,
  signal: AbortSignal,
): Promise<{ url: string; headers?: Record<string, string> } | null> {
  const saved = untracked(() => instanceById(entry.instance));
  const active = saved ? untracked(() => activate(saved)) : null;
  if (!active) return null;

  const detail = await withCancel(active.ref, signal, (bound) => Sources.detail(bound, entry.itemId));
  if (signal.aborted) return null;

  const episode = pickRepresentativeEpisode(detail);
  if (!episode) return null;

  if (episode.playable && isRemoteCoverUrl(episode.url)) {
    return { url: episode.url, headers: nonEmptyHeaders(episode.headers) };
  }

  if (episode.resolve) {
    const resolved = await withCancel(active.ref, signal, (bound) => Sources.resolve(bound, episode.url));
    if (signal.aborted || !resolved || !isRemoteCoverUrl(resolved.url)) return null;
    return {
      url: resolved.url,
      headers: nonEmptyHeaders({ ...episode.headers, ...resolved.headers }),
    };
  }

  const resolver = untracked(() => resolverFor(episode.url));
  if (!resolver) return null;
  const resolved = await withCancel(
    untracked(() => refOf(resolver)),
    signal,
    (bound) => Resolvers.resolve(bound, episode.url),
  );
  if (signal.aborted || !resolved || !isRemoteCoverUrl(resolved.url)) return null;
  return {
    url: resolved.url,
    headers: nonEmptyHeaders({ ...episode.headers, ...resolved.headers }),
  };
}

async function runEnsureEntry(
  key: string,
  entry: LibraryEntry,
  allowVideoExtract: boolean,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) return null;

  // Fast local disk check (zero network I/O): honors both persistent custom covers and auto-cached covers.
  try {
    const status = await Covers.has(key);
    if (status.exists) {
      if (observedKeys.has(key) && !blobCache.has(key)) {
        void resolveCoverBlobUrl(key).catch(() => {});
      }
      return ntvCoverUri(key);
    }
  } catch {
    // Fall through cleanly if native `Covers.has` is temporarily unavailable.
  }
  if (signal.aborted) return null;

  const hasSidecar = isSidecarPosterUrl(entry.poster) && !failedSidecarKeys.has(key);
  const canTryVideo = allowVideoExtract && !failedVideoKeys.has(key);
  if (!hasSidecar && !canTryVideo) return null;

  const limiter = getLimiter(entry.instance);
  try {
    return await limiter(async () => {
      if (signal.aborted) return null;

      // Re-check disk after waiting in queue in case another path populated this key.
      try {
        const status = await Covers.has(key);
        if (status.exists) return ntvCoverUri(key);
      } catch {
        // Ignore transient stat errors.
      }
      if (signal.aborted) return null;

      // Layer 1: Sidecar cover image with runtime-resolved credentials.
      if (isSidecarPosterUrl(entry.poster) && !failedSidecarKeys.has(key)) {
        try {
          const target = await resolveSidecarTarget(entry, signal);
          if (signal.aborted) return null;
          if (target) {
            const fetched = await Covers.fetchImage({
              key,
              url: target.url,
              headers: target.headers,
            });
            if (fetched.ok) {
              notifyCoverChanged(key);
              return ntvCoverUri(key);
            }
          }
          if (!signal.aborted) failedSidecarKeys.add(key);
        } catch (err) {
          if (signal.aborted || isAbortErr(err)) return null;
          failedSidecarKeys.add(key);
        }
      }

      // Layers 2 & 3: Embedded container artwork or keyframe thumbnail (visible items only).
      if (!allowVideoExtract || failedVideoKeys.has(key) || signal.aborted) {
        return null;
      }

      try {
        const video = await resolveVideoTarget(entry, signal);
        if (signal.aborted) return null;
        if (!video) {
          failedVideoKeys.add(key);
          return null;
        }
        const extracted = await Covers.extractVideo({
          key,
          url: video.url,
          headers: video.headers,
        });
        if (extracted.ok) {
          notifyCoverChanged(key);
          return ntvCoverUri(key);
        }
        if (!signal.aborted) failedVideoKeys.add(key);
        return null;
      } catch (err) {
        if (signal.aborted || isAbortErr(err)) return null;
        failedVideoKeys.add(key);
        return null;
      }
    }, signal);
  } catch (err) {
    if (signal.aborted || isAbortErr(err)) return null;
    return null;
  }
}

/**
 * Ensures a local cover exists for a playback-source `LibraryEntry`:
 * 1. Returns `ntv-cover://<key>` immediately if already cached or customized on disk (zero network I/O).
 * 2. Layer 1: fetches sidecar image `entry.poster` with dynamically resolved auth/headers.
 * 3. Layers 2 & 3 (only when `opts.allowVideoExtract === true`): resolves a representative playable stream
 *    and invokes `Covers.extractVideo`.
 *
 * Enforces per-source concurrency = 2, deduplicates concurrent calls by key, and records session
 * negative-cache misses cleanly.
 */
export async function ensureEntryCover(
  entry: LibraryEntry,
  opts?: EnsureEntryCoverOptions,
): Promise<string | null> {
  const signal = opts?.signal;
  if (signal?.aborted) return null;

  const allowVideoExtract = opts?.allowVideoExtract === true;
  const key = coverKeyForEntry(entry.instance, entry.itemId);

  for (;;) {
    if (signal?.aborted) return null;
    const existing = ensureInFlight.get(key);
    if (existing) {
      if (existing.allowVideoExtract || !allowVideoExtract) {
        try {
          return await joinFlight(existing, signal, () => {
            if (ensureInFlight.get(key) === existing) ensureInFlight.delete(key);
            existing.controller.abort();
          });
        } catch (err) {
          if (signal?.aborted || isAbortErr(err)) return null;
          return null;
        }
      }
      // A Layer-1-only flight is running while this caller wants Layer 2/3 escalation:
      // await the Layer 1 result first; if it produced a cover, return it, else loop to start video extraction.
      try {
        const partial = await joinFlight(existing, signal, () => {
          if (ensureInFlight.get(key) === existing) ensureInFlight.delete(key);
          existing.controller.abort();
        });
        if (partial || signal?.aborted) return partial;
        continue;
      } catch (err) {
        if (signal?.aborted || isAbortErr(err)) return null;
        continue;
      }
    }

    const controller = new AbortController();
    const flight: EnsureFlight = {
      allowVideoExtract,
      promise: null!,
      waiters: 0,
      controller,
    };
    flight.promise = runEnsureEntry(key, entry, allowVideoExtract, controller.signal).finally(() => {
      if (ensureInFlight.get(key) === flight) ensureInFlight.delete(key);
    });
    ensureInFlight.set(key, flight);

    try {
      return await joinFlight(flight, signal, () => {
        if (ensureInFlight.get(key) === flight) ensureInFlight.delete(key);
        flight.controller.abort();
      });
    } catch (err) {
      if (signal?.aborted || isAbortErr(err)) return null;
      return null;
    }
  }
}

/**
 * Ensures a local cached cover for a direct link (`og:image` poster or direct video stream URL)
 * under the `"direct"` concurrency bucket (cap = 2).
 */
export async function ensureDirectCover(
  key: string,
  url: string,
  headers?: Record<string, string>,
  opts?: EnsureDirectCoverOptions,
): Promise<string | null> {
  const signal = opts?.signal;
  if (signal?.aborted || !isValidCoverKey(key) || !isRemoteCoverUrl(url)) return null;

  const isVideo = opts?.isVideo === true;
  const negSet = isVideo ? failedVideoKeys : failedSidecarKeys;

  const existing = ensureInFlight.get(key);
  if (existing && (existing.allowVideoExtract || !isVideo)) {
    try {
      return await joinFlight(existing, signal, () => {
        if (ensureInFlight.get(key) === existing) ensureInFlight.delete(key);
        existing.controller.abort();
      });
    } catch {
      return null;
    }
  }

  const controller = new AbortController();
  const flight: EnsureFlight = {
    allowVideoExtract: isVideo,
    promise: null!,
    waiters: 0,
    controller,
  };
  flight.promise = (async (): Promise<string | null> => {
    try {
      const status = await Covers.has(key);
      if (status.exists) return ntvCoverUri(key);
    } catch {
      // Ignore transient stat errors.
    }
    if (controller.signal.aborted || negSet.has(key)) return null;

    const limiter = getLimiter("direct");
    try {
      return await limiter(async () => {
        if (controller.signal.aborted) return null;
        try {
          const status = await Covers.has(key);
          if (status.exists) return ntvCoverUri(key);
        } catch {
          // Ignore transient stat errors.
        }
        if (controller.signal.aborted) return null;

        const cleanHeaders = nonEmptyHeaders(headers);
        const result = isVideo
          ? await Covers.extractVideo({ key, url: url.trim(), headers: cleanHeaders })
          : await Covers.fetchImage({ key, url: url.trim(), headers: cleanHeaders });
        if (result.ok) {
          notifyCoverChanged(key);
          return ntvCoverUri(key);
        }
        if (!controller.signal.aborted) negSet.add(key);
        return null;
      }, controller.signal);
    } catch (err) {
      if (controller.signal.aborted || isAbortErr(err)) return null;
      negSet.add(key);
      return null;
    }
  })().finally(() => {
    if (ensureInFlight.get(key) === flight) ensureInFlight.delete(key);
  });

  ensureInFlight.set(key, flight);
  try {
    return await joinFlight(flight, signal, () => {
      if (ensureInFlight.get(key) === flight) ensureInFlight.delete(key);
      flight.controller.abort();
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- Layer 4 custom cover & cache management

/** Reports whether a persistent Layer 4 custom cover override exists for `key`. */
export async function hasCustomCover(key: string): Promise<boolean> {
  if (!isValidCoverKey(key)) return false;
  try {
    const res = await Covers.has(key);
    return res.custom === true;
  } catch {
    return false;
  }
}

/** Saves a persistent Layer 4 custom cover (base64 JPEG/PNG/WebP), invalidating caches and notifying UI on success. */
export async function saveCustomCover(key: string, imageBase64: string): Promise<boolean> {
  if (!isValidCoverKey(key) || !imageBase64.trim()) return false;
  const res = await Covers.saveCustom(key, imageBase64);
  if (!res.ok) return false;
  notifyCoverChanged(key);
  return true;
}

/** Removes any persistent Layer 4 custom cover override for `key` and notifies UI so auto covers or placeholders resume. */
export async function resetCustomCover(key: string): Promise<void> {
  if (!isValidCoverKey(key)) return;
  await Covers.removeCustom(key);
  notifyCoverChanged(key);
}

/** Clears the auto-cached cover directory on disk (preserving Layer 4 custom covers) and resets in-memory caches. */
export async function clearCoverCache(): Promise<void> {
  await Covers.clearCache();
  failedSidecarKeys.clear();
  failedVideoKeys.clear();
  blobInFlight.clear();

  batch(() => {
    for (const entry of blobCache.values()) {
      URL.revokeObjectURL(entry.url);
    }
    blobCache.clear();
    blobCacheBytes = 0;
    for (const sig of blobSignals.values()) {
      sig.set(null);
    }
    cacheEpoch.update((v) => v + 1);
  });

  // Reload any currently displayed covers that still have persistent Layer 4 custom overrides on disk.
  for (const key of observedKeys) {
    void resolveCoverBlobUrl(key).catch(() => {});
  }
}

// ---------------------------------------------------------------- UI display helpers

/** Reactive check reporting whether `key` currently has a decoded cover `blob:` URL in memory. */
export function hasCachedCover(key: string): boolean {
  return cachedCoverBlobUrl(key) !== null;
}

/**
 * Reports whether `entry` already has a cover ready in memory, an `ntv-cover://` poster,
 * or a sidecar poster URL eligible for Layer 1 fetching.
 */
export function hasCachedOrSidecarCover(
  entry: Pick<LibraryEntry, "instance" | "itemId" | "poster">,
): boolean {
  if (entry.poster && isNtvCoverUri(entry.poster)) return true;
  if (hasCachedCover(coverKeyForEntry(entry.instance, entry.itemId))) return true;
  return isSidecarPosterUrl(entry.poster);
}

/**
 * Picks the safe display poster URI for an unscraped `LibraryEntry`:
 * - Prefers an explicit `resolvedUri` (e.g. `ntv-cover://<key>` returned by `ensureEntryCover`).
 * - Preserves an existing valid `ntv-cover://` URI on `entry.poster`.
 * - Returns `ntv-cover://<key>` when that entry already has a decoded cover in memory.
 * - Returns `null` otherwise so `PosterTile` shows its text-poster placeholder instead of passing raw
 *   `smb://`, `fid:`, or credential-requiring WebDAV URLs straight to `<Image>`.
 */
export function entryCoverFallbackUri(
  entry: Pick<LibraryEntry, "instance" | "itemId" | "poster">,
  resolvedUri?: string | null,
): string | null {
  if (resolvedUri && resolvedUri.trim()) return resolvedUri.trim();
  if (entry.poster && isNtvCoverUri(entry.poster)) return entry.poster;
  const key = coverKeyForEntry(entry.instance, entry.itemId);
  if (hasCachedCover(key)) return ntvCoverUri(key);
  return null;
}

/**
 * Picks the display poster URI for a library `WallTile`:
 * prefers an explicit `resolvedCoverUri` (e.g. Layer 4 custom or extracted cover),
 * then a scraped catalog poster (`tile.scraped && tile.poster`),
 * then `entryCoverFallbackUri(tile.entries[0])`.
 */
export function tileDisplayPoster(
  tile: Pick<WallTile, "poster" | "scraped" | "entries">,
  resolvedCoverUri?: string | null,
): string | null {
  if (resolvedCoverUri && resolvedCoverUri.trim()) return resolvedCoverUri.trim();
  if (tile.scraped && tile.poster) return tile.poster;
  const first = tile.entries[0];
  return first ? entryCoverFallbackUri(first) : null;
}

/** Resets all in-memory cover caches, negative caches, and limiters (intended for isolated unit tests). */
export function resetCoverMemoryState(): void {
  failedSidecarKeys.clear();
  failedVideoKeys.clear();
  blobInFlight.clear();
  for (const flight of ensureInFlight.values()) {
    flight.controller.abort();
  }
  ensureInFlight.clear();
  sourceLimiters.clear();
  observedKeys.clear();
  batch(() => {
    for (const entry of blobCache.values()) {
      URL.revokeObjectURL(entry.url);
    }
    blobCache.clear();
    blobCacheBytes = 0;
    for (const sig of blobSignals.values()) {
      sig.set(null);
    }
    cacheEpoch.update((v) => v + 1);
  });
}
