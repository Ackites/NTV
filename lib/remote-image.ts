// Remote images needing headers: the Image component cannot send headers while sites such as Douban reject an image without a Referer (418).
// Here fetch downloads it with the Referer and turns it into a blob: URL for Image, with the most recent kept in a byte- and count-bounded LRU cache and whatever is pushed out released.
// The home page asks for hundreds of images at once: at most MAX_CONCURRENT download together and the rest queue in an O(1) ring queue (image sites are sensitive to concurrency and refuse a stampede).
// Retry backoff releases its concurrency slot before sleeping and skips deterministic 4xx errors so broken posters never stall the queue.
// Optional AbortSignal support lets unmounted/recycled Artwork views cancel queued or unshared fetches immediately.
// An image needing no Referer gets its URL back as it is for Image to load and cache itself.
// A download stops at MAX_BYTES (lib/read-limit): an image URL comes from a site's data, and an endless one must not fill the memory.
import { readAtMost, TooLargeBody } from "./read-limit";

/** At most this many are cached (a poster about 80 KB and a still about 200 KB). */
const MAX_ENTRIES = 300;

/** Total decoded blob byte budget in the LRU cache (64 MiB), bounding memory even for large backdrops/stills. */
const MAX_CACHE_BYTES = 64 * 1024 * 1024;

/** The concurrent download limit. */
const MAX_CONCURRENT = 6;

/** The largest image downloaded here (bytes): a poster is about 80 KB and a still a few hundred, so anything near this is no picture to show. */
const MAX_BYTES = 16 * 1024 * 1024;

/** The retry count and interval (ms) after a transient failure. */
const RETRIES = 1;
const RETRY_DELAY = 800;

interface CacheEntry {
  promise: Promise<string>;
  url?: string;
  bytes: number;
  waiters: number;
  controller: AbortController | null;
}

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** key → the in-flight or resolved Promise of a blob: URL, plus its resolved URL and byte size. */
const cache = new Map<string, CacheEntry>();
let settledCount = 0;
let totalBytes = 0;

/** O(1) head-indexed FIFO download queue. */
interface QueuedTask {
  cancelled: boolean;
  run: () => void;
}
let active = 0;
const queue: QueuedTask[] = [];
let queueHead = 0;

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/** Returns a URL Image can use immediately without awaiting, or null if a Referer-protected image has not finished downloading yet. */
export function cachedImageSource(url: string, referer?: string | null): string | null {
  if (!referer) return url;
  const key = `${referer}\n${url}`;
  const hit = cache.get(key);
  if (!hit?.url) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit.url;
}

/**
 * Returns a URL Image can use directly (`url` itself with an empty `referer`), rejecting on a failed download (which is not cached).
 * When `signal` aborts before completion, the caller rejects immediately and cancels the underlying queued/in-flight download if no other caller awaits it.
 */
export function imageSource(url: string, referer?: string | null, signal?: AbortSignal): Promise<string> {
  if (!referer) return Promise.resolve(url);
  if (signal?.aborted) return Promise.reject(abortError());
  const key = `${referer}\n${url}`;
  let entry = cache.get(key);
  if (entry) {
    cache.delete(key);
    cache.set(key, entry);
    if (entry.url !== undefined) return Promise.resolve(entry.url);
    return attachCaller(key, entry, signal);
  }

  const controller = new AbortController();
  const created: CacheEntry = { promise: null!, bytes: 0, waiters: 0, controller };
  created.promise = downloadWithRetries(url, referer, RETRIES, controller.signal).then(
    ({ blobUrl, bytes }) => {
      created.url = blobUrl;
      created.bytes = bytes;
      created.controller = null;
      if (cache.get(key) === created) {
        // Refresh to MRU on settle so a slow download cannot sit at the LRU head and evict itself.
        cache.delete(key);
        cache.set(key, created);
        settledCount += 1;
        totalBytes += bytes;
        evict();
      } else if (created.waiters <= 0) {
        // Cancelled before settling with no live waiters: release the blob immediately.
        URL.revokeObjectURL(blobUrl);
      }
      return blobUrl;
    },
    (e) => {
      created.controller = null;
      if (cache.get(key) === created) cache.delete(key);
      if (!controller.signal.aborted) {
        console.warn(`loading the image failed: ${url}`, String(e));
      }
      throw e;
    },
  );
  cache.set(key, created);
  return attachCaller(key, created, signal);
}

