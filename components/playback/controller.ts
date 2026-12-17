// The state and actions of a media detail's playback area (drawing no UI), shared by the play button (PlayActions) and the season and episode picking (EpisodeRows)
// while the detail page places them by layout (centered under the still on a phone; the buttons in the side column and the episodes full width below on a sideways tablet).
//
// Dual-pipeline architecture:
// 1. NTV.Source pipeline (`lib/playback-source`): searches user-configured playback source instances on Play tap (or immediately when a binding is remembered).
// 2. Stremio stream pipeline (`lib/stremio-playback`): resolves Stremio/TMDB/Douban targets and queries enabled Stremio `stream` addons (plus inline `meta.videos[].streams`)
//    concurrently without blocking or waiting on `NTV.Source`. Stremio-only users with zero `NTV.Source` instances play smoothly via `StreamPicker` and 1-tap `defaultVideoId` launch.
import { batch, cleanup, computed, effect, resource, signal, untracked } from "nsh";
import type { MediaDetail, SourceDetail, StremioStream } from "ntv-native";
import { errorMessage } from "../../lib/error";
import { t } from "../../lib/i18n";
import { type MatchTarget, titleTarget } from "../../lib/match/target";
import { firstPlayableLine, lineCanPlay } from "../../lib/playability";
import { type Playback, resolvePlayback } from "../../lib/playback-source";
import {
  type AddonStreamGroup,
  isInAppPlayableStream,
  isLiveStremioType,
  launchStremioStream,
  queryStremioStreams,
  resolveStremioTarget,
  stremioStreamIdentity,
  type StremioTarget,
} from "../../lib/stremio-playback";
import { type StremioMediaDetailResult, videosForSeason } from "../../lib/stremio-meta";
import { formatDuration } from "../../lib/time";
import { nav } from "../../nav";
import { bindingOf, bindingsLoaded, sameBinding, setBinding } from "../../store/bindings";
import { canDownloadMedia } from "../../store/capabilities";
import { historyOf, progressOf, resumeTarget, type ResumeTarget } from "../../store/history";
import { activeInstances, instancesLoaded } from "../../store/instances";
import { type MediaKey, mediaKeyOf, type MediaSnapshot } from "../../store/snapshot";
import { addonByInstanceId, enabledStremioAddons } from "../../store/stremio";
import { activeTorrentHandle, stopActiveTorrent } from "../../store/torrent";
import { addonHandlesResource } from "../../lib/stremio-match";
import { Stremio } from "ntv-native";
import { Torrent } from "ntv-torrent";

type MatchedReady = Extract<Playback, { state: "ready" }>;

/** Normalized ready playback target shared by matched NTV sources and pre-resolved non-catalog sources. */
export interface ReadyPlayback {
  state: "ready";
  source: { instance: { id: string; name: string } };
  detail: SourceDetail;
  matched: boolean;
}

/** Pre-resolved playback source for non-catalog items (`source:<instanceId>` or `direct`), bypassing cross-source matching. */
export interface DirectPlaybackSource {
  /** Instance identifier passed to `Player` and `DownloadPanel` (source instance ID, `"direct"`, or `"torrent"`). */
  instanceId: string;
  /** Display name shown on the source action button and accessibility label. */
  instanceName: string;
  /** Resolved `SourceDetail` containing playable lines and episodes (`null` while loading or when unplayable). */
  detail: SourceDetail | null;
  /** True while fetching/inspecting the non-catalog source. */
  loading?: boolean;
  /** Failure message shown under Play when loading/inspection fails. */
  error?: string | null;
  /** Informational note when loaded without any playable stream (e.g. no matching resolver). */
  emptyNote?: string | null;
  /** Optional retry hook invoked when the user taps Play after an error or empty result. */
  onRetry?: () => void;
  /** Whether HTTP downloading via `DownloadPanel` is supported for this source (defaults to `true`). */
  canDownload?: boolean;
}

/** Selected episode/video context when opening Stremio streams from MediaDetail or EpisodeRows. */
export interface StremioEpisodeSelection {
  season?: number | null;
  episode?: number | null;
  videoId?: string | null;
  title?: string | null;
}

/** The binding of the found playback source film. */
const bindingFor = (r: MatchedReady) => ({
  instance: r.source.instance.id,
  itemId: r.detail.item.id,
  title: r.detail.item.title,
});

