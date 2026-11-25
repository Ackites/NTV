import { Catalog, type VodDetail } from "ntv-native";
import type { Binding } from "../store/bindings";
import type { Source } from "../store/sources";
import { errorMessage } from "./error";
import { sameTitle } from "./title-match";

export type Playback =
  | { state: "ready"; source: Source; vod: VodDetail; matched: boolean }
  | { state: "choose" }
  | { state: "no-sources" }
  | { state: "error"; message: string };

const MAX_CANDIDATES_PER_SOURCE = 2;

export const isPlayable = (vod: VodDetail | null | undefined): vod is VodDetail =>
  !!vod && vod.lines.some((l) => l.playable && l.episodes.length > 0);

export async function resolvePlayback(
  target: { title: string; year: string | null },
  binding: Binding | null,
  sources: readonly Source[],
): Promise<Playback> {
  if (sources.length === 0) return { state: "no-sources" };

  if (binding) {
    const source = sources.find((s) => s.api === binding.api);
    if (source) {
      try {
        const vod = await Catalog.detail(source.api, binding.vodId);
        if (isPlayable(vod)) return { state: "ready", source, vod, matched: false };
      } catch {
      }
    }
  }

  const searches = await Promise.allSettled(sources.map((s) => Catalog.search(s.api, target.title, 1)));
  for (const [i, result] of searches.entries()) {
    if (result.status !== "fulfilled") continue;
    const candidates = result.value.items
      .filter((vod) => sameTitle(vod, target.title, target.year))
      .slice(0, MAX_CANDIDATES_PER_SOURCE);
    for (const candidate of candidates) {
      try {
        const vod = await Catalog.detail(sources[i].api, candidate.id);
        if (isPlayable(vod)) return { state: "ready", source: sources[i], vod, matched: true };
      } catch {
      }
    }
  }
  const failures = searches.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failures.length === searches.length) return { state: "error", message: errorMessage(failures[0].reason) };
  return { state: "choose" };
}
