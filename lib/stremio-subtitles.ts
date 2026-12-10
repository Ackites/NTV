// Runtime Stremio subtitle fan-out: queries all enabled `subtitles` addons matching `(type, videoId)`
// with optional `videoHash`, `videoSize`, and `filename`, merges any inline stream subtitles,
// deduplicates strictly by URL, and returns `MediaSubtitle[]` with isolated headers and auto format.
import { signal, untracked } from "nsh";
import { Stremio, type StremioSubtitle } from "ntv-native";
import type { MediaSubtitle } from "ntv-player";
import type { StremioPlayerContext } from "../nav";
import { addonsForResource } from "../store/stremio";
import { createStremioCancelScope } from "./stremio-meta";

export interface FetchStremioSubtitlesExtras {
  videoHash?: string | null;
  videoSize?: number | null;
  filename?: string | null;
  /** Optional subtitles attached directly to a stream payload before remote addon lookup. */
  inlineSubtitles?: readonly StremioSubtitle[];
  /** Cooperative cancellation signal for concurrent addon subtitle fetches. */
  signal?: AbortSignal;
}

/** Minimal command target matching `VideoPlayer`'s ref (`ref.command("addSubtitles", subs)`). */
export interface SubtitleCommandTarget {
  command(name: string, arg?: unknown): void;
}

const HTTP_URL_RE = /^https?:\/\/\S+$/i;

function normalizeSubtitleUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !HTTP_URL_RE.test(trimmed)) return null;
  return trimmed;
}

function toMediaSubtitle(sub: StremioSubtitle, url: string): MediaSubtitle {
  const lang = sub.lang?.trim() ?? "";
  return {
    url,
    name: null,
    language: lang && lang.toLowerCase() !== "und" ? lang : null,
    format: "auto",
    headers: null,
    isolateHeaders: true,
  };
}

/**
 * Queries all enabled Stremio `subtitles` addons matching `(ctx.type, ctx.videoId)` concurrently
 * via `Promise.allSettled`, merges optional inline subtitles, deduplicates by URL, and returns
 * player-ready `MediaSubtitle[]` with `isolateHeaders: true` and `format: "auto"`.
 */
