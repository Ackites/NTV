// The playback page's "now playing": which line and episode, how far it has got, resuming and skipping the intro and end credits, when to record the history, moving on when an episode ends and retrying after an error.
// It only holds the state and the rules without drawing any UI (the same split as components/playback/controller on the detail page):
// the playback page hands the native player's events to it (onLoad, onProgress, onBuffer, onError, onEnd, onTracks)
// and drives the player with the URL, headers, paused flag and speed it gives while drawing the controls from its progress and state; the TV's progress comes back here too while casting (castProgress).
//
// - An episode goes through playUrlOf before reaching the player: a directly playable one is used as it is, a cloud drive and the like has its URL resolved by the playback source itself and a web page by the web resolver (resolved again on a retry);
//   failing to resolve a URL enters the error state like a playback error and can be retried. When a resolved signed direct link expires (the player's expired) it is resolved once more
//   and the new URL handed back under the same key lets the player carry on fetching in place without reloading. A resolved URL that states an expiry is quietly renewed 1 minute before it (renewEarly)
//   and, when that fails, tried again 30 seconds later, only going through expired once the real expiry hits.
// - Resuming, retrying and skipping the intro all use "seek once after this episode loads" (pendingSeek), and no history is recorded before that (which would overwrite the resume position with 0).
// - With an intro set playback starts after it (resuming as usual when the resume position is past it), and reaching "remaining ≤ the end credits" moves straight to the next episode (once only, and not on the last one).
// - The history is recorded on starting, pausing, seeking, changing episodes, finishing and leaving, at most every 5 seconds during playback, and an episode is marked watched before moving on (so resuming starts at the next one).
// - Changing the line tries to stay on the same episode.
// It has to be created inside a component (the URL resolving resources and timers die with the component, which records the history once on unmount).
import { batch, cleanup, computed, effect, type NativeComponentRef, resource, signal, untracked } from "nsh";
import type { PlayLine } from "ntv-native";
import { errorMessage } from "../../lib/error";
import { describePlaybackError, type PlaybackError } from "../../lib/playback-error";
import { playUrlOf, RENEW_AHEAD } from "../../lib/playability";
import { completedDownloadFor } from "../../store/downloads";
import { recordHistory } from "../../store/history";
import { playbackRate, skipOf } from "../../store/player-prefs";
import type { MediaSnapshot } from "../../store/snapshot";
import type { Chapter, Track } from "../VideoPlayer";
import { t } from "../../lib/i18n";
import { pending } from "../../ui";
import { nextChapterTarget, prevChapterTarget } from "./TimeBar";

/** The minimum interval (ms) between history records during playback. */
const SAVE_INTERVAL = 5000;

/** Once playing, the buffering has to last this long (ms) before the spinner shows, so the brief buffering a 10 second seek causes does not flash the play button into a spinner. */
const STALL_DELAY = 600;

/** When the forward or back button is tapped repeatedly, the target only reaches the player this long (ms) after the last tap (see seekTo). */
const SEEK_SETTLE = 250;

/** A resume position under this many seconds starts from the beginning and one this close to the end is not seeked to. */
const RESUME_MARGIN = 5;

/** How long (ms) to wait before retrying an early renewal that failed, and at least how long between renewals (so a URL with a very short life is not renewed constantly). */
const RENEW_RETRY = 30_000;

/** A retry clears the URL first and sets it back this long (ms) later so the player reloads the same URL. */
const RELOAD_GAP = 50;

/** The speed of a long press speed up: 2x below 2x and 3x at 2x or above. */
export const boostOf = (rate: number) => (rate < 2 ? 2 : 3);

/** The audio tracks, subtitles and selectable quality heights the player reports. */
export interface Tracks {
  audio: Track[];
  text: Track[];
  textOff: boolean;
  secondaryTextOff: boolean;
  video: number[];
}

const EMPTY_TRACKS: Tracks = { audio: [], text: [], textOff: true, secondaryTextOff: true, video: [] };

const chaptersEqual = (a: readonly Chapter[], b: readonly Chapter[]) =>
  a.length === b.length &&
  a.every((c, i) => c.time === b[i].time && c.title === b[i].title && c.kind === b[i].kind);

export type PlayerSession = ReturnType<typeof playerSession>;

