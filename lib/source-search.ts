import { batch, cleanup, signal } from "nsh";
import { Catalog, type VodSummary } from "ntv-native";
import type { Source } from "../store/sources";
import { errorMessage } from "./error";

export type SourceResult =
  | { state: "pending" }
  | { state: "ready"; items: VodSummary[]; total: number }
  | { state: "error"; message: string };

export interface SourceSearch {
  /** The keywords of the last search; null before one. */
  keyword: () => string | null;
  searched: () => Source[];
  results: () => Record<string, SourceResult>;
  /** A one sentence progress note. */
  summary: () => string;
  run: (keyword: string, sources: Source[]) => void;
}

export function sourceSearch(): SourceSearch {
  const keyword = signal<string | null>(null);
  const searched = signal<Source[]>([]);
  const results = signal<Record<string, SourceResult>>({});
  let generation = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const settle = (gen: number, id: string, result: SourceResult) => {
    if (!alive || gen !== generation) return;
    results.update((m) => ({ ...m, [id]: result }));
  };

  const run = (raw: string, sources: Source[]) => {
    const kw = raw.trim();
    if (!kw || sources.length === 0) return;
    const gen = ++generation;
    batch(() => {
      keyword.set(kw);
      searched.set(sources);
      results.set(Object.fromEntries(sources.map((s) => [s.id, { state: "pending" } as SourceResult])));
    });
    for (const source of sources) {
      Catalog.search(source.api, kw, 1).then(
        (page) => settle(gen, source.id, { state: "ready", items: page.items, total: page.total }),
        (e) => settle(gen, source.id, { state: "error", message: errorMessage(e) }),
      );
    }
  };

  const summary = () => {
    const list = searched().map((s) => results()[s.id]);
    const pending = list.filter((r) => r?.state === "pending").length;
    const hit = list.filter((r) => r?.state === "ready" && r.items.length > 0).length;
    return pending > 0
      ? `正在搜索 ${searched().length} 个资源站，${hit} 个已有结果`
      : `搜索了 ${searched().length} 个资源站，${hit} 个有结果`;
  };

  return { keyword: () => keyword(), searched: () => searched(), results: () => results(), summary, run };
}
