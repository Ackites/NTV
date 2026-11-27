// Every search has a generation whose stale results are dropped and cancelled, and leaving the component cancels and stops writing too. It has to be created inside a component.
import { batch, cleanup, signal } from "nsh";
import { type SourceItem, Sources } from "ntv-native";
import { cancellable, latest } from "./cancel";
import type { ActiveInstance } from "../store/instances";
import { errorMessage } from "./error";

/** One playback source's search results. */
export type SourceResult =
  | { state: "pending" }
  | { state: "ready"; items: SourceItem[] }
  | { state: "error"; message: string };

export interface SourceSearch {
  /** The keywords of the last search; null before one. */
  keyword: () => string | null;
  /** The sources this search covers (a snapshot taken when it started, so adding or removing sources mid-search does not change the grouping). */
  searched: () => ActiveInstance[];
  /** The results of each source, by instance id. */
  results: () => Record<string, SourceResult>;
  /** A one sentence progress note. */
  summary: () => string;
  run: (keyword: string, sources: ActiveInstance[]) => void;
}

export function sourceSearch(): SourceSearch {
  const keyword = signal<string | null>(null);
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

  const run = (raw: string, sources: ActiveInstance[]) => {
    const kw = raw.trim();
    if (!kw || sources.length === 0) return;
    const gen = ++generation;
    const signal = searches.next();
    batch(() => {
      keyword.set(kw);
      searched.set(sources);
      results.set(Object.fromEntries(sources.map((s) => [s.instance.id, { state: "pending" } as SourceResult])));
    });
    for (const source of sources) {
      const id = source.instance.id;
      Sources.search(cancellable(source.ref, signal), kw, 1).then(
        (page) => settle(gen, id, { state: "ready", items: page.items }),
        (e) => settle(gen, id, { state: "error", message: errorMessage(e) }),
      );
    }
  };

  const summary = () => {
    const list = searched().map((s) => results()[s.instance.id]);
    const pending = list.filter((r) => r?.state === "pending").length;
    const hit = list.filter((r) => r?.state === "ready" && r.items.length > 0).length;
    return pending > 0
      ? `正在搜索 ${searched().length} 个播放源，${hit} 个已有结果`
      : `搜索了 ${searched().length} 个播放源，${hit} 个有结果`;
  };

  return { keyword: () => keyword(), searched: () => searched(), results: () => results(), summary, run };
}
