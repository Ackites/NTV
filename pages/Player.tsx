// The playback page: the video area (the gesture layer and the controls of components/player, hidden after 3 seconds without input) and below it "now playing" (the cover, the title, the source and the episode name,
// the year, region, genres and rating from components/player/NowPlaying), the synopsis, the lines and episodes and the credits (the synopsis and credits coming from the media library plugin's detail or Stremio `meta`);
// when not full screen a blurred, darkened still fills the page behind (AmbientBackdrop).
// Supports both NTV.Source playback and Stremio streams (direct URL, P2P BitTorrent with live TorrentHud, Live TV without watch-progress history,
// runtime Stremio subtitle injection on start & `onVideoHash`, `bingeGroup` auto-next episode switching, and in-player StreamPicker switching).
import { batch, cleanup, computed, effect, type NativeComponentRef, resource, Scroll, type ScrollRef, signal, Text, untracked, View, windowSize } from "nsh";
import { NavPage } from "nsh/base";
import { currentWindow, titleBar, type WindowMode } from "nsh/desktop";
import { type MediaDetail, type PlayLine, Stremio, type StremioStream } from "ntv-native";
import type { PlayMedia } from "ntv-player";
import { Torrent } from "ntv-torrent";
import { type CoverCapturedEvent, type StreamInfo, type Track, VideoPlayer } from "../components/VideoPlayer";
import { CastOverlay } from "../components/player/CastOverlay";
import { CastPanel } from "../components/player/CastPanel";
import { ChapterPanel } from "../components/player/ChapterPanel";
import { DownloadPanel } from "../components/player/DownloadPanel";
import { EpisodePanel } from "../components/player/EpisodePanel";
import { GestureHud } from "../components/player/GestureHud";
import { AmbientBackdrop, NowPlaying } from "../components/player/NowPlaying";
import { PlayerControls } from "../components/player/PlayerControls";
import { PlayerGestures } from "../components/player/PlayerGestures";
import { PlayerPointer } from "../components/player/PlayerPointer";
import { PlayerSettings } from "../components/player/PlayerSettings";
import { ChapterSkipPill, chapterSkipPrompt } from "../components/player/TimeBar";
import {
  castControl,
  castSubtitleLabel,
  defaultCastSubtitleIndex,
  isCastableSubtitle,
  mergeExternalSubtitles,
} from "../components/player/cast-control";
import { gestureState } from "../components/player/gesture-state";
import { applyMediaAction, type MediaTarget } from "../components/player/media-actions";
import { bindPlayerKeys } from "../components/player/player-keys";
import { boostOf, playerSession } from "../components/player/session";
import { creditsOf, PeopleRow } from "../components/sections/rows";
import { TextBlock } from "../components/sections/text";
import { StreamPicker } from "../components/stremio/StreamPicker";
import { TorrentHud } from "../components/stremio/TorrentHud";
import { notifyCoverChanged } from "../lib/covers";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import {
  coverKeyForDirect,
  coverKeyForEntry,
  DIRECT_CATALOG,
  isDirectCatalog,
  isSourceCatalog,
  isValidCoverKey,
  ntvCoverUri,
  sourceInstanceFromCatalog,
} from "../lib/non-catalog";
import { lineCanPlay } from "../lib/playability";
import { addonHandlesResource, buildStremioVideoId, isStremioCatalog } from "../lib/stremio-match";
import {
  fetchStremioMediaDetail,
  formatStremioVideoLabel,
  nextVideoInMeta,
  type StremioMediaDetailResult,
  videosForSeason,
} from "../lib/stremio-meta";
import {
  type AddonStreamGroup,
  getStremioStreamExtras,
  launchStremioStream,
  queryStremioStreams,
  resolveBingeNextStream,
  resolveStremioTarget,
  stremioStreamIdentity,
  type StremioTarget,
} from "../lib/stremio-playback";
import { createStremioSubtitleLoader } from "../lib/stremio-subtitles";
import { darkWhile } from "../lib/theme";
import { nav, type StremioPlayerContext } from "../nav";
import { canCast, canDownloadMedia } from "../store/capabilities";
import { castPause, castPlay, castSeek, castStatus, castVolume } from "../store/cast";
import { fetchDetail } from "../store/catalog";
import { completedDownloadFor, downloadedSourceName } from "../store/downloads";
import { instanceById } from "../store/instances";
import { audioNightMode, audioPassthrough, decoderMode, playbackRate, quality, resizeMode, setSkip, subtitleStyle, trackPrefs } from "../store/player-prefs";
import { imageReferer, pluginById } from "../store/plugins";
import type { MediaSnapshot } from "../store/snapshot";
import { addonByInstanceId, enabledStremioAddons } from "../store/stremio";
import { activeTorrentHandle, stopActiveTorrent } from "../store/torrent";
import { activeForm, Button, Chip, createFeedback, createSelector, DESKTOP_TITLE_BAR_HEIGHT, Feedback, FORM, GAP, gutter, gutterX, IconButton, isTv, PAGE_END, Panel, PanelSection, SectionHeader, Spinner, wideLayout } from "../ui";

/** The delay (ms) before the controls hide by themselves on phone, tablet, and desktop. */
const CONTROLS_TIMEOUT = 3000;
/** Extended controls auto-hide timeout (ms) on 10-foot TV to allow comfortable remote D-pad navigation. */
const TV_CONTROLS_TIMEOUT = 5000;

/** The height (points) the subtitles keep clear of while the controls show, for the progress bar and times along the bottom. */
const SUBTITLE_INSET_CONTROLS = 56;
/** Extra subtitle bottom clearance (points) when the chapter navigation strip sits above the time bar. */
const SUBTITLE_INSET_CHAPTERS = 96;

/** Brief null gap (ms) when reloading an overridden stream after a playback error. */
const RELOAD_GAP = 50;

/** Not full screen on a phone locks portrait, since merely releasing a landscape lock would leave it sideways without a gravity sensor (or with auto-rotate turned off). Tablets and desktops are not orientation-locked. */
const PORTRAIT_ORIENTATIONS: ("portrait" | "landscape")[] = ["portrait"];
const LANDSCAPE_ORIENTATIONS: ("portrait" | "landscape")[] = ["landscape"];
const ASPECT_VIDEO = { aspectRatio: 16 / 9 } as const;
const FILL_ABSOLUTE = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;
const BOX_NONE = { pointerEvents: "box-none" } as const;

type DetailPayload = { kind: "ntv"; detail: MediaDetail | null } | { kind: "stremio"; result: StremioMediaDetailResult | null };

interface NextStremioEpisode {
  type: string;
  videoId: string;
  showId: string;
  season: number | null;
  episode: number | null;
  title: string | null;
}

/**
 * The video's size (points) on a sideways tablet not full screen: the width always fills between the page margins (lining up with the content, no gap at the right) and the height follows 16:9 without exceeding the first screen less the status bar,
 * the top spacing and the part showing below (about 24 + 16 + 24 points), so the first screen is almost all video and scrolling down reveals the cover, the synopsis, the episodes and the credits.
 * With a window wider than 16:9 the height hits its limit first and the picture keeps letterbox bars in the block according to the scale mode.
 */
function windowedVideo(): { width: number; height: number } {
  const { width, height } = windowSize();
  const w = width - 2 * gutter();
  const chrome = FORM === "desktop" ? (titleBar().height || DESKTOP_TITLE_BAR_HEIGHT) + 40 : 64;
  return { width: w, height: Math.min(Math.round((w * 9) / 16), Math.max(240, height - chrome)) };
}

