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

  const scope = new AbortController();
  const abort = () => scope.abort();
  if (signal?.aborted) scope.abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    const lookups = sources.map((source) => lookup(source, target, scope.signal));
    let failed = 0;
    let firstError: unknown = null;
    for (const [i, pending] of lookups.entries()) {
      const outcome = await pending;
      if (outcome.state === "found") return { state: "ready", source: sources[i], detail: outcome.detail, matched: true };
      if (outcome.state === "failed") {
        failed += 1;
        firstError ??= outcome.error;
      }
    }
    if (failed === sources.length) return { state: "error", message: errorMessage(firstError) };
    return { state: "choose" };
  } finally {
    scope.abort();
    signal?.removeEventListener("abort", abort);
  }
}

/** The search result on one playback source. */
type Lookup = { state: "found"; detail: SourceDetail } | { state: "none" } | { state: "failed"; error: unknown };

async function lookup(source: ActiveInstance, target: { title: string; year: string | null }, signal: AbortSignal): Promise<Lookup> {
  let items;
  try {
    items = (await Sources.search(cancellable(source.ref, signal), target.title, 1)).items;
  } catch (error) {
    return { state: "failed", error };
  }
  const details = items
    .filter((item) => sameTitle(item, target.title, target.year))
    .slice(0, MAX_CANDIDATES_PER_SOURCE)
    .map((candidate) => Sources.detail(cancellable(source.ref, signal), candidate.id).catch(() => null));
  for (const pending of details) {
    const detail = await pending;
    if (isPlayable(detail)) return { state: "found", detail };
  }
  return { state: "none" };
}
