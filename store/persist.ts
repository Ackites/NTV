// A persisted value: a signal in memory, written to Storage on change (as JSON under a key) and read back asynchronously at start-up.
import { signal, Storage, untracked } from "nsh";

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

/**
 * Creates a persisted value. `parse` validates the JSON read, a `null` meaning invalid data (keeping the initial value).
 * A change made before the read finishes wins and is not overwritten by the old value read.
 */
export function persisted<T>(key: string, initial: T, parse: (raw: unknown) => T | null): Persisted<T> {
  const value = signal<T>(initial);
  const loaded = signal(false);
  let dirty = false;

  Storage.getItem(key)
    .then((raw) => {
      if (raw === null || dirty) return;
      const decoded = decode(raw, parse);
      if (decoded !== null) value.set(decoded);
    })
    .catch((e) => console.warn(`reading ${key} failed`, e))
    .finally(() => loaded.set(true));

  const set = (next: T) => {
    dirty = true;
    value.set(next);
    // Storage calls run in order, so the last of several writes wins
    Storage.setItem(key, JSON.stringify(next)).catch((e) => console.warn(`saving ${key} failed`, e));
  };

  return {
    get: () => value(),
    set,
    update: (fn) => set(fn(untracked(value))),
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
