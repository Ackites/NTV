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
        for (let i = 0; i < results.length; i++) {
          const { entry, raw } = results[i];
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

  const set = (next: T) => {
    if (Object.is(untracked(value), next) && dirty) return;
    dirty = true;
    value.set(next);
    if (!writePending) {
      writePending = true;
      Promise.resolve().then(flushWrite);
    }
  };

  return {
    get: () => value(),
    set,
    update: (fn) => {
      const current = untracked(value);
      const next = fn(current);
      if (Object.is(current, next)) return;
      set(next);
    },
    loaded: () => loaded(),
  };
}

/** Parses and validates the JSON, treating damaged data as invalid. */
function decode<T>(raw: string, parse: (raw: unknown) => T | null): T | null {
  try {
    return parse(JSON.parse(raw));
  } catch {
    return null;
  }
}
