// A persisted value: a signal in memory, written to Storage on change (as JSON under a key) and read back asynchronously at start-up.
// Startup reads created in the same synchronous turn are hydrated in one `Promise.all` + single `batch()`, collapsing N reactive cascades into 1.
// Writes are coalesced per microtask so burst updates serialize once while still landing before any awaited step resolves.
import { batch, signal, Storage, untracked } from "nsh";

export interface Persisted<T> {
  /** The current value (subscribed where read). */
  get: () => T;
  /** Sets a new value and writes it to storage. */
  set: (next: T) => void;
  /** Computes a new value from the current one and writes it to storage. */
  update: (fn: (current: T) => T) => void;
  /** Whether the read at start-up has finished, successfully or not. */
  loaded: () => boolean;
}

interface PendingHydration {
  key: string;
  apply: (raw: string) => void;
  finish: () => void;
}

interface RegisteredPersisted {
  key: string;
  /** Returns an untracked JSON-cloned snapshot of the current in-memory value. */
  snapshot: () => unknown;
  /** Validates raw data using the store's own parser without mutating live state. */
  validate: (raw: unknown) => { ok: true; value: unknown } | { ok: false };
  /** Commits an already-validated value to the live signal without stamping a new local wall-clock mutation time. */
  commitRestored: (decoded: unknown) => void;
}

export interface RestorePersistedResult {
  /** Keys that were registered, passed validation, and updated live signals. */
  restored: string[];
  /** Keys present in the input map that were unregistered or rejected by validation. */
  skipped: string[];
}

/** Device-local storage key persisting per-store mutation timestamps (never exported in backup `stores`). */
export const PERSIST_META_KEY = "ntv.persist-meta.v1";

/** Lightweight registry of all persisted() stores keyed by storage key for reactive backup/restore. */
const registry = new Map<string, RegisteredPersisted>();

/** Per-key last mutation timestamp (ms), updated only on real user writes or explicit restore timestamps. */
const keyUpdatedAt = new Map<string, number>();
const dirtyMetaKeys = new Set<string>();
let metaHydrationStarted = false;
let metaWritePending = false;
let lastSavedMetaJson: string | null = null;

function ensureMetaHydration() {
  if (metaHydrationStarted) return;
  metaHydrationStarted = true;
  Promise.resolve()
    .then(() => Storage.getItem(PERSIST_META_KEY))
    .then((raw) => {
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      lastSavedMetaJson = raw;
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (dirtyMetaKeys.has(k)) continue;
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          keyUpdatedAt.set(k, v);
        }
      }
    })
    .catch((e) => console.warn(`reading ${PERSIST_META_KEY} failed`, e));
}

function flushMetaWrite() {
  if (!metaWritePending) return;
  metaWritePending = false;
  const record: Record<string, number> = {};
  for (const [k, v] of keyUpdatedAt) {
    if (v > 0) record[k] = v;
  }
  const json = JSON.stringify(record);
  if (json === lastSavedMetaJson) return;
  lastSavedMetaJson = json;
  Storage.setItem(PERSIST_META_KEY, json).catch((e) => {
    lastSavedMetaJson = null;
    console.warn(`saving ${PERSIST_META_KEY} failed`, e);
  });
}

function recordKeyUpdatedAt(key: string, ts: number) {
  const validTs = Number.isFinite(ts) && ts > 0 ? ts : 0;
  dirtyMetaKeys.add(key);
  if (validTs > 0) keyUpdatedAt.set(key, validTs);
  else keyUpdatedAt.delete(key);
  if (!metaWritePending) {
    metaWritePending = true;
    Promise.resolve().then(flushMetaWrite);
  }
}

/** Collects persisted() registrations made in the same synchronous turn so startup hydration commits in one batch(). */
let hydrationQueue: PendingHydration[] = [];
let hydrationScheduled = false;

function scheduleHydration(item: PendingHydration) {
  hydrationQueue.push(item);
  if (hydrationScheduled) return;
  hydrationScheduled = true;
  Promise.resolve().then(() => {
    hydrationScheduled = false;
    const items = hydrationQueue;
    hydrationQueue = [];
    void Promise.all(
      items.map((entry) =>
        Storage.getItem(entry.key).then(
          (raw) => ({ entry, raw }),
          (e) => {
            console.warn(`reading ${entry.key} failed`, e);
            return { entry, raw: null as string | null };
          },
        ),
      ),
    ).then((results) => {
      batch(() => {
        for (const { entry, raw } of results) {
          if (raw !== null) entry.apply(raw);
          entry.finish();
        }
      });
    });
  });
}

/**
 * Creates a persisted value. `parse` validates the JSON read, a `null` meaning invalid data (keeping the initial value).
 * A change made before the read finishes wins and is not overwritten by the old value read.
 */
