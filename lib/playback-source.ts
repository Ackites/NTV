import { type SourceDetail, Sources } from "ntv-native";
import type { Binding } from "../store/bindings";
import type { ActiveInstance } from "../store/instances";
import { cancellable } from "./cancel";
import { errorMessage } from "./error";
import { lineCanPlay } from "./playability";
import { sameTitle } from "./title-match";

export type Playback =
  | { state: "ready"; source: ActiveInstance; detail: SourceDetail; matched: boolean }
  | { state: "choose" }
  /** No playback source is available yet. */
  | { state: "no-sources" }
  /** Every playback source failed its request. */
  | { state: "error"; message: string };

const MAX_CANDIDATES_PER_SOURCE = 2;

/** It has a playable line. */
const isPlayable = (detail: SourceDetail | null | undefined): detail is SourceDetail => !!detail && detail.lines.some(lineCanPlay);

export async function resolvePlayback(
  target: { title: string; year: string | null },
  binding: Binding | null,
  sources: readonly ActiveInstance[],
  /** Aborting (leaving the detail page, a different film) cancels the searches on every source. */
  signal?: AbortSignal,
): Promise<Playback> {
  if (sources.length === 0) return { state: "no-sources" };

  if (binding) {
    const source = sources.find((s) => s.instance.id === binding.instance);
    if (source) {
      try {
        const detail = await Sources.detail(cancellable(source.ref, signal), binding.itemId);
        if (isPlayable(detail)) return { state: "ready", source, detail, matched: false };
      } catch {
        // The bound source is temporarily unavailable or the film was taken down: matched again
      }
    }
  }

  const searches = await Promise.allSettled(sources.map((s) => Sources.search(cancellable(s.ref, signal), target.title, 1)));
  for (const [i, result] of searches.entries()) {
    if (result.status !== "fulfilled") continue;
    const candidates = result.value.items
      .filter((item) => sameTitle(item, target.title, target.year))
      .slice(0, MAX_CANDIDATES_PER_SOURCE);
    for (const candidate of candidates) {
      try {
        const detail = await Sources.detail(cancellable(sources[i].ref, signal), candidate.id);
        if (isPlayable(detail)) return { state: "ready", source: sources[i], detail, matched: true };
      } catch {
      }
    }
  }
  const failures = searches.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failures.length === searches.length) return { state: "error", message: errorMessage(failures[0].reason) };
  return { state: "choose" };
}
