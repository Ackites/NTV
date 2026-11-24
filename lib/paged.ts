import { batch, effect, signal, untracked } from "nsh";

export interface Page<T> {
  items: T[];
  page: number;
  pageCount: number;
}

export interface PagedList<T> {
  items: () => T[];
  loading: () => boolean;
  refreshing: () => boolean;
  /** The error of the last load, cleared on success. */
  error: () => unknown;
  hasMore: () => boolean;
  /** Called at the bottom: loads the next page (ignored while loading, on an error or with no more). */
  loadMore: () => void;
  refresh: () => void;
  /** Retries after an error: page 1 when there is no content and the next page otherwise. */
  retry: () => void;
}

export function pagedList<T, K>(
  key: () => K | null,
  fetchPage: (key: K, page: number) => Promise<Page<T>>,
  id: (item: T) => string,
): PagedList<T> {
  const items = signal<T[]>([]);
  const page = signal(0);
  const pageCount = signal(1);
  const loading = signal(false);
  const refreshing = signal(false);
  const error = signal<unknown>(null);
  let generation = 0;
  let currentKey: K | null = null;

  async function run(k: K, target: number, replace: boolean) {
    const gen = generation;
    batch(() => {
      loading.set(true);
      error.set(null);
    });
    try {
      const result = await fetchPage(k, target);
      if (gen !== generation) return;
      batch(() => {
        const base = replace ? [] : untracked(items);
        const seen = new Set(base.map(id));
        const fresh = result.items.filter((item) => {
          const key = id(item);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        items.set([...base, ...fresh]);
        page.set(result.page > 0 ? result.page : target);
        pageCount.set(Math.max(result.pageCount, 1));
      });
    } catch (e) {
      if (gen === generation) error.set(e);
    } finally {
      if (gen === generation) {
        batch(() => {
          loading.set(false);
          refreshing.set(false);
        });
      }
    }
  }

  // The key changed: the request in flight is dropped, everything is cleared and page 1 loads
  effect(() => {
    const k = key();
    untracked(() => {
      generation++;
      currentKey = k;
      batch(() => {
        items.set([]);
        page.set(0);
        pageCount.set(1);
        error.set(null);
        loading.set(false);
        refreshing.set(false);
      });
      if (k !== null) void run(k, 1, true);
    });
  });

  const hasMore = () => page() < pageCount();

  const loadMore = () => {
    if (currentKey === null || untracked(loading) || untracked(error) || !untracked(hasMore)) return;
    void run(currentKey, untracked(page) + 1, false);
  };

  const refresh = () => {
    if (currentKey === null) return;
    generation++;
    refreshing.set(true);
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
    refreshing: () => refreshing(),
    error: () => error(),
    hasMore,
    loadMore,
    refresh,
    retry,
  };
}