export function persisted<T>(key: string, initial: T, parse: (raw: unknown) => T | null): Persisted<T> {
  ensureMetaHydration();
  const value = signal<T>(initial);
  const loaded = signal(false);
  let dirty = false;
  let writePending = false;
  let lastSavedJson: string | null = null;

  scheduleHydration({
    key,
    apply: (raw) => {
      if (dirty) return;
      const decoded = decode(raw, parse);
      if (decoded !== null) {
        lastSavedJson = raw;
        value.set(decoded);
      }
    },
    finish: () => loaded.set(true),
  });

  const flushWrite = () => {
    if (!writePending) return;
    writePending = false;
    const json = JSON.stringify(untracked(value));
    if (json === lastSavedJson) return;
    lastSavedJson = json;
    // Storage calls run in order, so the last of several writes wins
    Storage.setItem(key, json).catch((e) => {
      lastSavedJson = null;
      console.warn(`saving ${key} failed`, e);
    });
  };

  const commitValue = (next: T, recordMutation: boolean) => {
    if (Object.is(untracked(value), next) && dirty) return;
    dirty = true;
    value.set(next);
    if (recordMutation) recordKeyUpdatedAt(key, Date.now());
    if (!writePending) {
      writePending = true;
      Promise.resolve().then(flushWrite);
    }
  };

  const set = (next: T) => commitValue(next, true);

  registry.set(key, {
    key,
    snapshot: () => cloneJson(untracked(value)),
    validate: (raw) => {
      try {
        const decoded = parse(raw);
        return decoded !== null ? { ok: true, value: decoded } : { ok: false };
      } catch {
        return { ok: false };
      }
    },
    commitRestored: (decoded) => commitValue(decoded as T, false),
  });

  return {
    get: () => value(),
    set,
    update: (fn) => {
      const current = untracked(value);
      const next = fn(current);
      if (!Object.is(current, next)) set(next);
    },
    loaded: () => loaded(),
  };
}

/** Returns whether a persisted store with `key` is registered in memory. */
export const hasPersistedKey = (key: string): boolean => registry.has(key);

/** Returns all currently registered persisted store keys. */
export const registeredPersistedKeys = (): string[] => Array.from(registry.keys());

/**
 * Snapshots the current in-memory values of the requested registered keys without subscribing.
 * Values are JSON-cloned so callers cannot mutate live store state.
 */
export function snapshotPersistedKeys(keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const entry = registry.get(key);
    if (entry) out[key] = entry.snapshot();
  }
  return out;
}

/**
 * Snapshots per-key local mutation timestamps (ms) for the requested registered keys.
 * Untouched stores report `0` so merging with an older remote payload never lets an untouched local device win LWW.
 */
export function snapshotPersistedUpdatedAt(keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of keys) {
    if (registry.has(key)) out[key] = keyUpdatedAt.get(key) ?? 0;
  }
  return out;
}

/** Sets or clears a key's recorded mutation timestamp (0 marks it untouched). */
export function setPersistedUpdatedAt(key: string, ts: number): void {
  recordKeyUpdatedAt(key, ts);
}

/** Clears all recorded per-key mutation timestamps (used by tests or full device reset). */
export function clearPersistedUpdatedAt(): void {
  for (const key of registry.keys()) dirtyMetaKeys.add(key);
  keyUpdatedAt.clear();
  if (!metaWritePending) {
    metaWritePending = true;
    Promise.resolve().then(flushMetaWrite);
  }
}

/** Validates a candidate value against a registered store's parser without mutating live state. */
export function parsePersistedValue(key: string, raw: unknown): { ok: true; value: unknown } | { ok: false } {
  const entry = registry.get(key);
  if (!entry) return { ok: false };
  return entry.validate(raw);
}

/**
 * Validates every entry via its registered store's `parse` function and commits all accepted updates
 * to live signals inside a single `batch()`, collapsing N reactive cascades into one.
 *
 * When `timestamps` is provided, each restored key's local mutation timestamp is set to `timestamps[key]`
 * (instead of `Date.now()`) so restored data never clobbers fresher remote edits during later merges.
 */
export function restorePersistedMap(
  entries: Record<string, unknown>,
  timestamps?: Readonly<Record<string, number>>,
): RestorePersistedResult {
  const ready: { entry: RegisteredPersisted; value: unknown; updatedAt?: number }[] = [];
  const skipped: string[] = [];

  for (const [key, raw] of Object.entries(entries)) {
    const entry = registry.get(key);
    if (!entry || raw === undefined) {
      skipped.push(key);
      continue;
    }
    const parsed = entry.validate(raw);
    if (!parsed.ok) {
      skipped.push(key);
      continue;
    }
    const ts = timestamps && Object.prototype.hasOwnProperty.call(timestamps, key) ? timestamps[key] : undefined;
    ready.push({
      entry,
      value: parsed.value,
      updatedAt: typeof ts === "number" && Number.isFinite(ts) && ts >= 0 ? ts : undefined,
    });
  }

  if (ready.length > 0) {
    batch(() => {
      for (const { entry, value, updatedAt } of ready) {
        entry.commitRestored(value);
        if (updatedAt !== undefined) recordKeyUpdatedAt(entry.key, updatedAt);
      }
    });
  }

  return {
    restored: ready.map((item) => item.entry.key),
    skipped,
  };
}

/** Deep-clones a JSON-serializable store value so snapshots stay isolated from live references. */
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Parses and validates the JSON, treating damaged data as invalid. */
function decode<T>(raw: string, parse: (raw: unknown) => T | null): T | null {
  try {
    return parse(JSON.parse(raw));
  } catch {
    return null;
  }
}
