// O(1) reactive selection helper: notifies only the previously selected and newly selected
// subscribers when `source()` changes, avoiding O(N) fan-out across large lists and grids.
import { batch, cleanup, effect, signal, type Signal, untracked } from "nsh";

interface Entry {
  sig: Signal<boolean>;
  refs: number;
}

/**
 * Returns a reactive predicate `isSelected(key)` whose subscribers only re-run
 * when `key` transitions into or out of equality with `source()`.
 */
export function createSelector<T>(source: () => T): (key: T) => boolean {
  const subs = new Map<T, Entry>();
  let current: T = untracked(source);

  effect(() => {
    const next = source();
    if (Object.is(next, current)) return;
    const prev = current;
    current = next;
    batch(() => {
      subs.get(prev)?.sig.set(false);
      subs.get(next)?.sig.set(true);
    });
  });

  return (key: T) => {
    let entry = subs.get(key);
    if (!entry) {
      entry = { sig: signal(Object.is(key, current)), refs: 0 };
      subs.set(key, entry);
    }
    entry.refs++;
    const owned = entry;
    cleanup(() => {
      owned.refs--;
      if (owned.refs === 0 && subs.get(key) === owned) subs.delete(key);
    });
    return owned.sig();
  };
}