export async function fetchStremioSubtitles(
  ctx: Pick<StremioPlayerContext, "type" | "videoId"> & {
    filename?: string | null;
    videoSize?: number | null;
  },
  extras?: FetchStremioSubtitlesExtras,
  token?: string,
): Promise<MediaSubtitle[]> {
  const type = ctx.type?.trim();
  const videoId = ctx.videoId?.trim();
  if (!type || !videoId) return [];

  const addons = untracked(() => addonsForResource("subtitles", type, videoId));
  const videoHash = extras?.videoHash?.trim() || null;
  const rawSize = extras?.videoSize ?? ctx.videoSize ?? null;
  const videoSize = typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize > 0 ? Math.round(rawSize) : null;
  const filename = extras?.filename?.trim() || ctx.filename?.trim() || null;

  const seen = new Set<string>();
  const out: MediaSubtitle[] = [];

  const pushUnique = (list: readonly StremioSubtitle[] | undefined) => {
    if (!list) return;
    for (const sub of list) {
      const url = normalizeSubtitleUrl(sub.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push(toMediaSubtitle(sub, url));
    }
  };

  pushUnique(extras?.inlineSubtitles);

  if (addons.length === 0) return out;

  const scope = createStremioCancelScope(extras?.signal, "stremio-subs");
  try {
    const settled = await Promise.allSettled(
      addons.map((addon) => {
        const reqToken = scope.nextToken(addons.length === 1 ? token : undefined);
        return Stremio.fetchSubtitles(
          {
            transportUrl: addon.transportUrl,
            type,
            id: videoId,
            videoHash,
            videoSize,
            filename,
          },
          reqToken,
        );
      }),
    );

    if (scope.isAborted()) return [];

    for (const result of settled) {
      if (result.status === "fulfilled") {
        pushUnique(result.value);
      }
    }
  } finally {
    scope.dispose();
  }

  return out;
}

/**
 * Stateful runtime subtitle injector used by `Player.tsx`.
 *
 * - Runs an initial subtitle lookup immediately on episode start (`start`) with `filename`/`videoSize`.
 * - Runs a hash-matched lookup when `VideoPlayer` emits `onVideoHash` (`onVideoHash`).
 * - Deduplicates subtitle URLs across both phases so already-injected URLs are never pushed twice.
 * - Queues subtitles if they arrive before the native `VideoPlayer` ref attaches, then flushes on `attach`.
 * - Cancels in-flight queries on episode change (`start`/`reset`) or unmount (`dispose`).
 */
export function createStremioSubtitleLoader(
  getPlayer: () => SubtitleCommandTarget | undefined,
  fetchSubs: typeof fetchStremioSubtitles = fetchStremioSubtitles,
) {
  const injectedUrls = new Set<string>();
  const queued: MediaSubtitle[] = [];
  const collected = signal<MediaSubtitle[]>([]);
  let activeCtx: StremioPlayerContext | null = null;
  let activeInline: readonly StremioSubtitle[] | undefined;
  let controller: AbortController | null = null;
  let generation = 0;

  const deliver = (subs: MediaSubtitle[]) => {
    const fresh: MediaSubtitle[] = [];
    for (const sub of subs) {
      if (injectedUrls.has(sub.url)) continue;
      injectedUrls.add(sub.url);
      fresh.push(sub);
    }
    if (fresh.length === 0) return;
    collected.update((prev) => [...prev, ...fresh]);
    const target = getPlayer();
    if (target) {
      target.command("addSubtitles", fresh);
    } else {
      queued.push(...fresh);
    }
  };

  const runFetch = async (
    ctx: StremioPlayerContext,
    gen: number,
    signal: AbortSignal,
    extras?: { videoHash?: string | null; videoSize?: number | null; filename?: string | null; inlineSubtitles?: readonly StremioSubtitle[] },
  ): Promise<MediaSubtitle[]> => {
    if (ctx.live) return [];
    try {
      const subs = await fetchSubs(ctx, {
        videoHash: extras?.videoHash ?? null,
        videoSize: extras?.videoSize ?? ctx.videoSize ?? null,
        filename: extras?.filename ?? ctx.filename ?? null,
        inlineSubtitles: extras?.inlineSubtitles,
        signal,
      });
      if (gen !== generation || signal.aborted) return [];
      deliver(subs);
      return subs;
    } catch {
      return [];
    }
  };

  return {
    /** Reactive list of runtime Stremio subtitles collected for the current episode (for casting & UI). */
    subtitles: () => collected(),

    /** Flushes any subtitles queued prior to native player ref attachment. */
    flush(target?: SubtitleCommandTarget) {
      const player = target ?? getPlayer();
      if (!player || queued.length === 0) return;
      player.command("addSubtitles", queued.splice(0));
    },

    /** Starts a fresh subtitle lifecycle for `ctx` and triggers the initial metadata-based fetch. */
    start(ctx: StremioPlayerContext | null, inlineSubtitles?: readonly StremioSubtitle[]): Promise<MediaSubtitle[]> {
      controller?.abort();
      generation += 1;
      injectedUrls.clear();
      queued.length = 0;
      collected.set([]);
      activeCtx = ctx;
      activeInline = inlineSubtitles;

      if (!ctx || ctx.live) {
        controller = null;
        return Promise.resolve([]);
      }
      controller = new AbortController();
      return runFetch(ctx, generation, controller.signal, { inlineSubtitles });
    },

    /** Triggers a hash-refined subtitle fetch when `VideoPlayer` emits `onVideoHash`. */
    onVideoHash(hash: string, size: number): Promise<MediaSubtitle[]> {
      if (!activeCtx || activeCtx.live || !controller || controller.signal.aborted) {
        return Promise.resolve([]);
      }
      return runFetch(activeCtx, generation, controller.signal, {
        videoHash: hash,
        videoSize: size,
        filename: activeCtx.filename ?? undefined,
        inlineSubtitles: activeInline,
      });
    },

    /** Aborts any in-flight subtitle fetches and clears state on unmount. */
    dispose() {
      controller?.abort();
      controller = null;
      generation += 1;
      activeCtx = null;
      activeInline = undefined;
      injectedUrls.clear();
      queued.length = 0;
      collected.set([]);
    },
  };
}
