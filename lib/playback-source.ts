// Finding a playback source for a media: the remembered binding first and, without one or once it has lapsed, a search across the playback source instances scored by confidence (lib/match)
// taking the one with a playable line. Without a hit the user picks by hand.
//
// On one source several keywords are searched in turn (lib/match/keywords), the matches ordered by confidence, the details of the first few fetched at once and the first playable one used;
// a strong match stops it and with only weak ones the next keyword is tried.
// Several sources are searched at once and their results taken in list order: a strong match from an earlier one is used without waiting for the rest
// and with no strong match the earliest weak one is used. Once settled the other searches are cancelled.
import { type SourceDetail, Sources } from "ntv-native";
import type { Binding } from "../store/bindings";
import type { ActiveInstance } from "../store/instances";
import { cancellable } from "./cancel";
import { errorMessage } from "./error";
import { searchKeywords } from "./match/keywords";
import { compareMatch, createMatcher, type Match, type Matcher, rankItems } from "./match/score";
import type { MatchTarget } from "./match/target";
import { lineCanPlay } from "./playability";

export type Playback =
  /** Found: a `matched` of true means this automatic match found it (the caller should remember it). */
  | { state: "ready"; source: ActiveInstance; detail: SourceDetail; matched: boolean }
  /** Nothing matched that can play, so the user has to pick by hand. */
  | { state: "choose" }
  /** No playback source is available yet. */
  | { state: "no-sources" }
  /** Every playback source failed its request. */
  | { state: "error"; message: string };

/** How many candidates' details are fetched per keyword (namesakes are mostly other seasons or versions). Apple CMS search results carry the lines themselves, so no detail is requested. */
const MAX_CANDIDATES = 3;

/** It has a playable line. */
const isPlayable = (detail: SourceDetail | null | undefined): detail is SourceDetail => !!detail && detail.lines.some(lineCanPlay);

export async function resolvePlayback(
  target: MatchTarget,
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

  const matcher = createMatcher(target);
  const keywords = searchKeywords(target);
  // On returning (found, or everything tried) the searches still running are all cancelled
  const scope = new AbortController();
  const abort = () => scope.abort();
  if (signal?.aborted) scope.abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    const lookups = sources.map((source) => lookup(source, matcher, keywords, scope.signal));
    let failed = 0;
    let firstError: unknown = null;
    let fallback: { source: ActiveInstance; detail: SourceDetail } | null = null;
    for (const [i, pending] of lookups.entries()) {
      const outcome = await pending;
      if (outcome.state === "found") {
        if (outcome.match.tier === "strong") return { state: "ready", source: sources[i], detail: outcome.detail, matched: true };
        fallback ??= { source: sources[i], detail: outcome.detail };
      } else if (outcome.state === "failed") {
        failed += 1;
        firstError ??= outcome.error;
      }
    }
    if (fallback) return { state: "ready", ...fallback, matched: true };
    if (failed === sources.length) return { state: "error", message: errorMessage(firstError) };
    return { state: "choose" };
  } finally {
    scope.abort();
    signal?.removeEventListener("abort", abort);
  }
}

/** The search result on one playback source. */
type Lookup = { state: "found"; detail: SourceDetail; match: Match } | { state: "none" } | { state: "failed"; error: unknown };

/**
 * Searches on one source with the keywords in turn, stopping at a strong match and otherwise keeping the best weak one.
 * A failure on the first keyword fails the whole source (mostly the site being down, where another keyword would not help) while later failures are skipped.
 */
async function lookup(source: ActiveInstance, matcher: Matcher, keywords: readonly string[], signal: AbortSignal): Promise<Lookup> {
  let best: Extract<Lookup, { state: "found" }> | null = null;
  const seen = new Set<string>();
  for (const [i, keyword] of keywords.entries()) {
    let items;
    try {
      items = (await Sources.search(cancellable(source.ref, signal), keyword, 1)).items;
    } catch (error) {
      if (i === 0) return { state: "failed", error };
      continue;
    }
    // Films an earlier keyword already saw are not fetched again
    const fresh = items.filter((item) => !seen.has(item.id));
    for (const item of items) seen.add(item.id);
    const found = await firstPlayable(source, rankItems(fresh, matcher).slice(0, MAX_CANDIDATES), signal);
    if (found && (!best || compareMatch(found.match, best.match) > 0)) best = found;
    if (best?.match.tier === "strong") return best;
  }
  return best ?? { state: "none" };
}

/** The candidates' details are fetched at once and the first playable one in confidence order is used, a failed detail counting as unplayable. */
async function firstPlayable(
  source: ActiveInstance,
  candidates: ReturnType<typeof rankItems>,
  signal: AbortSignal,
): Promise<Extract<Lookup, { state: "found" }> | null> {
  const details = candidates.map(({ item }) => Sources.detail(cancellable(source.ref, signal), item.id).catch(() => null));
  for (const [i, pending] of details.entries()) {
    const detail = await pending;
    if (isPlayable(detail)) return { state: "found", detail, match: candidates[i].match };
  }
  return null;
}