function isStremioMetaResult(
  value: StremioMediaDetailResult | MediaDetail | null | undefined,
): value is StremioMediaDetailResult {
  return !!value && "stremioType" in value && "inlineStreamsByVideoId" in value;
}

export type PlaybackController = ReturnType<typeof createPlaybackController>;

export function createPlaybackController(source: {
  /** This media (this season of a multi-season show, for the history; only the card's information before the detail loads). */
  media: () => MediaSnapshot;
  /** The information used to match a source (null while the detail loads and only the title after it failed). */
  target: () => MatchTarget | null;
  /** Full media detail or Stremio meta detail for Stremio stream resolution. */
  detail?: () => StremioMediaDetailResult | MediaDetail | null | undefined;
  /** Optional `meta.behaviorHints.defaultVideoId` for 1-tap play on live channels / movies. */
  defaultVideoId?: () => string | null;
  /** Pre-resolved direct/source playback feed for non-catalog items (`source:<instanceId>` or `direct`). */
  directSource?: () => DirectPlaybackSource | null;
}) {
  /** Non-catalog mode bypasses cross-source title matching, bindings, and Stremio stream resolution. */
  const hasDirectMode = () => !!source.directSource;
  const direct = computed<DirectPlaybackSource | null>(() => source.directSource?.() ?? null);
  /** The key of this media (of this season of a multi-season show), used for the binding, the history and the downloads. */
  const key = computed<MediaKey>(
    () => {
      const m = source.media();
      return { catalog: m.catalog, id: m.id, season: m.season ?? null };
    },
    { equals: (a, b) => a.catalog === b.catalog && a.id === b.id && a.season === b.season },
  );
  /** The user tapped "播放": a search by title starts. */
  const requested = signal(false);
  /** "播放" or "下载" was tapped before a source was ready: it carries on once one is. */
  const pending = signal<"play" | "download" | null>(null);
  /** The download panel is open. */
  const downloading = signal(false);

  // ---------------- Stremio pipeline state (runs independently & in parallel with NTV.Source) ----------------

  const stremioMeta = computed<StremioMediaDetailResult | null>(() => {
    if (hasDirectMode()) return null;
    const d = source.detail?.();
    return isStremioMetaResult(d) ? d : null;
  });
  const hasStremioStreamAddons = computed(
    () => !hasDirectMode() && enabledStremioAddons().some((a) => a.manifest.resources.some((r) => r.name === "stream")),
  );
  const hasInlineStreams = computed(() => !hasDirectMode() && (stremioMeta()?.inlineStreamsByVideoId.size ?? 0) > 0);
  /** Whether Stremio streams (installed stream addons or inline meta streams) are available. */
  const stremioAvailable = computed(() => !hasDirectMode() && (hasStremioStreamAddons() || hasInlineStreams()));
  /** True when zero NTV.Source instances exist and Stremio provides playback. */
  const stremioOnly = computed(() => stremioAvailable() && instancesLoaded() && activeInstances().length === 0);

  const stremioOpen = signal(false);
  const stremioLoading = signal(false);
  const stremioError = signal<string | null>(null);
  const stremioGroups = signal<AddonStreamGroup[]>([]);
  const stremioTarget = signal<StremioTarget | null>(null);
  const stremioLaunchingKey = signal<string | null>(null);
  const stremioSelection = signal<StremioEpisodeSelection | null>(null);
  let stremioAbort: AbortController | null = null;
  let stremioGen = 0;
  let disposed = false;
  let launchGen = 0;
  let activeLaunchToken: string | null = null;
  let launchTokenSeq = 0;

  const cancelPendingLaunch = () => {
    launchGen += 1;
    if (activeLaunchToken) {
      const token = activeLaunchToken;
      activeLaunchToken = null;
      try {
        Torrent.cancel(token);
      } catch {
        // Best-effort cancellation if the native Torrent module is mocked without `cancel`.
      }
    }
  };

  cleanup(() => {
    disposed = true;
    stremioAbort?.abort();
    stremioAbort = null;
    cancelPendingLaunch();
  });

  const resetStremioState = () => {
    stremioAbort?.abort();
    stremioAbort = null;
    stremioGen += 1;
    cancelPendingLaunch();
    batch(() => {
      stremioOpen.set(false);
      stremioLoading.set(false);
      stremioError.set(null);
      stremioGroups.set([]);
      stremioTarget.set(null);
      stremioLaunchingKey.set(null);
      stremioSelection.set(null);
    });
  };

  /** Whether to load NTV.Source playback sources: the user asked, a source is remembered, or no source is available (and not Stremio-only or direct mode). */
  const started = computed(
    () =>
      !hasDirectMode() &&
      !stremioOnly() &&
      (requested() || !!bindingOf(key()) || (instancesLoaded() && activeInstances().length === 0)),
  );
  // The last result found: writing the binding after an automatic match changes the playback below, so it is reused instead of requested again
  let last: MatchedReady | null = null;
  // A season change discards the earlier requests and results (the search itself is cancelled when the playback's source changes)
  let shown = mediaKeyOf(untracked(key));
  effect(() => {
    const k = mediaKeyOf(key());
    if (k === shown) return;
    shown = k;
    last = null;
    untracked(() => {
      requested.set(false);
      pending.set(null);
      downloading.set(false);
      resetStremioState();
    });
  });

  const playback = resource(
    () => {
      if (hasDirectMode()) return null;
      const target = source.target();
      if (!instancesLoaded() || !bindingsLoaded() || !started() || !target) return null;
      const k = key();
      return { key: k, target, binding: bindingOf(k), sources: activeInstances() };
    },
    async ({ key: k, target, binding, sources }, { signal }) => {
      if (last && binding && sameBinding(bindingFor(last), binding)) return last;
      const result = await resolvePlayback(target, binding, sources, signal);
      if (result.state === "ready") {
        last = result;
        if (result.matched) {
          untracked(() => setBinding(k, bindingFor(result)));
        }
      }
      return result;
    },
  );

  const ready = computed<ReadyPlayback | null>(() => {
    if (hasDirectMode()) {
      const d = direct();
      if (!d?.detail || !d.detail.lines.some(lineCanPlay)) return null;
      return {
        state: "ready" as const,
        source: { instance: { id: d.instanceId, name: d.instanceName } },
        detail: d.detail,
        matched: false,
      };
    }
    const p = playback();
    return p?.state === "ready" ? p : null;
  });
  /** This media's history (kept across a source change, the line and episode being found again by name). */
  const entry = computed(() => historyOf(key()));
  const resume = computed<ResumeTarget | null>(
    () => {
      const r = ready();
      const e = entry();
      return r && e ? resumeTarget(r.detail.lines, e) : null;
    },
    { equals: (a, b) => a === b || (!!a && !!b && a.line === b.line && a.episode === b.episode && a.position === b.position) },
  );
  const line = computed(() => {
    const r = ready();
    return r ? (resume()?.line ?? Math.max(0, firstPlayableLine(r.detail.lines))) : 0;
  });
  const episodes = computed(() => ready()?.detail.lines[line()]?.episodes ?? []);

  /** Computes the default Stremio episode/video target when the user taps Play or Streams. */
  const defaultStremioSelection = (): StremioEpisodeSelection | null => {
    const meta = untracked(stremioMeta);
    const defaultVid = untracked(() => source.defaultVideoId?.() ?? meta?.defaultVideoId ?? null);
    if (defaultVid) {
      const video = meta?.videoById.get(defaultVid);
      return {
        season: video?.season ?? null,
        episode: video?.episode ?? null,
        videoId: defaultVid,
        title: video?.title ?? null,
      };
    }
    const m = untracked(source.media);
    if (meta) {
      const seasonVideos = videosForSeason(meta, m.season ?? null);
      if (seasonVideos.length > 0) {
        const first = seasonVideos[0];
        return {
          season: first.season ?? m.season ?? null,
          episode: first.episode ?? 1,
          videoId: first.id,
          title: first.title,
        };
      }
      return null;
    }
    const d = untracked(() => source.detail?.());
    const mediaKind = d && !isStremioMetaResult(d) ? d.media.kind : untracked(source.target)?.kind;
    if (mediaKind === "tv") {
      return { season: m.season ?? 1, episode: 1 };
    }
    return null;
  };

  /** Launches a chosen Stremio stream (Direct URL, P2P Torrent, YouTube, External URL). */
  const selectStremioStream = async (
    stream: StremioStream,
    group: AddonStreamGroup,
    targetOverride?: StremioTarget | null,
    selectionOverride?: StremioEpisodeSelection | null,
  ) => {
    if (disposed || stream.kind === "unsupported") return;
    const tgt = targetOverride ?? untracked(stremioTarget);
    if (!tgt) return;
    const sel = selectionOverride ?? untracked(stremioSelection);
    const idKey = stremioStreamIdentity(group.addonInstanceId, stream);

    cancelPendingLaunch();
    const myLaunchGen = launchGen;
    const token = stream.kind === "torrent" ? `stremio-launch:${++launchTokenSeq}` : undefined;
    if (token) activeLaunchToken = token;

    batch(() => {
      stremioError.set(null);
      stremioLaunchingKey.set(idKey);
    });

    try {
      const addon = untracked(() => addonByInstanceId(group.addonInstanceId));
      const res = await launchStremioStream({
        stream,
        addon: addon ?? { instanceId: group.addonInstanceId, name: group.addonName },
        target: tgt,
        media: untracked(source.media),
        season: sel?.season ?? tgt.season,
        episode: sel?.episode ?? tgt.episode,
        episodeTitle: sel?.title ?? null,
        start: 0,
        navigate: "none",
        token,
      });
      if (token && activeLaunchToken === token) activeLaunchToken = null;
      if (disposed || myLaunchGen !== launchGen) {
        const handleId = res.action === "player" ? res.route.stremio?.torrentHandleId : null;
        if (handleId) {
          if (untracked(activeTorrentHandle)?.handleId === handleId) {
            void stopActiveTorrent(false).catch(() => {});
          } else {
            void Torrent.stop(handleId, false).catch(() => {});
          }
        }
        return;
      }
      if (res.action === "error") {
        stremioError.set(res.message);
      } else {
        stremioOpen.set(false);
        if (res.action === "player") nav.push(res.route);
      }
    } finally {
      if (token && activeLaunchToken === token) activeLaunchToken = null;
      if (!disposed && myLaunchGen === launchGen) {
        stremioLaunchingKey.set(null);
      }
    }
  };

  /** Queries Stremio stream addons progressively for `selection`. */
  const runStremioQuery = async (
    selection: StremioEpisodeSelection | null,
    options: { openPicker: boolean; autoPlayDefault?: boolean },
  ) => {
    stremioAbort?.abort();
    const controller = new AbortController();
    stremioAbort = controller;
    const gen = ++stremioGen;
    let autoPlay = !!options.autoPlayDefault;

    batch(() => {
      stremioSelection.set(selection);
      stremioError.set(null);
      stremioGroups.set([]);
      stremioLoading.set(true);
      if (options.openPicker) stremioOpen.set(true);
    });

    try {
      const m = untracked(source.media);
      const detailInput = untracked(() => source.detail?.() ?? source.target());
      const defaultVid = untracked(() => source.defaultVideoId?.() ?? stremioMeta()?.defaultVideoId ?? null);
      const effSeason = selection?.season ?? m.season ?? null;
      const effEpisode = selection?.episode ?? null;
      const effVideoId = selection?.videoId ?? (effEpisode == null ? defaultVid : null);

      const resolved = await resolveStremioTarget(
        m.catalog,
        m.id,
        detailInput,
        effSeason,
        effEpisode,
        effVideoId,
      );
      if (disposed || gen !== stremioGen || controller.signal.aborted) return;

      stremioTarget.set(resolved);
      if (!resolved) {
        stremioLoading.set(false);
        if (autoPlay) {
          autoPlay = false;
          stremioOpen.set(true);
        }
        return;
      }

      // 1-tap immediate playback when `defaultVideoId` carries an inline playable stream.
      if (autoPlay && defaultVid && resolved.videoId === defaultVid && resolved.inlineStreams?.length) {
        const playable = resolved.inlineStreams.find(isInAppPlayableStream);
        if (playable) {
          autoPlay = false;
          stremioLoading.set(false);
          const inlineAddon = resolved.inlineAddon;
          await selectStremioStream(
            playable,
            {
              addonInstanceId: inlineAddon?.instanceId ?? "inline",
              addonName: inlineAddon?.name ?? t("stremio.streams"),
              addonLogo: inlineAddon?.logo ?? null,
              streams: resolved.inlineStreams,
              error: null,
              inline: true,
            },
            resolved,
            selection,
          );
          return;
        }
      }

      const addonOrder = new Map(untracked(enabledStremioAddons).map((a, i) => [a.instanceId, i]));
      const groups = await queryStremioStreams(
        resolved,
        (settled) => {
          if (disposed || gen !== stremioGen || controller.signal.aborted) return;
          stremioGroups.update((prev) => {
            const filtered = prev.filter(
              (g) => !(g.addonInstanceId === settled.addonInstanceId && !!g.inline === !!settled.inline),
            );
            const next = [...filtered, settled];
            next.sort((a, b) => {
              if (a.inline && !b.inline) return -1;
              if (!a.inline && b.inline) return 1;
              return (addonOrder.get(a.addonInstanceId) ?? 9999) - (addonOrder.get(b.addonInstanceId) ?? 9999);
            });
            return next;
          });
        },
        undefined,
        controller.signal,
      );

      if (disposed || gen !== stremioGen || controller.signal.aborted) return;

      batch(() => {
        stremioGroups.set(groups);
        stremioLoading.set(false);
      });

      // 1-tap auto-launch for `defaultVideoId` when exactly one in-app playable stream settled.
      if (autoPlay && defaultVid && resolved.videoId === defaultVid) {
        autoPlay = false;
        const playable: Array<{ stream: StremioStream; group: AddonStreamGroup }> = [];
        for (const group of groups) {
          for (const stream of group.streams) {
            if (isInAppPlayableStream(stream)) playable.push({ stream, group });
          }
        }
        if (playable.length === 1) {
          await selectStremioStream(playable[0].stream, playable[0].group, resolved, selection);
        } else {
          stremioOpen.set(true);
        }
      }
    } catch (err) {
      if (disposed || gen !== stremioGen || controller.signal.aborted) return;
      batch(() => {
        stremioError.set(errorMessage(err));
        stremioLoading.set(false);
        if (autoPlay) stremioOpen.set(true);
      });
    }
  };

  /** Opens `StreamPicker` for a specific episode/video (from EpisodeRows) or default target. */
  const openStreamsFor = (selection: StremioEpisodeSelection | null) => {
    void runStremioQuery(selection, { openPicker: true });
  };

  /** Opens `StreamPicker` for the active/default video, reusing fresh results when already loaded. */
  const openStreams = () => {
    const sel = untracked(stremioSelection) ?? defaultStremioSelection();
    const hasResults = untracked(stremioGroups).length > 0 && !untracked(stremioError);
    if (hasResults || untracked(stremioLoading)) {
      stremioOpen.set(true);
      return;
    }
    void runStremioQuery(sel, { openPicker: true });
  };

  /** Retries either all Stremio stream addons or one specific failed addon instance. */
  const retryStreams = async (addonInstanceId?: string) => {
    if (!addonInstanceId) {
      await runStremioQuery(untracked(stremioSelection) ?? defaultStremioSelection(), { openPicker: true });
      return;
    }
    const tgt = untracked(stremioTarget);
    const addon = untracked(() => addonByInstanceId(addonInstanceId));
    if (!tgt || !addon || !addon.enabled) {
      await runStremioQuery(untracked(stremioSelection) ?? defaultStremioSelection(), { openPicker: true });
      return;
    }
    const candidate = tgt.candidates.find((c) => addonHandlesResource(addon.manifest, "stream", c.type, c.videoId));
    if (!candidate) return;
    stremioError.set(null);
    try {
      const streams = await Stremio.fetchStreams({
        transportUrl: addon.transportUrl,
        type: candidate.type,
        id: candidate.videoId,
      });
      stremioGroups.update((prev) =>
        prev.map((g) => (g.addonInstanceId === addonInstanceId ? { ...g, streams, error: null } : g)),
      );
    } catch (err) {
      stremioGroups.update((prev) =>
        prev.map((g) => (g.addonInstanceId === addonInstanceId ? { ...g, error: errorMessage(err) } : g)),
      );
    }
  };

  /** Opens "选择播放源". */
  const choose = () => {
    const m = source.media();
    nav.push({
      name: "match",
      catalog: m.catalog,
      id: m.id,
      season: m.season ?? null,
      target: source.target() ?? titleTarget(m.title),
    });
  };
  /** Plays one episode (from second `start`). */
  const play = (episode: number, start: number) => {
    const r = ready();
    if (!r) return;
    nav.push({
      name: "player",
      media: source.media(),
      instance: r.source.instance.id,
      itemId: r.detail.item.id,
      lines: r.detail.lines,
      line: line(),
      episode,
      start,
    });
  };
  /** Plays from the resume position (the start of the first episode without a history). */
  const playResume = () => {
    const r = resume();
    play(r?.episode ?? 0, r?.position ?? 0);
  };

  // The search ends after a tap on "播放" or "下载": a hit plays on or opens the download panel while a miss or a failure goes to the button and the caption, waiting for the user's next step
  effect(() => {
    const action = pending();
    if (!action || playback.loading()) return;
    const p = playback();
    if (!p && !playback.error()) return;
    untracked(() => {
      pending.set(null);
      if (p?.state === "ready") {
        if (action === "play") playResume();
        else downloading.set(true);
        return;
      }
      // In hybrid mode, if NTV.Source found no match while Stremio stream addons are active, open StreamPicker cleanly.
      if (action === "play" && stremioAvailable() && (p?.state === "choose" || p?.state === "no-sources")) {
        stremioOpen.set(true);
      }
    });
  });

  const searching = computed(() => {
    if (hasDirectMode()) return !!direct()?.loading;
    if (stremioOnly()) return stremioLoading() && !stremioOpen();
    return started() && (!source.target() || playback.loading() || (!playback() && !playback.error()));
  });

  /** Formats the Play / Resume label once a playable source is ready. */
  const readyPlayLabel = () => {
    const r = resume();
    if (!r) return t("playback.play");
    const eps = episodes();
    const name = eps.length > 1 ? (eps[r.episode]?.name ?? "") : "";
    const time = r.position > 0 ? formatDuration(r.position) : "";
    if (name || time) return t("playback.resume_episode", { episode: name, time }).replace(/\s+/g, " ").trim();
    return t("playback.resume");
  };

  /** The play button's text. */
  const label = computed(() => {
    if (hasDirectMode()) {
      const d = direct();
      if (d?.loading) return t("common.loading");
      if (d?.error) return t("common.retry");
      if (ready()) return readyPlayLabel();
      return t("playback.play");
    }
    if (stremioOnly()) {
      if (searching()) return t("stremio.loadingStreams");
      return t("playback.play");
    }
    const p = playback();
    if (searching()) return t("playback.finding");
    if (playback.error()) return t("playback.find_again");
    if (!p) {
      // Not searched yet: with a history it resumes at the position
      const e = entry();
      return e && e.position > 0 ? t("playback.resume_at", { time: formatDuration(e.position) }) : t("playback.play");
    }
    switch (p.state) {
      case "no-sources":
        return t("playback.add_source");
      case "choose":
        return t("playback.choose_source");
      case "error":
        return t("playback.find_again");
      case "ready":
        return readyPlayLabel();
    }
  });
  /** The progress on the button, shown only when resuming partway into this episode. */
  const progress = computed(() => {
    if (stremioOnly()) return 0;
    const e = entry();
    return e && (resume()?.position ?? 0) > 0 ? progressOf(e) : 0;
  });
  /** A tap on the play button: dispatches direct mode, Stremio-only mode, or runs NTV.Source + Stremio in parallel. */
  const press = () => {
    if (hasDirectMode()) {
      const d = untracked(direct);
      if (d?.loading) return;
      if (untracked(ready)) {
        playResume();
        return;
      }
      d?.onRetry?.();
      return;
    }
    if (untracked(stremioOnly)) {
      const sel = defaultStremioSelection();
      const defaultVid = untracked(() => source.defaultVideoId?.() ?? stremioMeta()?.defaultVideoId ?? null);
      if (defaultVid && sel?.videoId === defaultVid) {
        void runStremioQuery(sel, { openPicker: false, autoPlayDefault: true });
      } else {
        void runStremioQuery(sel, { openPicker: true });
      }
      return;
    }

    // Hybrid mode: kick off Stremio stream query in parallel without blocking NTV.Source.
    if (untracked(stremioAvailable) && !untracked(stremioLoading) && untracked(stremioGroups).length === 0) {
      void runStremioQuery(defaultStremioSelection(), { openPicker: false });
    }

    if (!started()) {
      requested.set(true);
      pending.set("play");
      return;
    }
    const p = playback();
    if (playback.error() || p?.state === "error") {
      pending.set("play");
      return playback.refetch();
    }
    if (p?.state === "no-sources") return nav.push({ name: "source-add" });
    if (p?.state === "choose") return choose();
    playResume();
  };

  /** The playback source button's screen reader text, reading out the current site and line when found. */
  const sourceLabel = computed(() => {
    const r = ready();
    if (!r) {
      const directName = direct()?.instanceName;
      return directName || t("playback.change_source");
    }
    const lineName = r.detail.lines[line()]?.name;
    return t("playback.change_source_current", { name: `${r.source.instance.name}${lineName ? ` · ${lineName}` : ""}` });
  });
  // Capability controls visibility; transient search/loading state only disables an available action.
  const showSources = computed(() => !hasDirectMode() && activeInstances().length > 0);
  const showDownload = computed(() => canDownloadMedia() && (hasDirectMode() ? direct()?.canDownload !== false : showSources()));
  const canChoose = computed(() => showSources() && !searching() && playback()?.state !== "no-sources");
  /** Downloads: the panel opens when a source is found, a search comes first otherwise (opening it on a hit) and a failed search is retried. */
  const canDownload = computed(() => {
    if (!canDownloadMedia()) return false;
    if (hasDirectMode()) {
      const d = direct();
      return !d?.loading && !!ready() && d?.canDownload !== false;
    }
    return (
      !stremioOnly() &&
      !searching() &&
      (!playback() || playback()?.state === "ready" || playback()?.state === "error" || !!playback.error())
    );
  });
  const download = () => {
    if (hasDirectMode()) {
      if (ready() && direct()?.canDownload !== false) downloading.set(true);
      return;
    }
    if (ready()) return downloading.set(true);
    pending.set("download");
    if (!started()) requested.set(true);
    else playback.refetch();
  };

  /** The small line under the play button, giving the reason only for no match or a failure; without any source the button itself asks to add one and nothing extra is written. */
  const note = computed(() => {
    if (hasDirectMode()) {
      const d = direct();
      if (!d || d.loading) return "";
      if (d.error) return d.error;
      if (!ready() && d.emptyNote) return d.emptyNote;
      return "";
    }
    if (stremioOnly()) return "";
    const p = playback();
    if (searching()) return "";
    if (playback.error()) return t("playback.find_failed", { reason: errorMessage(playback.error()) });
    if (!p) return "";
    switch (p.state) {
      case "ready":
      case "no-sources":
        return "";
      case "choose":
        return t("playback.no_match");
      case "error":
        return t("playback.find_failed", { reason: p.message });
    }
  });

  const stremioPanelTitle = computed(() => {
    const sel = stremioSelection();
    if (sel?.season != null && sel?.episode != null) {
      return `${t("stremio.streams")} · S${String(sel.season).padStart(2, "0")}E${String(sel.episode).padStart(2, "0")}`;
    }
    if (sel?.episode != null) {
      return `${t("stremio.streams")} · E${sel.episode}`;
    }
    return t("stremio.streams");
  });

  const stremioLive = computed(() => {
    const tgt = stremioTarget();
    if (tgt) return isLiveStremioType(tgt.type);
    const meta = stremioMeta();
    return meta ? isLiveStremioType(meta.stremioType) : false;
  });

  return {
    media: source.media,
    ready,
    resume,
    line,
    episodes,
    searching,
    label,
    progress,
    note,
    press,
    play,
    choose,
    showSources,
    showDownload,
    addingSource: () => !hasDirectMode() && !stremioOnly() && playback()?.state === "no-sources",
    canChoose,
    sourceLabel,
    canDownload,
    download,
    /** The download panel is open. */
    downloading: () => downloading(),
    closeDownload: () => downloading.set(false),

    // Stremio dual-pipeline exports
    stremioAvailable,
    stremioOnly,
    stremioOpen: () => stremioOpen(),
    stremioLoading: () => stremioLoading(),
    stremioError: () => stremioError(),
    stremioGroups: () => stremioGroups(),
    stremioLaunchingKey: () => stremioLaunchingKey(),
    stremioSelection: () => stremioSelection(),
    stremioPanelTitle,
    stremioLive,
    openStreams,
    openStreamsFor,
    closeStreams: () => stremioOpen.set(false),
    selectStremioStream,
    retryStreams,
  };
}
