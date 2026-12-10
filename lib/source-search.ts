// The same keywords searched across every playback source instance: queried with bounded concurrency, recorded per instance and displayed as they come back.
// One source's several keywords are merged in keyword order and deduplicated by film id; one success counts as success and only all failing is a failure.
// Every search has a generation whose stale results are dropped and cancelled, and leaving the component cancels and stops writing too. It has to be created inside a component.
import { batch, cleanup, type Signal, signal } from "nsh";
import type { SourceItem, SourcePage } from "ntv-native";
import type { ActiveInstance } from "../store/instances";
import { runPool } from "./async";
import { latest } from "./cancel";
import { errorMessage } from "./error";
import { t } from "./i18n";
import { cachedSourceSearch } from "./source-cache";

/** One playback source's search results. */
export type SourceResult =
  | { state: "pending" }
  | { state: "ready"; items: SourceItem[] }
  | { state: "error"; message: string };

/** Bounded concurrent plugin searches across all sources x keywords (avoids saturating the 2-4 plugin worker threads). */
const MAX_CONCURRENT_SEARCHES = 6;
const PENDING: SourceResult = Object.freeze({ state: "pending" });

export interface SourceSearch {
  /** The keywords of the last search; null before one. */
  keywords: () => readonly string[] | null;
  /** The sources this search covers (a snapshot taken when it started, so adding or removing sources mid-search does not change the grouping). */
  searched: () => ActiveInstance[];
  /** The results of each source, by instance id. */
  results: () => Record<string, SourceResult>;
  /** Fine-grained per-instance result accessor: only notifies subscribers for `instanceId` when that source settles. */
  resultOf: (instanceId: string) => SourceResult | undefined;
  /** A one sentence progress note. */
  summary: () => string;
  /** Starts a search (ignored without keywords or sources). */
  run: (keywords: readonly string[], sources: ActiveInstance[]) => void;
}

export function sourceSearch(): SourceSearch {
  const keywords = signal<readonly string[] | null>(null);
  const searched = signal<ActiveInstance[]>([]);
  const results = signal<Record<string, SourceResult>>({});
  const pendingCount = signal(0);
  const hitCount = signal(0);
  const perSource = new Map<string, Signal<SourceResult | undefined>>();
  let generation = 0;
  let alive = true;
  const searches = latest();
  cleanup(() => {
    alive = false;
    searches.dispose();
  });

  const signalOf = (id: string): Signal<SourceResult | undefined> => {
    let sig = perSource.get(id);
    if (!sig) {
      sig = signal<SourceResult | undefined>(undefined);
      perSource.set(id, sig);
    }
    return sig;
  };

  const settle = (gen: number, id: string, result: SourceResult) => {
    if (!alive || gen !== generation) return;
    batch(() => {
      signalOf(id).set(result);
      results.update((m) => ({ ...m, [id]: result }));
      pendingCount.update((n) => Math.max(0, n - 1));
      if (result.state === "ready" && result.items.length > 0) hitCount.update((n) => n + 1);
    });
  };

  const run = (raw: readonly string[], sources: ActiveInstance[]) => {
    const kws = raw.map((k) => k.trim()).filter(Boolean);
    if (kws.length === 0 || sources.length === 0) return;
    const gen = ++generation;
    const abortSignal = searches.next();
    batch(() => {
      keywords.set(kws);
      searched.set(sources);
      pendingCount.set(sources.length);
      hitCount.set(0);
      const initial: Record<string, SourceResult> = {};
      for (const s of sources) {
        const id = s.instance.id;
        initial[id] = PENDING;
        signalOf(id).set(PENDING);
      }
      results.set(initial);
    });

    // Execute (source, keyword) pairs in priority source order with bounded concurrency so top sources settle first.
    const kwCount = kws.length;
    const perSourcePages = sources.map(() => new Array<PromiseSettledResult<SourcePage>>(kwCount));
    const perSourceRemaining = new Array<number>(sources.length).fill(kwCount);
    const totalTasks = sources.length * kwCount;

    void runPool(
      totalTasks,
      MAX_CONCURRENT_SEARCHES,
      async (taskIdx) => {
        const sourceIdx = Math.floor(taskIdx / kwCount);
        const kwIdx = taskIdx % kwCount;
        const source = sources[sourceIdx];
        let outcome: PromiseSettledResult<SourcePage>;
        try {
          outcome = { status: "fulfilled", value: await cachedSourceSearch(source, kws[kwIdx], 1, abortSignal) };
        } catch (reason) {
          outcome = { status: "rejected", reason };
        }
        if (!alive || gen !== generation) return;
        perSourcePages[sourceIdx][kwIdx] = outcome;
        if (--perSourceRemaining[sourceIdx] === 0) {
          settle(gen, source.instance.id, mergePages(perSourcePages[sourceIdx]));
        }
      },
      () => alive && gen === generation && !abortSignal.aborted,
    );
  };

  const summary = () => {
    const total = searched().length;
    const hit = hitCount();
    return pendingCount() > 0 ? t("match.searching", { total, hit }) : t("match.searched", { total, hit });
  };

  return {
    keywords: () => keywords(),
    searched: () => searched(),
    results: () => results(),
    resultOf: (id: string) => signalOf(id)(),
    summary,
    run,
  };
}

/** The keywords' results merged in order and deduplicated in a single pass, with the first failure's reason when all fail. */
function mergePages(pages: readonly PromiseSettledResult<SourcePage>[]): SourceResult {
  let okCount = 0;
  let firstError: unknown = null;
  let hasError = false;
  const seen = new Set<string>();
  const items: SourceItem[] = [];
  for (const p of pages) {
    if (p.status === "fulfilled") {
      okCount += 1;
      for (const item of p.value.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          items.push(item);
        }
      }
    } else if (!hasError) {
      hasError = true;
      firstError = p.reason;
    }
  }
  return okCount === 0 ? { state: "error", message: errorMessage(firstError) } : { state: "ready", items };
}
