// The same keywords searched across every playback source instance: queried concurrently, recorded per instance and displayed as they come back.
// One source's several keywords are searched at once with the results merged in keyword order and deduplicated by film id; one success counts as success and only all failing is a failure.
// Every search has a generation whose stale results are dropped and cancelled, and leaving the component cancels and stops writing too. It has to be created inside a component.
import { batch, cleanup, signal } from "nsh";
import { type SourceItem, type SourcePage, Sources } from "ntv-native";
import { cancellable, latest } from "./cancel";
import type { ActiveInstance } from "../store/instances";
import { errorMessage } from "./error";
import { t } from "./i18n";

/** One playback source's search results. */
export type SourceResult =
  | { state: "pending" }
  | { state: "ready"; items: SourceItem[] }
  | { state: "error"; message: string };

export interface SourceSearch {
  /** The keywords of the last search; null before one. */
  keywords: () => readonly string[] | null;
  /** The sources this search covers (a snapshot taken when it started, so adding or removing sources mid-search does not change the grouping). */
  searched: () => ActiveInstance[];
  /** The results of each source, by instance id. */
  results: () => Record<string, SourceResult>;
  /** A one sentence progress note. */
  summary: () => string;
  /** Starts a search (ignored without keywords or sources). */
  run: (keywords: readonly string[], sources: ActiveInstance[]) => void;
}

export function sourceSearch(): SourceSearch {
  const keywords = signal<readonly string[] | null>(null);
  const searched = signal<ActiveInstance[]>([]);
  const results = signal<Record<string, SourceResult>>({});
  let generation = 0;
  let alive = true;
  const searches = latest();
  cleanup(() => {
    alive = false;
    searches.dispose();
  });

  const settle = (gen: number, id: string, result: SourceResult) => {
    if (!alive || gen !== generation) return;
    results.update((m) => ({ ...m, [id]: result }));
  };

  const run = (raw: readonly string[], sources: ActiveInstance[]) => {
    const kws = raw.map((k) => k.trim()).filter(Boolean);
    if (kws.length === 0 || sources.length === 0) return;
    const gen = ++generation;
    const signal = searches.next();
    batch(() => {
      keywords.set(kws);
      searched.set(sources);
      results.set(Object.fromEntries(sources.map((s) => [s.instance.id, { state: "pending" } as SourceResult])));
    });
    for (const source of sources) {
      const id = source.instance.id;
      Promise.allSettled(kws.map((kw) => Sources.search(cancellable(source.ref, signal), kw, 1))).then((pages) =>
        settle(gen, id, mergePages(pages)),
      );
    }
  };

  const summary = () => {
    const list = searched().map((s) => results()[s.instance.id]);
    const pending = list.filter((r) => r?.state === "pending").length;
    const hit = list.filter((r) => r?.state === "ready" && r.items.length > 0).length;
    return pending > 0
      ? t("match.searching", { total: searched().length, hit })
      : t("match.searched", { total: searched().length, hit });
  };

  return { keywords: () => keywords(), searched: () => searched(), results: () => results(), summary, run };
}

/** The keywords' results merged in order and deduplicated, with the first failure's reason when all fail. */
function mergePages(pages: PromiseSettledResult<SourcePage>[]): SourceResult {
  const ok = pages.filter((p): p is PromiseFulfilledResult<SourcePage> => p.status === "fulfilled");
  if (ok.length === 0) {
    const first = pages.find((p): p is PromiseRejectedResult => p.status === "rejected");
    return { state: "error", message: errorMessage(first?.reason) };
  }
  const seen = new Set<string>();
  const items = ok.flatMap((p) => p.value.items).filter((item) => !seen.has(item.id) && !!seen.add(item.id));
  return { state: "ready", items };
}