/** Tracks caller waiters so aborting a lone caller cancels the underlying fetch/queue item without interrupting shared callers. */
function attachCaller(key: string, entry: CacheEntry, signal?: AbortSignal): Promise<string> {
  entry.waiters += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      entry.waiters -= 1;
    });
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters -= 1;
      if (entry.waiters <= 0 && entry.url === undefined && entry.controller !== null) {
        if (cache.get(key) === entry) cache.delete(key);
        entry.controller.abort();
      }
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (blobUrl) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        entry.waiters -= 1;
        resolve(blobUrl);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        entry.waiters -= 1;
        reject(err);
      },
    );
  });
}

function drainQueue() {
  while (active < MAX_CONCURRENT && queueHead < queue.length) {
    const next = queue[queueHead++];
    if (queueHead >= queue.length) {
      queue.length = 0;
      queueHead = 0;
    } else if (queueHead >= 256) {
      queue.splice(0, queueHead);
      queueHead = 0;
    }
    if (!next.cancelled) next.run();
  }
}

/** Runs one network attempt within the concurrency limit, releasing the slot immediately on completion or abort. */
function runLimited<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    let started = false;
    const item: QueuedTask = {
      cancelled: false,
      run: () => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        started = true;
        signal.removeEventListener("abort", onAbort);
        active++;
        task()
          .then(resolve, reject)
          .finally(() => {
            active--;
            drainQueue();
          });
      },
    };
    const onAbort = () => {
      if (started) return;
      item.cancelled = true;
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (active < MAX_CONCURRENT) item.run();
    else queue.push(item);
  });
}

/** Deterministic client errors (except 408 timeout / 429 rate-limit) are not retried. */
function isRetryable(err: unknown): boolean {
  if (err instanceof TooLargeBody) return false;
  if (err instanceof HttpStatusError) {
    return err.status === 408 || err.status === 429 || err.status >= 500;
  }
  return true;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(id);
      reject(abortError());
    };
    const id = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function downloadWithRetries(
  url: string,
  referer: string,
  retries: number,
  signal: AbortSignal,
): Promise<{ blobUrl: string; bytes: number }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runLimited(async () => {
        const response = await fetch(url, { headers: { Referer: referer }, signal });
        if (!response.ok) throw new HttpStatusError(response.status);
        const blob = await readAtMost(response, MAX_BYTES);
        return { blobUrl: URL.createObjectURL(blob), bytes: blob.size };
      }, signal);
    } catch (e) {
      if (signal.aborted || attempt >= retries || !isRetryable(e)) throw e;
      // Concurrency slot has already been released before backoff sleep.
      await sleepAbortable(RETRY_DELAY, signal);
    }
  }
}

/** Beyond either the entry count or byte budget, the least recently used settled entries are released without evicting in-flight fetches or affecting mounted Views. */
function evict() {
  if (settledCount <= MAX_ENTRIES && totalBytes <= MAX_CACHE_BYTES) return;
  for (const [key, entry] of cache) {
    if (settledCount <= MAX_ENTRIES && totalBytes <= MAX_CACHE_BYTES) break;
    if (entry.url === undefined) continue;
    // Keep at least the newest settled entry when a single image exceeds the byte budget.
    if (settledCount <= 1) break;
    cache.delete(key);
    settledCount -= 1;
    totalBytes = Math.max(0, totalBytes - entry.bytes);
    URL.revokeObjectURL(entry.url);
  }
}