export function playerSession(deps: {
  /** This media, which the history and the intro and end credits skipping are recorded against. */
  media: MediaSnapshot;
  /** The matched playback source instance and film id (for the history). */
  instance: string;
  itemId: string;
  lines: PlayLine[];
  /** The starting line, episode index and position (seconds, 0 for the beginning), read once at creation and held here afterwards. */
  line: number;
  episode: number;
  start: number;
  /** Explicit live-stream flag when known before playback starts (e.g. Live TV channels). */
  live?: boolean;
  /** The native player (undefined before it is attached), which seek commands go to. */
  player: () => Pick<NativeComponentRef, "command"> | undefined;
  /** Something the user should see changed (a new episode, a seek, a pause, an error, the end), which makes the playback page show the controls. */
  onActivity: () => void;
  /** Optional hook notified when switching to another episode or line (used for torrent handle teardown). */
  onEpisodeSwitch?: () => void;
}) {
  const lineIndex = signal(deps.line);
  const episodeIndex = signal(deps.episode);
  const paused = signal(false);
  const time = signal(0);
  const duration = signal(0);
  const buffering = signal(true);
  const hasLoaded = signal(false);
  const error = signal<string | null>(null);
  /** The preview position while the progress bar (or a horizontal swipe) is dragged; null when it is not. */
  const scrub = signal<number | null>(null);
  /** Retrying: the URL is cleared and set back. */
  const reloading = signal(false);
  /** Speeding up on a long press. */
  const boosting = signal(false);
  /** This episode's audio tracks, subtitles and quality levels. */
  const tracks = signal<Tracks>(EMPTY_TRACKS);
  /** This episode's container chapters (cleared on episode switch/reset). */
  const chapters = signal<Chapter[]>([]);
  /** Chapter indices whose one-tap OP/ED skip pill has been dismissed in the current episode. */
  const dismissedChapterSkips = signal<ReadonlySet<number>>(new Set());

  const line = computed(() => deps.lines[lineIndex()]);
  const episode = computed(() => line()?.episodes[episodeIndex()]);
  const hasNext = computed(() => episodeIndex() + 1 < (line()?.episodes.length ?? 0));
  const skip = computed(() => skipOf(deps.media));
  /** The URL and headers handed to the player for this episode (resolved again on a retry). */
  const playUrl = resource(
    () => (reloading() ? null : (episode() ?? null)),
    async (e, { signal }) => {
      // Completed HLS downloads are cached in SimpleCache under their download-time URLs (no customCacheKey),
      // so prefer the stored download media directly to ensure offline playback and casting hit the local cache.
      const done = untracked(() => {
        const l = line();
        return l ? completedDownloadFor(deps.media, l.name, episodeIndex(), e.key || e.url) : undefined;
      });
      if (done && done.media.url.toLowerCase().includes(".m3u8")) {
        return { ...done.media, renewable: false };
      }
      try {
        return await playUrlOf(e, deps.instance, signal);
      } catch (err) {
        if (done) return { ...done.media, renewable: false };
        throw err;
      }
    },
  );
  const media = computed(() => (reloading() || playUrl.error() ? null : (playUrl() ?? null)));
  /** Live broadcast when explicitly marked on PlayMedia/session or once playback is loaded with no finite duration. */
  const live = computed(() => deps.live === true || media()?.live === true || (hasLoaded() && duration() <= 0));
  const rate = computed(() => (live() ? 1 : boosting() ? boostOf(playbackRate()) : playbackRate()));
  const position = computed(() => scrub() ?? time());
  const scrubbing = computed(() => scrub() !== null);

  /** The position to seek to: seeked once after this episode loads (resuming, retrying, skipping the intro). */
  let pendingSeek = deps.start;
  /** Whether this episode has loaded: time is still 0 before that, so recording would overwrite the resume position with 0. */
  let loaded = false;
  /** Whether this episode has already moved on by the end credits setting (once only). */
  let outroDone = false;
  let lastSave = 0;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;

  /** Records the playback history (skipped for live broadcasts). */
  const save = () => {
    const l = line();
    const e = episode();
    if (!loaded || !l || !e || untracked(live)) return;
    lastSave = Date.now();
    recordHistory({
      media: deps.media,
      instance: deps.instance,
      itemId: deps.itemId,
      lineName: l.name,
      episodeIndex: episodeIndex(),
      episodeName: e.name,
      position: time(),
      duration: duration(),
    });
  };
  /** During playback: recorded only when SAVE_INTERVAL has passed since the last record. */
  const saveSometimes = () => {
    if (Date.now() - lastSave > SAVE_INTERVAL) save();
  };

  cleanup(() => {
    disposed = true;
    save();
    clearTimeout(reloadTimer);
    clearTimeout(renewTimer);
    clearTimeout(seekTimer);
    renewing.abort();
  });

  // The URL is quietly renewed before it expires: the new one goes back under the same key (a mutate that skips the loading state and does not enter the error layer on failure) and the player carries on fetching in place.
  // Leaving the playback page cancels the one in progress and schedules no retry after it fails (which would leave timers behind the page calling the plugin).
  let disposed = false;
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  const renewing = new AbortController();
  const renewEarly = async () => {
    const e = untracked(episode);
    if (!e || disposed) return;
    try {
      const fresh = await playUrlOf(e, deps.instance, renewing.signal);
      // A new episode makes this one unwanted
      if (!disposed && untracked(episode) === e && untracked(playUrl)?.key === fresh.key) playUrl.mutate(fresh);
    } catch (err) {
      if (disposed) return;
      console.warn(`ntv.player: renewing the address early failed, trying again later: ${errorMessage(err)}`);
      renewTimer = setTimeout(() => void renewEarly(), RENEW_RETRY);
    }
  };
  effect(() => {
    const media = playUrl();
    if (!media?.renewable || media.expiresAt == null) return;
    renewTimer = setTimeout(() => void renewEarly(), Math.max(media.expiresAt - RENEW_AHEAD - Date.now(), RENEW_RETRY));
    return () => clearTimeout(renewTimer);
  });

  // A URL that cannot be resolved enters the error state like a playback error and can be retried
  effect(() => {
    const failure = playUrl.error();
    if (!failure) return;
    untracked(() => {
      batch(() => {
        error.set(t("player.resolve_failed", { reason: errorMessage(failure) }));
        buffering.set(false);
      });
      deps.onActivity();
    });
  });

  /** Whether the spinner shows: immediately before the stream loads, after STALL_DELAY once playing (VOD or live), and hidden immediately when buffering ends. */
  const delayedStall = pending(() => buffering() && hasLoaded(), STALL_DELAY, 0);
  const stalled = computed(() => (buffering() && !hasLoaded()) || delayedStall());

  /**
   * Seek coalescing: repeated taps on forward or back move the position on screen at once while only the last target after the taps stop reaches the player (bursts within SEEK_SETTLE becoming one)
   * and the history is recorded once. Every seek makes the player flush its buffers, reopen connections and reset decoders (the FFmpeg audio and libass subtitles),
   * so a dozen seeks a second would rebuild those native parts over and over; coalesced, the player sees one seek however fast the tapping.
   */
  let seekTimer: ReturnType<typeof setTimeout> | undefined;
  /** The target shown but not yet handed to the player (seconds); null for none. */
  let seekTarget: number | null = null;
  const flushSeek = () => {
    clearTimeout(seekTimer);
    seekTimer = undefined;
    if (seekTarget === null) return;
    deps.player()?.command("seek", seekTarget);
    seekTarget = null;
    save();
  };

  /** Seeks to second `seconds` (the end of a drag and the seeks from the keyboard and the notification all come through here); `settle` marks a burst of skips handed over only once it stops, and `notify = false` skips waking full controls (used by TV remote quick-skips that show only `GestureHud`). */
  const seekTo = (seconds: number, settle = false, notify = true) => {
    if (untracked(live)) return;
    seekTarget = seconds;
    batch(() => {
      time.set(seconds);
      scrub.set(null);
    });
    clearTimeout(seekTimer);
    if (settle) seekTimer = setTimeout(flushSeek, SEEK_SETTLE);
    else flushSeek();
    if (notify) deps.onActivity();
  };

  /** Plays episode `e` of line `l` from the beginning, first recording the current episode's progress. */
  const playEpisode = (l: number, e: number) => {
    flushSeek();
    save();
    deps.onEpisodeSwitch?.();
    loaded = false;
    outroDone = false;
    pendingSeek = 0;
    batch(() => {
      lineIndex.set(l);
      episodeIndex.set(e);
      time.set(0);
      duration.set(0);
      error.set(null);
      paused.set(false);
      hasLoaded.set(false);
      buffering.set(true);
      tracks.set(EMPTY_TRACKS);
      chapters.set([]);
      dismissedChapterSkips.set(new Set());
    });
    deps.onActivity();
  };

  /** Changing the line tries to stay on the same episode. */
  const switchLine = (index: number) => {
    const target = Math.min(episodeIndex(), (deps.lines[index]?.episodes.length ?? 1) - 1);
    playEpisode(index, Math.max(target, 0));
  };

  /** Moves to the next episode, marking this one watched first (so resuming starts at the next one). */
  const advance = () => {
    time.set(duration());
    playEpisode(lineIndex(), episodeIndex() + 1);
  };

  /** Retries after an error: resolved again, loaded again and back at the position it failed at. */
  const retry = () => {
    // A seek not yet handed over is dropped: after reloading playback carries on from the on-screen position (time)
    clearTimeout(seekTimer);
    seekTarget = null;
    pendingSeek = untracked(live) ? 0 : time();
    loaded = false;
    batch(() => {
      error.set(null);
      hasLoaded.set(false);
      buffering.set(true);
      reloading.set(true);
    });
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => reloading.set(false), RELOAD_GAP);
  };

  const setPaused = (value: boolean) => {
    paused.set(value);
    save();
    deps.onActivity();
  };

  /** A relative seek (forward or back 10 seconds) kept within this episode, returning the clamped target or `null` while live / duration is unknown. */
  const skipBy = (delta: number, options?: { silent?: boolean }): number | null => {
    if (untracked(live)) return null;
    const d = duration();
    if (d <= 0) return null;
    const from = seekTarget ?? time();
    const target = Math.min(Math.max(from + delta, 0), d);
    seekTo(target, true, !options?.silent);
    return target;
  };

  /** Selects or disables (`""`) the secondary dual-subtitle track on the native player. */
  const selectSecondarySubtitle = (id: string) => {
    deps.player()?.command("selectTrack", { type: "secondary-text", id });
  };

  /** Jumps to current chapter start when >3s past it, else previous chapter; no-op when live or unavailable. */
  const prevChapter = () => {
    if (untracked(live)) return;
    const target = prevChapterTarget(untracked(chapters), seekTarget ?? untracked(time));
    if (target !== null) seekTo(target);
  };

  /** Jumps to the next chapter start; no-op when live or already on the final chapter. */
  const nextChapter = () => {
    if (untracked(live)) return;
    const target = nextChapterTarget(untracked(chapters), seekTarget ?? untracked(time));
    if (target !== null) seekTo(target);
  };

  /** Marks `chapterIndex`'s one-tap OP/ED skip pill dismissed for the remainder of this episode. */
  const dismissChapterSkip = (chapterIndex: number) => {
    dismissedChapterSkips.update((prev) => {
      if (prev.has(chapterIndex)) return prev;
      const next = new Set(prev);
      next.add(chapterIndex);
      return next;
    });
  };

  const onChapters = (e: { chapters: Chapter[] }) => {
    if (chaptersEqual(untracked(chapters), e.chapters)) return;
    batch(() => {
      chapters.set(e.chapters);
      dismissedChapterSkips.set(new Set());
    });
  };

  // ---------- The native player's events ----------

  const onLoad = (e: { duration: number }) => {
    loaded = true;
    outroDone = false;
    const explicitLive = deps.live === true || untracked(media)?.live === true;
    batch(() => {
      duration.set(explicitLive ? 0 : e.duration);
      hasLoaded.set(true);
      buffering.set(false);
    });
    if (untracked(live)) {
      pendingSeek = 0;
      return;
    }
    // An intro is set and playback starts from the beginning: it starts after the intro
    const intro = untracked(skip).intro;
    if (intro > 0 && pendingSeek < intro && (e.duration <= 0 || intro < e.duration - RESUME_MARGIN)) pendingSeek = intro;
    if (pendingSeek > RESUME_MARGIN && (e.duration <= 0 || pendingSeek < e.duration - RESUME_MARGIN)) {
      deps.player()?.command("seek", pendingSeek);
      time.set(pendingSeek);
    }
    pendingSeek = 0;
    save();
  };

  const onProgress = (e: { currentTime: number; duration: number }) => {
    const prevTime = untracked(time);
    const explicitLive = deps.live === true || untracked(media)?.live === true;
    batch(() => {
      // While dragging or with a seek not yet handed to the player the player reports an old position, which does not override the on-screen one
      if (untracked(scrub) === null && seekTarget === null) time.set(e.currentTime);
      if (!explicitLive && e.duration > 0) duration.set(e.duration);
      // Frames advancing proves playback is active: clear initial or stuck live buffering state.
      if (e.currentTime > 0 && (!untracked(hasLoaded) || (untracked(buffering) && e.currentTime > prevTime))) {
        loaded = true;
        hasLoaded.set(true);
        buffering.set(false);
      }
    });
    if (untracked(live)) return;
    // The set end credits are reached: straight to the next episode
    const outro = untracked(skip).outro;
    if (!outroDone && outro > 0 && e.duration > 0 && e.duration - e.currentTime <= outro && untracked(hasNext)) {
      outroDone = true;
      advance();
      return;
    }
    saveSometimes();
  };

  const onError = (e: PlaybackError) => {
    // The raw error code and message only go to the log while the UI shows an explanation in the app's language
    console.warn(`ntv.player: playback error code=${e.code ?? ""} status=${e.status ?? ""} message=${e.message}`);
    batch(() => {
      error.set(describePlaybackError(e));
      buffering.set(false);
    });
    deps.onActivity();
  };

  /** This episode ended: the next one plays if there is one, otherwise it stops at the end. */
  const onEnd = () => {
    if (untracked(hasNext)) return advance();
    time.set(untracked(duration));
    save();
    paused.set(true);
    deps.onActivity();
  };

  // ---------- Casting ----------

  /** The TV's progress while casting, recorded as this episode's progress in the history. */
  const castProgress = (position: number, total: number) => {
    loaded = true;
    batch(() => {
      hasLoaded.set(true);
      time.set(position);
      duration.set(total);
    });
    saveSometimes();
  };

  /** Ends the cast and carries on from `position` on the phone. */
  const resumeAt = (position: number) => {
    time.set(position);
    deps.player()?.command("seek", position);
    paused.set(false);
    deps.onActivity();
  };

  return {
    lineIndex: () => lineIndex(),
    episodeIndex: () => episodeIndex(),
    line,
    episode,
    hasNext,
    /** This episode's resolved URL and headers (casting uses them too); undefined while resolving. */
    playUrl: () => playUrl(),
    /**
     * The episode handed to the player, null while retrying and after a failed resolution (which stops the player). After a failed resolution resource still holds the previous episode's URL
     * and leaving it would keep the player on the previous line (still making sound under the error layer), while switching back to that line would find the same URL identity, which the player takes for a renewal
     * without reloading, so it never reports "loaded" and the spinner keeps turning.
     */
    media,
    /** Whether the active stream is a live broadcast. */
    live,
    paused: () => paused(),
    /** The speed handed to the player, raised temporarily by a long press speed up. */
    rate,
    /** This media's intro and end credits skipping settings. */
    skip,
    time: () => time(),
    duration: () => duration(),
    /** The position shown on the controls: the preview one while dragging. */
    position,
    scrubbing,
    /** Shows the spinner. */
    stalled,
    error: () => error(),
    tracks: () => tracks(),
    chapters: () => chapters(),
    dismissedChapterSkips: () => dismissedChapterSkips(),

    playEpisode,
    switchLine,
    advance,
    retry,
    /** Seeks to second `seconds`, handing it to the player at once (a drag ending, the keyboard, the notification). */
    seekTo: (seconds: number) => seekTo(seconds),
    skipBy,
    selectSecondarySubtitle,
    prevChapter,
    nextChapter,
    dismissChapterSkip,
    setPaused,
    togglePaused: () => setPaused(!untracked(paused)),
    /** Previews `seconds` while dragging (the progress bar follows it and the player's progress does not override it for now); null ends the drag. */
    preview: (seconds: number | null) => scrub.set(seconds),
    boost: (on: boolean) => boosting.set(on),

    onLoad,
    onProgress,
    onBuffer: (e: { isBuffering: boolean }) => buffering.set(e.isBuffering),
    onError,
    onEnd,
    onTracks: (e: Tracks) => tracks.set({ ...e, secondaryTextOff: e.secondaryTextOff ?? true }),
    onChapters,
    /** An expired link: a renewable one is resolved again (and until the new URL arrives the player carries on with the data already fetched). */
    onExpired: () => {
      if (untracked(playUrl)?.renewable && !untracked(playUrl.loading)) playUrl.refetch();
    },

    castProgress,
    resumeAt,
  };
}