function initialStremioStreamKey(
  ctx: StremioPlayerContext | undefined,
  episodeUrl: string | undefined,
  episodeKey: string | null | undefined,
): string | null {
  if (!ctx) return null;
  const addonId = ctx.addonInstanceId ?? "inline";
  if (ctx.torrentHandleId && episodeKey?.startsWith("stremio:torrent:")) {
    return `${addonId}|torrent|${episodeKey.slice("stremio:torrent:".length)}`;
  }
  if (episodeUrl) {
    return `${addonId}|url|${episodeUrl}`;
  }
  return null;
}

/** Computes the deterministic cover cache key for the active playback item, or `null` when covers do not apply. */
export function playerCoverKey(
  media: Pick<MediaSnapshot, "catalog" | "id">,
  instance: string,
  itemId: string,
): string | null {
  if (isDirectCatalog(media.catalog)) {
    return media.id.trim() ? coverKeyForDirect(media.id) : null;
  }
  if (isSourceCatalog(media.catalog)) {
    const srcInstance = sourceInstanceFromCatalog(media.catalog) ?? instance;
    return srcInstance && itemId ? coverKeyForEntry(srcInstance, itemId) : null;
  }
  if (!instance || !itemId) return null;
  if (
    instance === "stremio" ||
    instance.startsWith("stremio:") ||
    instance === "torrent" ||
    instance === DIRECT_CATALOG
  ) {
    return null;
  }
  return coverKeyForEntry(instance, itemId);
}

export interface CoverCaptureController {
  readonly key: () => string | null;
  readonly capture: () => boolean;
  readonly onCoverCaptured: (ev: CoverCapturedEvent) => void;
}

/** Coordinates in-player `captureCover` commands with `onCoverCaptured` notifications and UI feedback. */
export function createCoverCapture(options: {
  key: () => string | null;
  player: () => Pick<NativeComponentRef, "command"> | undefined;
  onCaptured?: (uri: string, key: string) => void;
  onToast: (message: string, tone: "ok" | "error") => void;
  onBeforeCapture?: () => void;
}): CoverCaptureController {
  return {
    key: options.key,
    capture: () => {
      const k = untracked(options.key);
      if (!k) return false;
      options.onBeforeCapture?.();
      options.player()?.command("captureCover", { key: k });
      return true;
    },
    onCoverCaptured: (ev) => {
      if (ev.ok) {
        notifyCoverChanged(ev.key);
        if (isValidCoverKey(ev.key)) options.onCaptured?.(ntvCoverUri(ev.key), ev.key);
        options.onToast(t("player.cover_saved"), "ok");
      } else {
        const reason = ev.error?.trim() || t("common.failed");
        options.onToast(t("library.cover_failed", { reason }), "error");
      }
    },
  };
}

