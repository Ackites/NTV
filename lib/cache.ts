// Lightweight bounded caches optimized for QuickJS:
// - GenerationalCache: O(1) bounded pseudo-LRU with zero writes on hot-generation hits (avoids Map delete+set churn).
// - AsyncTtlCache: bounded TTL + in-flight request coalescing cache (errors are never cached; callers can bypass on refresh).

/**
 * Two-generation bounded cache: hot lookups hit `curr` with a single `Map.get` (zero mutation),
 * cold hits in `prev` promote into `curr`, and rotating drops the oldest generation once `curr` reaches `maxSize`.
 */
export class GenerationalCache<K, V> {
  private curr = new Map<K, V>();
  private prev = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined {
    const hit = this.curr.get(key);
    if (hit !== undefined) return hit;
    const older = this.prev.get(key);
    if (older !== undefined) {
      this.set(key, older);
      return older;
    }
    return undefined;
  }

  set(key: K, value: V): void {
    if (this.curr.size >= this.maxSize) {
      this.prev = this.curr;
      this.curr = new Map();
    }
    this.curr.set(key, value);
  }

  clear(): void {
    this.curr.clear();
    this.prev.clear();
  }
}

interface TtlEntry<V> {
  value: V;
  expiresAt: number;
}

/**
 * In-memory TTL + in-flight request coalescing cache.
 * Concurrent calls for the same key share one underlying promise without letting one caller's
 * AbortSignal cancel the shared request while other callers still await it.
 */
export class AsyncTtlCache<V> {
  private readonly values = new Map<string, TtlEntry<V>>();
  private readonly inflight = new Map<string, { promise: Promise<V>; waiters: number; controller: AbortController }>();

  constructor(
    private readonly maxEntries: number,
    private readonly defaultTtlMs: number,
  ) {}

  /** Returns a fresh cached value, or undefined on miss/expiry. */
  peek(key: string, now = Date.now()): V | undefined {
    const entry = this.values.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.values.delete(key);
      return undefined;
    }
    return entry.value;
  }

  /**
   * Resolves `key` from cache, coalesces with an existing in-flight fetch, or executes `load`.
   * Rejections are never cached. When `signal` is provided, the caller rejects immediately on abort
   * and cancels the underlying `load` once every awaiting caller has aborted.
   */
  getOrLoad(
    key: string,
    load: (signal: AbortSignal) => Promise<V>,
    options?: { ttlMs?: number; signal?: AbortSignal; bypass?: boolean; shouldCache?: (value: V) => boolean },
  ): Promise<V> {
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(abortError());

    const ttlMs = options?.ttlMs ?? this.defaultTtlMs;
    const shouldCache = options?.shouldCache;
    if (!options?.bypass) {
      const hit = this.peek(key);
      if (hit !== undefined) return Promise.resolve(hit);
    }

    let flight = options?.bypass ? undefined : this.inflight.get(key);
    if (!flight) {
      const controller = new AbortController();
      const record = { promise: null as unknown as Promise<V>, waiters: 0, controller };
      record.promise = load(controller.signal).then(
        (value) => {
          if (this.inflight.get(key) === record) this.inflight.delete(key);
          if (ttlMs > 0 && (!shouldCache || shouldCache(value))) this.store(key, value, ttlMs);
          return value;
        },
        (err) => {
          if (this.inflight.get(key) === record) this.inflight.delete(key);
          throw err;
        },
      );
      if (!options?.bypass) this.inflight.set(key, record);
      flight = record;
    }

    flight.waiters += 1;
    if (!signal) {
      return flight.promise.finally(() => {
        flight!.waiters -= 1;
      });
    }

    return new Promise<V>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        flight!.waiters -= 1;
        if (flight!.waiters <= 0) {
          if (this.inflight.get(key) === flight) this.inflight.delete(key);
          flight!.controller.abort();
        }
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      flight!.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          flight!.waiters -= 1;
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          flight!.waiters -= 1;
          reject(err);
        },
      );
    });
  }

  store(key: string, value: V, ttlMs = this.defaultTtlMs): void {
    if (this.values.size >= this.maxEntries && !this.values.has(key)) {
      const oldest = this.values.keys().next().value;
      if (oldest !== undefined) this.values.delete(oldest);
    }
    this.values.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  /** Drops cached entries whose key starts with `prefix`. */
  invalidatePrefix(prefix: string): void {
    for (const key of this.values.keys()) {
      if (key.startsWith(prefix)) this.values.delete(key);
    }
  }

  clear(): void {
    this.values.clear();
  }
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}
