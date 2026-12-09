// A paged list: loaded by key (such as "plugin + ranking" or "plugin + keyword") and starting over from page 1 when the key changes;
// a stale request's result is dropped (by generation) and cancelled (the signal fetchPage got is aborted), and so is everything on unmount;
// merging deduplicates by id in O(pageSize) using a persistent Set per generation. It has to be created inside a component.
import { batch, cleanup, effect, signal, untracked } from "nsh";
import { latest } from "./cancel";

/** One page of data, the same shape as the `MediaPage` a media library plugin returns. */
export interface Page<T> {
  items: T[];
  /** Whether there is another page. */
  hasMore: boolean;
}

export interface PagedList<T> {
  items: () => T[];
  /** Loading (the first page, the next one or a reload). */
  loading: () => boolean;
  /** The error of the last load, cleared on success. */
  error: () => unknown;
  hasMore: () => boolean;
  /** Called at the bottom: loads the next page (ignored while loading, on an error or with no more). */
  loadMore: () => void;
  /** Reloads page 1 (searching the same keyword again, say), keeping the current content until it finishes. */
  refresh: () => void;
  /** Retries after an error: page 1 when there is no content and the next page otherwise. */
  retry: () => void;
}

/** `fetchPage`'s `page` starts at 1. */
export function pagedList<T, K>(
  key: () => K | null,
  fetchPage: (key: K, page: number, signal: AbortSignal) => Promise<Page<T>>,
  id: (item: T) => string,
): PagedList<T> {
  const items = signal<T[]>([]);
  /** The page loaded up to; 0 before a successful load. */
  const page = signal(0);
  const hasMore = signal(false);
  const loading = signal(false);
  const error = signal<unknown>(null);
  let generation = 0;
  let currentKey: K | null = null;
  /** Persistent id set for the current generation (eliminates O(P^2) Set rebuilds across pages). */
  let seen = new Set<string>();
  const loads = latest();
  cleanup(() => loads.dispose());

  async function run(k: K, target: number, replace: boolean, alreadyLoading = false) {
    const gen = generation;
    if (!alreadyLoading) {
      batch(() => {
        loading.set(true);
        error.set(null);
      });
    }
    try {
      const result = await fetchPage(k, target, loads.next());
      if (gen !== generation) return;
      batch(() => {
        const base = replace ? [] : untracked(items);
        if (replace) seen = new Set<string>();
        const incoming = result.items;
        const fresh: T[] = [];
        for (let i = 0; i < incoming.length; i++) {
          const item = incoming[i];
          const itemKey = id(item);
          if (seen.has(itemKey)) continue;
          seen.add(itemKey);
          fresh.push(item);
        }
        items.set(base.length === 0 ? fresh : fresh.length === 0 ? base : [...base, ...fresh]);
        page.set(target);
        hasMore.set(result.hasMore);
      });
    } catch (e) {
      if (gen === generation) error.set(e);
    } finally {
      if (gen === generation) loading.set(false);
    }
  }

  // The key changed: cancel in-flight load, reset state and start loading in one batch (avoids empty-state flash)
  effect(() => {
    const k = key();
    untracked(() => {
      generation++;
      currentKey = k;
      seen = new Set<string>();
      batch(() => {
        items.set([]);
        page.set(0);
        hasMore.set(false);
        error.set(null);
        loading.set(k !== null);
      });
      if (k === null) loads.dispose();
      else void run(k, 1, true, true);
    });
  });

  const loadMore = () => {
    if (currentKey === null || untracked(loading) || untracked(error) || !untracked(hasMore)) return;
    void run(currentKey, untracked(page) + 1, false);
  };

  const refresh = () => {
    if (currentKey === null) return;
    generation++;
    void run(currentKey, 1, true);
  };

  const retry = () => {
    if (currentKey === null || untracked(loading)) return;
    if (untracked(items).length === 0) void run(currentKey, 1, true);
    else void run(currentKey, untracked(page) + 1, false);
  };

  return {
    items: () => items(),
    loading: () => loading(),
    error: () => error(),
    hasMore: () => hasMore(),
    loadMore,
    refresh,
    retry,
  };
}