export function Player(props: {
  /** This media, which the history and the intro and end credits skipping are recorded against. */
  media: MediaSnapshot;
  /** The matched playback source instance and film id. */
  instance: string;
  itemId: string;
  lines: PlayLine[];
  line: number;
  episode: number;
  /** Where playback starts (seconds), 0 for the beginning. */
  start: number;
  /** Optional Stremio / P2P BitTorrent / Live playback context. */
  stremio?: StremioPlayerContext;
}) {
  // The playback page is always dark (a light theme included), since the controls are drawn over the picture and the episode and settings panels stay dark like a cinema
  darkWhile();
  let player: NativeComponentRef | undefined;
  let scroll: ScrollRef | undefined;

  const stremioCtx = signal<StremioPlayerContext | null>(props.stremio ?? null);
  const initialEp = props.lines[props.line]?.episodes[props.episode];
  const initialKey = initialStremioStreamKey(props.stremio, initialEp?.url, initialEp?.key);
  /** In-player stream override applied when switching streams via StreamPicker or bingeGroup auto-next. */
  const streamOverride = signal<{ media: PlayMedia; subtitle: string; activeKey: string } | null>(null);
  const overrideReloading = signal(false);
  /** Suppresses a stale session error after switching to a new stream until another error occurs. */
  const clearedErrorUrl = signal<string | null>(null);
  let overrideReloadTimer: ReturnType<typeof setTimeout> | undefined;

  const hasTorrentSession = () =>
    !!untracked(stremioCtx)?.torrentHandleId || untracked(activeTorrentHandle) !== null || props.instance === "torrent";

  const session = playerSession({
    media: props.media,
    instance: props.instance,
    itemId: props.itemId,
    lines: props.lines,
    line: props.line,
    episode: props.episode,
    start: props.start,
    live: props.stremio?.live === true,
    player: () => player,
    onActivity: () => poke(),
    onEpisodeSwitch: () => {
      if (hasTorrentSession()) {
        void stopActiveTorrent(false).catch(() => {});
      }
    },
  });

  const isLive = computed(() => session.live() || stremioCtx()?.live === true);

  /** Effective PlayMedia handed to VideoPlayer (enriches Stremio streams with streamHint/live/responseHeaders). */
  const videoMedia = computed<PlayMedia | null>(() => {
    if (overrideReloading()) return null;
    const overridden = streamOverride();
    if (overridden) return overridden.media;
    const base = session.media();
    if (!base) return null;
    const ctx = stremioCtx();
    if (!ctx) return base;
    const extras = getStremioStreamExtras(base.key);
    return {
      ...base,
      streamHint: base.streamHint ?? "auto",
      live: ctx.live === true,
      ...(extras?.responseHeaders ? { responseHeaders: { ...extras.responseHeaders } } : {}),
    };
  });

  const activeError = computed(() => {
    const err = session.error();
    if (!err) return null;
    const curUrl = videoMedia()?.url ?? null;
    return curUrl && clearedErrorUrl() === curUrl ? null : err;
  });

  const desktop = FORM === "desktop";
  const tv = isTv();
  const desktopWin = desktop ? currentWindow() : null;
  let preFullscreenMode: WindowMode = "normal";
  const desktopBarHeight = computed(() => {
    const h = titleBar().height;
    return h > 0 ? h : DESKTOP_TITLE_BAR_HEIGHT;
  });

  const fullscreen = signal(tv);
  /** A landscape window: a sideways tablet or wide desktop window not full screen (the page scrolls and the video with it). */
  const landscape = computed(() => !fullscreen() && wideLayout());
  /** A portrait window: a phone, upright tablet, or narrow desktop window not full screen. */
  const portrait = computed(() => !fullscreen() && !wideLayout());
  /** Which side the panel comes from: the right in full screen, on TV, on a tablet, or on desktop (covering no video) and the bottom on an upright phone. */
  const panelSide = computed<"right" | "bottom">(() => (fullscreen() || activeForm() !== "phone" ? "right" : "bottom"));
  const controls = signal(true);
  const controlsHovered = signal(false);
  const muted = signal(false);
  const locked = signal(false);
  const panel = signal<"settings" | "episodes" | "chapters" | "download" | "cast" | "streams" | null>(null);
  const levels = signal({ brightness: 0.5, volume: 0.5 });

  // Synchronize desktop fullscreen state bidirectionally with the native Window mode.
  if (desktopWin) {
    effect(() => {
      const wantFull = fullscreen();
      const state = untracked(() => desktopWin.state());
      if (!state) return;
      if (wantFull && state.mode !== "fullScreen") {
        preFullscreenMode = state.mode === "maximized" ? "maximized" : "normal";
        desktopWin.setMode("fullScreen");
      } else if (!wantFull && state.mode === "fullScreen") {
        desktopWin.setMode(preFullscreenMode);
      }
    });
    cleanup(
      desktopWin.on("modeChange", ({ mode }) => {
        const isFull = mode === "fullScreen";
        if (untracked(fullscreen) !== isFull) fullscreen.set(isFull);
      }),
    );
    cleanup(() => {
      if (desktopWin.state()?.mode === "fullScreen") {
        desktopWin.setMode(preFullscreenMode);
      }
    });
  }
  /** The video information (the "info" in the playback settings), reported empty first on an episode change and updated once the formats and decoders come in. */
  const streamInfo = signal<StreamInfo | null>(null);
  /** The subtitle and audio delay (seconds), kept only within this playback page (components/player/delay.ts). */
  const subtitleDelay = signal(0);
  const audioDelay = signal(0);
  // Entering full screen puts the page back at the top (the video being its first block filling the screen, with no scrolling)
  effect(() => {
    if (fullscreen()) untracked(() => scroll?.scrollTo({ y: 0, animated: false }));
  });

  /** The media detail (from an NTV catalog plugin or Stremio `meta`) for facts, synopsis, credits, and bingeGroup episode ordering. */
  const isStremioCat = isStremioCatalog(props.media.catalog);
  const catalog = isStremioCat ? undefined : pluginById(props.media.catalog);
  const catalogReferer = catalog ? imageReferer(catalog) : null;
  const detailRes = resource(
    () => (isStremioCat || catalog ? props.media.id : null),
    async (id, { signal }): Promise<DetailPayload> => {
      if (isStremioCat) {
        const result = await fetchStremioMediaDetail(props.media.catalog, id, undefined, signal);
        return { kind: "stremio", result };
      }
      const d = await fetchDetail(catalog!, id, signal);
      return { kind: "ntv", detail: d };
    },
  );
  const stremioMeta = computed<StremioMediaDetailResult | null>(() => {
    if (detailRes.error()) return null;
    const payload = detailRes();
    return payload?.kind === "stremio" ? payload.result : null;
  });
  const detail = computed<MediaDetail | null>(() => {
    if (detailRes.error()) return null;
    const payload = detailRes();
    if (!payload) return null;
    return payload.kind === "stremio" ? (payload.result?.detail ?? null) : payload.detail;
  });
  const people = computed(() => {
    const d = detail();
    return d ? creditsOf(d) : [];
  });

  // ---------------- Runtime Stremio subtitles + onVideoHash injection ----------------

  const subtitleLoader = createStremioSubtitleLoader(() => player);

  // Fire an initial Stremio subtitle query immediately on playback start, episode switch, or same-episode stream switch.
  // Including `videoMedia()?.key` resets `subtitleLoader` when switching streams of the same episode (since the native player
  // clears prior external subtitles on media key change), while URL renewal keeps the same key and avoids duplicate fetches.
  const subtitleTargetKey = computed(() => {
    const ctx = stremioCtx();
    const media = videoMedia();
    if (!ctx || !media) return null;
    return `${ctx.type}|${ctx.videoId}|${ctx.live ? "1" : "0"}|${media.key}`;
  });
  effect(() => {
    const key = subtitleTargetKey();
    if (!key) {
      void subtitleLoader.start(null);
      return;
    }
    const ctx = untracked(stremioCtx);
    const streamExtras = getStremioStreamExtras(untracked(videoMedia)?.key);
    void subtitleLoader.start(ctx, streamExtras?.inlineSubtitles);
  });

  // ---------------- In-player StreamPicker switcher & bingeGroup auto-next ----------------

  const pickerGroups = signal<AddonStreamGroup[]>([]);
  const pickerLoading = signal(false);
  const pickerError = signal<string | null>(null);
  const pickerLaunchingKey = signal<string | null>(null);
  const pickerTarget = signal<StremioTarget | null>(null);
  const pickerEpisodeTitle = signal<string | null>(null);
  let pickerAbort: AbortController | null = null;
  let pickerGen = 0;
  let bingeAbort: AbortController | null = null;
  let bingeBusy = false;
  let playerDisposed = false;
  let switchGen = 0;
  let activeSwitchToken: string | null = null;
  let switchTokenSeq = 0;

  const cancelPendingSwitch = () => {
    switchGen += 1;
    if (activeSwitchToken) {
      const token = activeSwitchToken;
      activeSwitchToken = null;
      try {
        Torrent.cancel(token);
      } catch {
        // Best-effort cancellation if the native Torrent module is mocked without `cancel`.
      }
    }
  };

  const activeStreamKey = computed<string | null>(() => streamOverride()?.activeKey ?? initialKey);

  const nextStremioEpisode = computed<NextStremioEpisode | null>(() => {
    const ctx = stremioCtx();
    if (!ctx || ctx.live) return null;
    const meta = stremioMeta();
    if (meta && meta.videos.length > 0) {
      const next = nextVideoInMeta(meta, ctx.videoId, ctx.season, ctx.episode);
      if (!next) return null;
      return {
        type: ctx.type,
        videoId: next.id,
        showId: ctx.showId,
        season: next.season ?? null,
        episode: next.episode ?? null,
        title: next.title ?? null,
      };
    }
    if (ctx.type === "series" && ctx.season != null && ctx.episode != null && ctx.showId) {
      const d = detail();
      if (d && d.seasons.length > 0) {
        const curSeason = d.seasons.find((s) => s.number === ctx.season);
        if (!curSeason?.episodeCount || ctx.episode < curSeason.episodeCount) {
          const ep = ctx.episode + 1;
          return {
            type: ctx.type,
            videoId: buildStremioVideoId(ctx.showId, ctx.season, ep),
            showId: ctx.showId,
            season: ctx.season,
            episode: ep,
            title: null,
          };
        }
        const nextSeason = d.seasons.find((s) => s.number === ctx.season! + 1);
        if (nextSeason) {
          return {
            type: ctx.type,
            videoId: buildStremioVideoId(ctx.showId, nextSeason.number, 1),
            showId: ctx.showId,
            season: nextSeason.number,
            episode: 1,
            title: null,
          };
        }
        return null;
      }
      if (d?.episodeCount && ctx.episode >= d.episodeCount) return null;
      const ep = ctx.episode + 1;
      return {
        type: ctx.type,
        videoId: buildStremioVideoId(ctx.showId, ctx.season, ep),
        showId: ctx.showId,
        season: ctx.season,
        episode: ep,
        title: null,
      };
    }
    return null;
  });

  const effectiveHasNext = computed(() => session.hasNext() || (!isLive() && nextStremioEpisode() !== null));

  const applySwitchedStream = async (
    stream: StremioStream,
    addon: { instanceId: string; name: string },
    target: Pick<StremioTarget, "type" | "videoId" | "showId" | "season" | "episode">,
    episodeTitle: string | null,
  ): Promise<boolean> => {
    if (playerDisposed) return false;
    cancelPendingSwitch();
    const mySwitchGen = switchGen;
    const token = stream.kind === "torrent" ? `stremio-switch:${++switchTokenSeq}` : undefined;
    if (token) activeSwitchToken = token;

    const prevTorrentId = untracked(stremioCtx)?.torrentHandleId ?? untracked(activeTorrentHandle)?.handleId ?? null;
    const res = await launchStremioStream({
      stream,
      addon,
      target,
      media: props.media,
      season: target.season,
      episode: target.episode,
      episodeTitle,
      start: 0,
      navigate: "none",
      token,
    });
    if (token && activeSwitchToken === token) activeSwitchToken = null;
    if (playerDisposed || mySwitchGen !== switchGen) {
      const handleId = res.action === "player" ? res.route.stremio?.torrentHandleId : null;
      if (handleId) {
        if (untracked(activeTorrentHandle)?.handleId === handleId) {
          void stopActiveTorrent(false).catch(() => {});
        } else {
          void Torrent.stop(handleId, false).catch(() => {});
        }
      }
      return false;
    }
    if (res.action === "error") {
      pickerError.set(res.message);
      return false;
    }
    if (res.action === "external") {
      closePanel();
      return true;
    }
    // Stopping an older torrent handle when switching to a direct URL stream avoids leaking loopback server/peers.
    if (prevTorrentId && !res.route.stremio?.torrentHandleId) {
      await stopActiveTorrent(false).catch(() => {});
    }
    if (playerDisposed || mySwitchGen !== switchGen) return false;
    const nextCtx = res.route.stremio ?? null;
    const epName = res.route.lines[0]?.episodes[0]?.name ?? "";
    const subParts = [addon.name, epName, nextCtx?.streamTitle].filter(Boolean);
    const idKey = stremioStreamIdentity(addon.instanceId, stream);
    batch(() => {
      clearedErrorUrl.set(res.playMedia.url);
      streamInfo.set(null);
      session.onChapters({ chapters: [] });
      streamOverride.set({
        media: res.playMedia,
        subtitle: subParts.join(" · "),
        activeKey: idKey,
      });
      stremioCtx.set(nextCtx);
    });
    session.setPaused(false);
    closePanel();
    return true;
  };

  const loadStreamSwitcher = async (targetEpisode?: NextStremioEpisode | null) => {
    pickerAbort?.abort();
    const controller = new AbortController();
    pickerAbort = controller;
    const gen = ++pickerGen;

    batch(() => {
      pickerError.set(null);
      pickerGroups.set([]);
      pickerLoading.set(true);
      pickerEpisodeTitle.set(targetEpisode?.title ?? null);
    });

    try {
      const ctx = untracked(stremioCtx);
      const detailInput = untracked(() => (isStremioCat ? stremioMeta() : detail()));
      let resolved: StremioTarget | null = null;
      if (targetEpisode) {
        resolved = await resolveStremioTarget(
          props.media.catalog,
          props.media.id,
          detailInput,
          targetEpisode.season,
          targetEpisode.episode,
          targetEpisode.videoId,
        );
        if (!resolved) {
          resolved = {
            type: targetEpisode.type,
            videoId: targetEpisode.videoId,
            showId: targetEpisode.showId,
            season: targetEpisode.season,
            episode: targetEpisode.episode,
            candidates: [{ type: targetEpisode.type, videoId: targetEpisode.videoId }],
          };
        }
      } else if (ctx) {
        resolved = await resolveStremioTarget(
          props.media.catalog,
          props.media.id,
          detailInput,
          ctx.season,
          ctx.episode,
          ctx.videoId,
        );
        if (!resolved) {
          resolved = {
            type: ctx.type,
            videoId: ctx.videoId,
            showId: ctx.showId,
            season: ctx.season ?? null,
            episode: ctx.episode ?? null,
            candidates: [{ type: ctx.type, videoId: ctx.videoId }],
          };
        }
      } else {
        resolved = await resolveStremioTarget(
          props.media.catalog,
          props.media.id,
          detailInput,
          props.media.season ?? null,
          untracked(session.episodeIndex) + 1,
        );
      }

      if (gen !== pickerGen || controller.signal.aborted) return;
      pickerTarget.set(resolved);
      if (!resolved) {
        pickerLoading.set(false);
        return;
      }

      const addonOrder = new Map(untracked(enabledStremioAddons).map((a, i) => [a.instanceId, i]));
      const groups = await queryStremioStreams(
        resolved,
        (settled) => {
          if (gen !== pickerGen || controller.signal.aborted) return;
          pickerGroups.update((prev) => {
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

      if (gen !== pickerGen || controller.signal.aborted) return;
      batch(() => {
        pickerGroups.set(groups);
        pickerLoading.set(false);
      });
    } catch (err) {
      if (gen !== pickerGen || controller.signal.aborted) return;
      batch(() => {
        pickerError.set(errorMessage(err));
        pickerLoading.set(false);
      });
    }
  };

  const openStreamSwitcher = (targetEpisode?: NextStremioEpisode | null) => {
    openPanel("streams");
    void loadStreamSwitcher(targetEpisode ?? null);
  };

  const handleSelectSwitchedStream = async (stream: StremioStream, group: AddonStreamGroup) => {
    if (stream.kind === "unsupported") return;
    const tgt = untracked(pickerTarget);
    if (!tgt) return;
    const key = stremioStreamIdentity(group.addonInstanceId, stream);
    batch(() => {
      pickerError.set(null);
      pickerLaunchingKey.set(key);
    });
    try {
      await applySwitchedStream(
        stream,
        { instanceId: group.addonInstanceId, name: group.addonName },
        tgt,
        untracked(pickerEpisodeTitle),
      );
    } finally {
      if (!playerDisposed) pickerLaunchingKey.set(null);
    }
  };

  const retryStreamSwitcher = async (addonInstanceId?: string) => {
    if (!addonInstanceId) {
      await loadStreamSwitcher();
      return;
    }
    const tgt = untracked(pickerTarget);
    const addon = untracked(() => addonByInstanceId(addonInstanceId));
    if (!tgt || !addon || !addon.enabled) {
      await loadStreamSwitcher();
      return;
    }
    const candidate = tgt.candidates.find((c) => addonHandlesResource(addon.manifest, "stream", c.type, c.videoId));
    if (!candidate) return;
    try {
      const streams = await Stremio.fetchStreams({
        transportUrl: addon.transportUrl,
        type: candidate.type,
        id: candidate.videoId,
      });
      pickerGroups.update((prev) =>
        prev.map((g) => (g.addonInstanceId === addonInstanceId ? { ...g, streams, error: null } : g)),
      );
    } catch (err) {
      pickerGroups.update((prev) =>
        prev.map((g) => (g.addonInstanceId === addonInstanceId ? { ...g, error: errorMessage(err) } : g)),
      );
    }
  };

  const advanceBingeOrPick = async (next: NextStremioEpisode) => {
    if (bingeBusy) return;
    bingeBusy = true;
    bingeAbort?.abort();
    const controller = new AbortController();
    bingeAbort = controller;
    try {
      const ctx = untracked(stremioCtx);
      if (ctx?.bingeGroup && ctx.addonInstanceId) {
        const matched = await resolveBingeNextStream(ctx, next.videoId);
        if (controller.signal.aborted) return;
        if (matched) {
          const addon = untracked(() => addonByInstanceId(ctx.addonInstanceId!));
          const switched = await applySwitchedStream(
            matched,
            {
              instanceId: ctx.addonInstanceId,
              name: addon?.manifest.name ?? t("stremio.streams"),
            },
            next,
            next.title,
          );
          if (switched) return;
        }
      }
      if (!controller.signal.aborted) {
        openStreamSwitcher(next);
      }
    } finally {
      bingeBusy = false;
    }
  };

  /** Drops any active Stremio stream override and stops its torrent handle before returning control to `session` (`NTV.Source`). */
  const clearStreamOverrideForSource = () => {
    cancelPendingSwitch();
    if (hasTorrentSession()) void stopActiveTorrent(false).catch(() => {});
    batch(() => {
      streamOverride.set(null);
      clearedErrorUrl.set(null);
      stremioCtx.set(props.stremio ? { ...props.stremio, torrentHandleId: null } : null);
    });
  };

  const handleNext = () => {
    if (untracked(session.hasNext)) {
      clearStreamOverrideForSource();
      session.advance();
      return;
    }
    const next = untracked(nextStremioEpisode);
    if (next && !untracked(isLive)) {
      void advanceBingeOrPick(next);
    }
  };

  const handleEnd = () => {
    if (untracked(session.hasNext)) {
      clearStreamOverrideForSource();
      session.onEnd();
      return;
    }
    const next = untracked(nextStremioEpisode);
    if (next && !untracked(isLive)) {
      void advanceBingeOrPick(next);
      return;
    }
    session.onEnd();
  };

  const handleRetry = () => {
    clearedErrorUrl.set(null);
    if (untracked(streamOverride)) {
      overrideReloading.set(true);
      clearTimeout(overrideReloadTimer);
      overrideReloadTimer = setTimeout(() => overrideReloading.set(false), RELOAD_GAP);
    }
    session.retry();
  };

  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const feedback = createFeedback();
  const capturedCoverUri = signal<string | null>(null);
  const coverKey = computed(() => playerCoverKey(props.media, props.instance, props.itemId));
  const displayMedia = computed<MediaSnapshot>(() =>
    capturedCoverUri() ? { ...props.media, poster: capturedCoverUri() } : props.media,
  );

  const gestures = gestureState({
    time: () => untracked(session.time),
    duration: () => (untracked(isLive) ? 0 : untracked(session.duration)),
    levels: () => untracked(levels),
    preview: session.preview,
    commitSeek: session.seekTo,
    setLevel: (kind, value) => player?.command(kind, value),
  });

  cleanup(() => {
    playerDisposed = true;
    clearTimeout(hideTimer);
    clearTimeout(overrideReloadTimer);
    subtitleLoader.dispose();
    pickerAbort?.abort();
    bingeAbort?.abort();
    cancelPendingSwitch();
    gestures.dispose();
    if (hasTorrentSession()) {
      void stopActiveTorrent(false).catch(() => {});
    }
  });

  /** Shows the controls and times their hiding while playing (stays up while paused, hovered, on error, during a drag, or with a panel open). */
  const poke = () => {
    controls.set(true);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (
        (!session.paused() || locked()) &&
        !controlsHovered() &&
        !activeError() &&
        !session.scrubbing() &&
        panel() === null
      ) {
        controls.set(false);
      }
    }, tv ? TV_CONTROLS_TIMEOUT : CONTROLS_TIMEOUT);
  };
  poke();

  const setDesktopVolume = (value: number) => {
    const clamped = Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;
    levels.update((prev) => ({ ...prev, volume: clamped }));
    if (clamped > 0 && untracked(muted)) {
      muted.set(false);
      player?.command("mute", false);
    }
    player?.command("volume", clamped);
    poke();
  };

  const toggleMute = () => {
    const next = !untracked(muted);
    muted.set(next);
    player?.command("mute", next);
    poke();
  };

  const back = () => {
    if (untracked(panel) !== null) {
      closePanel();
      return;
    }
    if (!tv && fullscreen()) fullscreen.set(false);
    else nav.pop();
  };

  const toggleFullscreen = () => {
    if (tv) return;
    fullscreen.update((f) => !f);
    poke();
  };

  const openPanel = (which: "settings" | "episodes" | "chapters" | "download" | "cast" | "streams") => {
    if (which === "cast" && !canCast()) return;
    if (which === "download" && !canDownloadMedia()) return;
    controlsHovered.set(false);
    panel.set(which);
    controls.set(true);
    clearTimeout(hideTimer);
  };

  const closePanel = () => {
    panel.set(null);
    poke();
  };

  const coverCapture = createCoverCapture({
    key: coverKey,
    player: () => player,
    onCaptured: (uri) => capturedCoverUri.set(uri),
    onToast: feedback.show,
    onBeforeCapture: closePanel,
  });

  /** Tracks whether the user explicitly turned subtitles off locally (respected when starting a cast). */
  const userSubtitleOff = signal(false);

  /** Full external subtitle list for starting a cast: combines media.subtitles with runtime Stremio subtitles. */
  const castSubtitles = computed(() => mergeExternalSubtitles(videoMedia()?.subtitles ?? [], subtitleLoader.subtitles()));

  const casting = castControl({
    current: () => {
      const url = videoMedia();
      const l = session.line();
      const e = session.episode();
      if (!url || !l || !e) return null;
      const subs = castSubtitles();
      const media = subs === url.subtitles ? url : { ...url, subtitles: subs };
      const local = !stremioCtx() && !!completedDownloadFor(props.media, l.name, session.episodeIndex(), url.key);
      return { media, title: `${props.media.title} ${e.name}`, local, live: isLive() };
    },
    time: () => session.time(),
    skip: () => session.skip(),
    hasNext: () => effectiveHasNext(),
    initialSubtitle: (subs) =>
      defaultCastSubtitleIndex(subs, untracked(session.tracks).text, untracked(userSubtitleOff)),
    onProgress: session.castProgress,
    onEnded: () => {
      if (untracked(effectiveHasNext)) handleNext();
    },
    onEnd: session.resumeAt,
  });

  /** Castable external text subtitle tracks presented in PlayerSettings while casting (pinned to the active cast session snapshot). */
  const castSubtitleTracks = computed<Track[]>(() => {
    const subs = casting.subtitles();
    const active = castStatus().subtitle;
    const localTracks = session.tracks().text;
    const out: Track[] = [];
    for (let i = 0; i < subs.length; i++) {
      if (!isCastableSubtitle(subs[i])) continue;
      out.push({
        id: String(i),
        label: castSubtitleLabel(subs[i], i, out.length + 1, localTracks),
        selected: active === i,
      });
    }
    return out;
  });

  effect(() => {
    videoMedia()?.key;
    userSubtitleOff.set(false);
    if (!untracked(casting.castingTo)) casting.setSubtitleOff(false);
  });

  /**
   * The "source · episode name" under the title: uses Stremio addon/stream title when playing a
   * Stremio stream, or NTV.Source instance name + line + episode name for NTV.Source playback.
   */
  const multiLine = computed(() => props.lines.filter(lineCanPlay).length > 1);
  const subtitle = computed(() => {
    const overridden = streamOverride();
    if (overridden) return overridden.subtitle;
    const ctx = stremioCtx();
    if (ctx) {
      const addonName = ctx.addonInstanceId ? addonByInstanceId(ctx.addonInstanceId)?.manifest.name : null;
      return [addonName ?? session.line()?.name, session.episode()?.name, ctx.streamTitle]
        .filter((s, i, arr) => !!s && arr.indexOf(s) === i)
        .join(" · ");
    }
    // The source is deleted (playing a downloaded episode offline): the name recorded at download time is used
    return [instanceById(props.instance)?.name ?? downloadedSourceName(props.media, props.instance), multiLine() ? session.line()?.name : null, session.episode()?.name]
      .filter(Boolean)
      .join(" · ");
  });

  const canSwitchStreams = computed(
    () =>
      stremioCtx() !== null ||
      enabledStremioAddons().some((a) => a.manifest.resources.some((r) => r.name === "stream")),
  );

  const canDownload = computed(() => canDownloadMedia() && !isLive() && stremioCtx() === null && props.instance !== "torrent");
  const hasChapters = computed(() => !isLive() && session.duration() > 0 && session.chapters().length > 1);
  const showTorrentHud = computed(
    () =>
      (!!stremioCtx()?.torrentHandleId || activeTorrentHandle() !== null || props.instance === "torrent") &&
      !casting.castingTo(),
  );
  const skipPrompt = computed(() => {
    if (casting.castingTo() !== null || isLive() || activeError() || locked() || panel() !== null) return null;
    return chapterSkipPrompt({
      chapters: session.chapters(),
      position: session.position(),
      duration: session.duration(),
      skip: session.skip(),
      dismissed: session.dismissedChapterSkips(),
      hasNext: effectiveHasNext(),
    });
  });

  const handleChapterSkip = () => {
    const prompt = untracked(skipPrompt);
    if (!prompt) return;
    session.dismissChapterSkip(prompt.chapterIndex);
    if (prompt.action === "next-episode") {
      handleNext();
    } else if (prompt.seekTime !== undefined) {
      session.seekTo(prompt.seekTime);
    }
  };

  /** The casting TV's state (handed to the player's media session); null for local playback. */
  const castInfo = computed(() => {
    if (!casting.castingTo()) return null;
    const s = castStatus();
    return { state: s.state, position: s.position, duration: s.duration, deviceName: s.deviceName, speed: s.speed };
  });

  const hasCastSettings = computed(() => !isLive() || castSubtitleTracks().length > 0);
  const showLocalControls = computed(() => controls() && casting.castingTo() === null);

  const mediaSession = computed(() => ({
    title: props.media.title,
    subtitle: subtitle(),
    hasNext: effectiveHasNext(),
  }));

  /** What the notification and lock screen actions apply to: the TV while casting and the local player otherwise. */
  const mediaTarget = (): MediaTarget => {
    const shared = { hasNext: () => untracked(effectiveHasNext), next: handleNext };
    if (untracked(casting.castingTo)) {
      return {
        ...shared,
        play: castPlay,
        pause: castPause,
        seek: castSeek,
        position: () => untracked(castStatus).position,
        duration: () => untracked(castStatus).duration,
      };
    }
    return {
      ...shared,
      play: () => session.setPaused(false),
      pause: () => session.setPaused(true),
      seek: session.seekTo,
      position: () => untracked(session.time),
      duration: () => untracked(session.duration),
    };
  };

  // Hardware keyboard & TV remote shortcuts:
  // - On TV: bound ONLY while controls are hidden (no panel/error) so native D-pad focus navigates visible controls freely.
  // - Elsewhere: disabled while a panel is open or on an error; safely route to TV controls while casting.
  bindPlayerKeys({
    tv,
    enabled: () => (tv ? !controls() && panel() === null && !activeError() : panel() === null && !activeError()),
    chaptersEnabled: () => !tv && casting.castingTo() === null && !isLive() && session.chapters().length > 1,
    seekPercentEnabled: () => !tv && casting.castingTo() === null && !isLive() && session.duration() > 0,
    revealControls: tv ? poke : undefined,
    togglePaused: () => {
      if (untracked(casting.castingTo)) {
        if (untracked(castStatus).state === "playing") castPause();
        else castPlay();
      } else {
        session.togglePaused();
      }
      if (desktop || tv) poke();
    },
    skip: (delta) => {
      if (untracked(casting.castingTo)) {
        const s = untracked(castStatus);
        if (s.duration > 0) castSeek(Math.min(Math.max(s.position + delta, 0), s.duration));
      } else if (tv) {
        const from = untracked(session.time);
        const target = session.skipBy(delta, { silent: true });
        if (target !== null) gestures.nudgeSeek(from, target, untracked(session.duration));
      } else {
        session.skipBy(delta);
      }
      if (desktop) poke();
    },
    volume: (delta) => {
      if (untracked(casting.castingTo)) {
        const v = untracked(castStatus).volume;
        if (v >= 0) castVolume(Math.min(100, Math.max(0, Math.round(v + (delta > 0 ? 5 : -5)))));
      } else {
        if (desktop && delta > 0 && untracked(muted)) {
          muted.set(false);
          player?.command("mute", false);
        }
        gestures.nudge("volume", delta);
      }
    },
    toggleMute: desktop ? toggleMute : undefined,
    toggleFullscreen,
    nextEpisode: desktop
      ? () => {
          if (untracked(effectiveHasNext)) handleNext();
        }
      : undefined,
    seekPercent: desktop
      ? (fraction) => {
          const d = untracked(session.duration);
          if (d > 0) session.seekTo(Math.round(d * fraction));
          poke();
        }
      : undefined,
    prevChapter: session.prevChapter,
    nextChapter: session.nextChapter,
  });

  const hideDesktopCursor = computed(
    () => desktop && fullscreen() && !showLocalControls() && !activeError() && panel() === null,
  );

  /** The video's size: filling the screen in full screen, fixed in a landscape window and full width at 16:9 in portrait. */
  const videoStyle = computed(() => {
    if (fullscreen()) return undefined;
    if (!landscape()) return ASPECT_VIDEO;
    return windowedVideo();
  });
  const fullscreenBoxStyle = computed(() => (fullscreen() ? { height: windowSize().height } : undefined));

  const switchToSourceEpisode = (fn: () => void) => {
    clearStreamOverrideForSource();
    fn();
  };

  const playerStremioVideos = computed(() => {
    const ctx = stremioCtx();
    const meta = stremioMeta();
    if (!ctx || !meta || props.lines.length > 1 || (props.lines[0]?.episodes.length ?? 0) > 1) return [];
    const list = videosForSeason(meta, ctx.season ?? props.media.season ?? null);
    return list.length > 1 ? list : [];
  });
  const isCurrentStremioVideo = createSelector(() => stremioCtx()?.videoId ?? "");

  const episodeList = (variant: "page" | "panel") => (
    <If
      when={playerStremioVideos().length > 1}
      else={
        <EpisodePanel
          variant={variant}
          lines={props.lines}
          line={session.lineIndex()}
          episode={session.episodeIndex()}
          onLine={(index) => switchToSourceEpisode(() => session.switchLine(index))}
          onEpisode={(index) => switchToSourceEpisode(() => session.playEpisode(session.lineIndex(), index))}
        />
      }
    >
      {(() => {
        const inset = variant === "panel" ? "px-4" : gutterX();
        const chips = (
          <View class={`flex-row flex-wrap gap-2 ${inset}`}>
            <Each of={playerStremioVideos()} key={(v) => v.id}>
              {(v, i) => (
                <Chip
                  label={formatStremioVideoLabel(v(), i())}
                  selected={isCurrentStremioVideo(v().id)}
                  class="max-w-56"
                  onPress={() => {
                    const ctx = untracked(stremioCtx);
                    if (!ctx || ctx.videoId === v().id) return;
                    if (variant === "panel") closePanel();
                    void advanceBingeOrPick({
                      type: ctx.type,
                      videoId: v().id,
                      showId: ctx.showId,
                      season: v().season ?? ctx.season ?? null,
                      episode: v().episode ?? i() + 1,
                      title: v().title,
                    });
                  }}
                />
              )}
            </Each>
          </View>
        );
        return variant === "panel" ? (
          <PanelSection title={t("playback.episodes_count", { count: playerStremioVideos().length })}>{chips}</PanelSection>
        ) : (
          <View class="gap-3">
            <SectionHeader title={t("playback.episodes_count", { count: playerStremioVideos().length })} />
            {chips}
          </View>
        );
      })()}
    </If>
  );

  /** The content below the video (in its own scroll view in portrait and right after the video in landscape; the two never appear together). */
  const below = () => (
    <View class={`${GAP.section} pt-6 ${PAGE_END}`}>
      <NowPlaying media={displayMedia()} subtitle={subtitle()} detail={detail()} />
      <If when={detail()?.media.overview}>{(text) => <TextBlock text={text()} lines={3} />}</If>
      {episodeList("page")}
      <If when={people().length > 0}>
        <PeopleRow title={t("sections.cast")} people={people()} referer={catalogReferer} />
      </If>
      <View class="h-4" />
    </View>
  );

  const windowedOrientations = activeForm() === "phone" ? PORTRAIT_ORIENTATIONS : undefined;
  const pageGutter = gutterX();

  return (
    <NavPage
      title={props.media.title}
      headerVisible={false}
      animation={desktop || tv ? "none" : undefined}
      popOnBack={panel() === null && (tv || !fullscreen())}
      onBackPress={() => {
        if (untracked(panel) !== null) {
          closePanel();
          return;
        }
        if (!tv && fullscreen()) fullscreen.set(false);
      }}
      statusBar={{ hidden: tv || fullscreen(), foreground: "light" }}
      android={{ supportedOrientations: tv || fullscreen() ? LANDSCAPE_ORIENTATIONS : windowedOrientations }}
    >
      <View class="flex-1" classList={{ "bg-background": !fullscreen(), "bg-player": fullscreen() }}>
        {/* Outside full screen the ambient backdrop fills the page */}
        <If when={!fullscreen()}>
          <AmbientBackdrop media={displayMedia()} />
        </If>
        {/* Seamless borderless desktop windowed title bar: transparent over AmbientBackdrop, aligned to the 32pt video gutter */}
        <If when={desktop && !fullscreen()}>
          <View
            testID="desktop-player-titlebar"
            desktop={{ windowDrag: true }}
            class={`flex-row items-center ${GAP.element}`}
            style={{
              height: desktopBarHeight(),
              paddingLeft: Math.max(32, titleBar().left + 12),
              paddingRight: Math.max(16, titleBar().right + 12),
            }}
          >
            <View desktop={{ windowDrag: false }} class="flex-none">
              <IconButton icon="back" label={t("common.back")} variant="ghost" size="sm" onPress={back} />
            </View>
            <View class={`min-w-0 flex-1 flex-row items-baseline ${GAP.compact}`}>
              <Text class="shrink text-[16px] font-semibold text-foreground line-clamp-1">
                {props.media.title}
              </Text>
              <If when={subtitle()}>
                {(sub) => (
                  <Text class="min-w-0 flex-1 text-[13px] text-muted-foreground line-clamp-1">
                    {sub()}
                  </Text>
                )}
              </If>
            </View>
          </View>
        </If>
        {/* Only a sideways tablet or wide desktop window scrolls the whole page; grow fills the rest when upright */}
        <Scroll ref={(node) => (scroll = node)} class="flex-1" contentClass="grow" scrollable={landscape()} scrollbar={desktop && !fullscreen()}>
          {/* The video: full screen, full width upright, or a large rounded block inside page margins on landscape tablet/desktop */}
          <View
            classList={{ "pt-[env(safe-area-inset-top)]": !fullscreen() && !desktop, "bg-player": portrait(), [pageGutter]: landscape() }}
            style={fullscreenBoxStyle()}
          >
            {/* Sideways tablet / desktop windowed: breathing room above the rounded video frame */}
            <If when={landscape()}>
              <View class="h-4" />
            </If>
            <View
              class="relative overflow-hidden bg-player"
              classList={{ "flex-1": fullscreen(), "rounded-(--radius)": landscape() }}
              style={videoStyle()}
            >
              <VideoPlayer
                ref={(node: NativeComponentRef) => {
                  player = node;
                  subtitleLoader.flush(node);
                }}
                class={landscape() ? "rounded-(--radius) overflow-hidden" : undefined}
                media={videoMedia()}
                paused={session.paused() || casting.castingTo() !== null}
                rate={isLive() ? 1 : session.rate()}
                resizeMode={resizeMode()}
                decoderMode={decoderMode()}
                subtitleInset={controls() ? (hasChapters() ? SUBTITLE_INSET_CHAPTERS : SUBTITLE_INSET_CONTROLS) : 0}
                quality={quality()}
                subtitleStyle={subtitleStyle()}
                subtitleDelay={subtitleDelay()}
                audioDelay={audioDelay()}
                trackPrefs={trackPrefs()}
                audioNightMode={audioNightMode()}
                audioPassthrough={audioPassthrough()}
                session={mediaSession()}
                cast={castInfo()}
                style={FILL_ABSOLUTE}
                onLoad={(e) => session.onLoad(untracked(isLive) ? { duration: 0 } : e)}
                onProgress={session.onProgress}
                onBuffer={session.onBuffer}
                onError={(e) => {
                  clearedErrorUrl.set(null);
                  session.onError(e);
                }}
                onEnd={handleEnd}
                onTracks={session.onTracks}
                onChapters={session.onChapters}
                onInfo={(e) => streamInfo.set(e)}
                onExpired={session.onExpired}
                onLevels={(e) => levels.set(e)}
                onMedia={(e) => applyMediaAction(e, mediaTarget())}
                onVideoHash={(e) => {
                  void subtitleLoader.onVideoHash(e.hash, e.size);
                }}
                onCoverCaptured={coverCapture.onCoverCaptured}
              />
              <If when={!tv}>
                <If
                  when={desktop}
                  else={
                    <PlayerGestures
                      locked={locked()}
                      duration={activeError() || isLive() ? 0 : session.duration()}
                      pageScroll={landscape()}
                      onTap={() => {
                        if (untracked(controls)) controls.set(false);
                        else poke();
                      }}
                      onDoubleTap={session.togglePaused}
                      onBoost={(on) => {
                        session.boost(on);
                        if (on && untracked(controls)) controls.set(false);
                        gestures.boost(on && !untracked(isLive) ? boostOf(playbackRate()) : null);
                      }}
                      onSeek={(delta, done) => {
                        if (untracked(isLive)) return;
                        // During a gesture only the hint stays (the target time and the duration) and the controls fold away rather than overlapping it
                        if (untracked(controls)) controls.set(false);
                        gestures.seek(delta, done);
                      }}
                      onLevel={(kind, delta, done) => {
                        if (untracked(controls)) controls.set(false);
                        gestures.level(kind, delta, done);
                      }}
                    />
                  }
                >
                  <PlayerPointer
                    hideCursor={hideDesktopCursor()}
                    disabled={!!activeError()}
                    onTogglePaused={() => {
                      session.togglePaused();
                      poke();
                    }}
                    onToggleFullscreen={toggleFullscreen}
                    onVolume={(delta) => {
                      if (delta > 0 && untracked(muted)) {
                        muted.set(false);
                        player?.command("mute", false);
                      }
                      gestures.nudge("volume", delta);
                    }}
                    onActivity={poke}
                  />
                </If>
              </If>
              {/* Compact live P2P BitTorrent HUD pill when playing a Stremio or direct torrent stream */}
              <If when={showTorrentHud()}>
                <View class={`absolute right-3 ${controls() ? "top-14" : "top-3"}`} style={POINTER_NONE}>
                  <TorrentHud />
                </View>
              </If>
              {/* The buffering spinner shows while the controls are hidden too */}
              <If when={session.stalled() && !activeError() && !controls()}>
                <View class="absolute inset-0 items-center justify-center" style={POINTER_NONE}>
                  <Spinner size="lg" />
                </View>
              </If>
              <If when={activeError()}>
                {(message) => (
                  <View class="absolute inset-0 items-center justify-center gap-3 bg-scrim p-6">
                    <Text class="text-sm text-scrim-foreground text-center line-clamp-3">{t("player.failed", { reason: message() })}</Text>
                    <Button label={t("common.retry")} icon="refresh" size="sm" onPress={handleRetry} />
                  </View>
                )}
              </If>
              <If when={gestures.hud()}>{(hud) => <GestureHud hud={hud()} />}</If>
              {/* Keep PlayerControls mounted to avoid native view teardown/recreation on toggles, while gating time/buffering and accessibility when hidden or casting. */}
              <View
                testID={desktop ? "desktop-player-controls" : tv ? "tv-player-controls" : undefined}
                class="absolute inset-0"
                classList={{ hidden: !showLocalControls() }}
                style={showLocalControls() ? BOX_NONE : POINTER_NONE}
                accessibilityElementsHidden={!showLocalControls()}
                onFocusIn={tv ? () => { if (untracked(controls)) poke(); } : undefined}
                onKeyDown={tv ? () => { if (untracked(controls)) poke(); } : undefined}
              >
                <PlayerControls
                  title={props.media.title}
                  subtitle={subtitle()}
                  paused={session.paused()}
                  buffering={showLocalControls() ? session.stalled() : false}
                  error={!!activeError()}
                  time={showLocalControls() ? session.position() : 0}
                  duration={session.duration()}
                  live={isLive()}
                  hasNext={effectiveHasNext()}
                  fullscreen={fullscreen()}
                  locked={locked()}
                  desktop={desktop}
                  tv={tv}
                  volume={desktop ? levels().volume : undefined}
                  muted={desktop ? muted() : undefined}
                  onToggleMute={desktop ? toggleMute : undefined}
                  onVolumeChange={desktop ? setDesktopVolume : undefined}
                  onControlsHoverChange={
                    desktop
                      ? (hovered) => {
                          controlsHovered.set(hovered);
                          if (hovered) {
                            controls.set(true);
                            clearTimeout(hideTimer);
                          } else {
                            poke();
                          }
                        }
                      : undefined
                  }
                  onToggleLock={() => {
                    locked.update((l) => !l);
                    poke();
                  }}
                  onSettings={() => openPanel("settings")}
                  onEpisodes={tv || fullscreen() ? () => openPanel("episodes") : undefined}
                  onDownload={canDownload() ? () => openPanel("download") : undefined}
                  actions={
                    <>
                      <If when={canSwitchStreams()}>
                        <IconButton
                          icon="bolt"
                          label={t("stremio.switchStream")}
                          variant="video"
                          size={tv ? "md" : "sm"}
                          onPress={() => openStreamSwitcher()}
                        />
                      </If>
                      <If when={canCast()}>
                        <IconButton icon="cast" label={t("player.cast")} variant="video" size="sm" onPress={() => openPanel("cast")} />
                      </If>
                    </>
                  }
                  onBack={back}
                  back={desktop ? (fullscreen() ? "button" : "none") : tv || fullscreen() || activeForm() === "phone" ? "button" : "slot"}
                  onTogglePaused={session.togglePaused}
                  onSkip={(delta) => session.skipBy(delta)}
                  onNext={handleNext}
                  onToggleFullscreen={toggleFullscreen}
                  onSeeking={(seconds) => {
                    session.preview(seconds);
                    if (!untracked(controls)) controls.set(true);
                    clearTimeout(hideTimer);
                  }}
                  onSeek={session.seekTo}
                  chapters={session.chapters()}
                  onPrevChapter={session.prevChapter}
                  onNextChapter={session.nextChapter}
                  onOpenChapters={() => openPanel("chapters")}
                />
              </View>
              {/* Transient one-tap OP/ED skip pill for container chapters when no manual skip is configured */}
              <If when={skipPrompt()}>
                {(prompt) => (
                  <ChapterSkipPill
                    kind={prompt().kind}
                    fullscreen={fullscreen()}
                    controlsVisible={showLocalControls()}
                    hasChapters={hasChapters()}
                    onSkip={handleChapterSkip}
                    onDismiss={() => session.dismissChapterSkip(prompt().chapterIndex)}
                  />
                )}
              </If>
              <If when={casting.castingTo()}>
                <CastOverlay
                  title={props.media.title}
                  fullscreen={fullscreen()}
                  back={fullscreen() || activeForm() === "phone" ? "button" : "slot"}
                  onBack={back}
                  onStop={casting.end}
                  onSettings={hasCastSettings() ? () => openPanel("settings") : undefined}
                  onEpisodes={fullscreen() ? () => openPanel("episodes") : undefined}
                  onToggleFullscreen={toggleFullscreen}
                />
              </If>
              {/* Tablet outside full screen: a back button always shown, pinned to the video's top left (desktop uses its windowed top bar) */}
              <If when={activeForm() === "tablet" && !fullscreen()}>
                <View class="absolute left-3 top-2">
                  <IconButton icon="back" label={t("common.back")} variant="video" size="sm" onPress={back} />
                </View>
              </If>
            </View>
          </View>

          {/* Below the video: the cover and title, synopsis, lines and episodes, cast, full width. Upright they sit in their own scroll view (filling the space below the video); sideways they scroll with the page */}
          <If when={portrait()}>
            <Scroll class="flex-1" scrollbar={false}>
              {below()}
            </Scroll>
          </If>
          <If when={landscape()}>{below()}</If>
        </Scroll>

      </View>

      <Panel open={panel() === "settings"} side={panelSide()} title={t("player.settings")} onClose={closePanel}>
        <PlayerSettings
          casting={casting.castingTo() !== null}
          castSpeed={castStatus().speed}
          supportedSpeeds={castStatus().supportedSpeeds}
          onCastSpeed={casting.setSpeed}
          skip={session.skip()}
          time={casting.castingTo() ? castStatus().position : session.time()}
          duration={casting.castingTo() ? castStatus().duration : session.duration()}
          live={isLive()}
          onSkip={(next) => setSkip(props.media, next)}
          audio={session.tracks().audio}
          text={casting.castingTo() ? castSubtitleTracks() : session.tracks().text}
          textOff={casting.castingTo() ? castStatus().subtitle < 0 : session.tracks().textOff}
          secondaryTextOff={casting.castingTo() ? true : session.tracks().secondaryTextOff}
          onTrack={(type, id) => {
            if (untracked(casting.castingTo)) {
              if (type === "text") casting.setSubtitle(id ? Number(id) : -1);
            } else if (type === "secondary-text") {
              session.selectSecondarySubtitle(id);
            } else {
              if (type === "text") {
                userSubtitleOff.set(id === "");
                casting.setSubtitleOff(id === "");
              }
              player?.command("selectTrack", { type, id });
            }
          }}
          heights={session.tracks().video}
          info={streamInfo()}
          subtitleDelay={subtitleDelay()}
          onSubtitleDelay={(s) => subtitleDelay.set(s)}
          audioDelay={audioDelay()}
          onAudioDelay={(s) => audioDelay.set(s)}
          onCaptureCover={
            coverKey()
              ? () => {
                  coverCapture.capture();
                }
              : undefined
          }
        />
      </Panel>
      <Panel open={panel() === "episodes"} side="right" title={t("player.episodes")} onClose={closePanel}>
        {episodeList("panel")}
      </Panel>
      <Panel open={panel() === "chapters"} side={panelSide()} title={t("player.chapters")} onClose={closePanel}>
        <ChapterPanel
          chapters={session.chapters()}
          time={session.time()}
          onSelect={(time) => {
            session.seekTo(time);
            closePanel();
          }}
        />
      </Panel>
      <Panel open={panel() === "streams"} side={panelSide()} title={t("stremio.switchStream")} onClose={closePanel}>
        <StreamPicker
          groups={pickerGroups()}
          loading={pickerLoading()}
          error={pickerError()}
          activeStreamKey={activeStreamKey()}
          launchingStreamKey={pickerLaunchingKey()}
          live={isLive()}
          onSelect={(stream, group) => void handleSelectSwitchedStream(stream, group)}
          onRetry={(addonId) => void retryStreamSwitcher(addonId)}
        />
      </Panel>
      <Panel open={panel() === "cast"} side={panelSide()} title={t("player.cast")} onClose={closePanel}>
        <CastPanel
          onPick={(device) => {
            closePanel();
            casting.begin(device.id);
          }}
        />
      </Panel>
      <Panel open={panel() === "download"} side={panelSide()} title={t("playback.download")} onClose={closePanel}>
        <If when={session.line()}>
          {(l) => <DownloadPanel media={props.media} instance={props.instance} itemId={props.itemId} line={l()} />}
        </If>
      </Panel>
      <Feedback state={feedback} />
    </NavPage>
  );
}
