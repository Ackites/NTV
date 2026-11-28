// The playback page: the video area (the gesture layer and the controls of components/player, hidden after 3 seconds without input) and below it "now playing" (the cover, the title, the source and the episode name,
// the year, region, genres and rating from components/player/NowPlaying), the synopsis, the lines and episodes and the credits (the synopsis and credits coming from the media library plugin's detail);
// when not full screen a blurred, darkened still fills the page behind (AmbientBackdrop). Everything is stacked vertically without columns, the whole page being one scroll view with the video as its first block:
// - full screen: the video block fills the screen with the page back at the top and not scrolling, and the back button sits in the controls.
// The layouts only change sizes, class names and styles while the video stays the same node, so rotating and entering or leaving full screen never reloads it.
// Full screen locks landscape, hides the status bar and makes the back key leave it first; the episodes and the playback settings are a right side panel in full screen and on a tablet, while on an upright phone the settings are a bottom panel.
// Casting (DLNA): the local player pauses and the picture becomes the casting controls (CastOverlay), a new episode is cast when one is picked, the next is cast when the TV finishes an episode,
// the progress is recorded as usual, ending the cast carries on from the TV's position on the phone and leaving the page ends the cast.
// In the background the player hooks up the system media session (controllable from the notification bar and the lock screen), local playback and casting both continue in the background and with the screen off, an episode ending moves on as usual
// and the actions on the notification (media events) land on the local or the casting side as it stands (components/player/media-actions).
// The hardware keyboard: space / K play and pause, ← / → back and forward 10 seconds, ↑ / ↓ the volume and F full screen (components/player/player-keys).
import { batch, cleanup, effect, type NativeComponentRef, resource, Scroll, type ScrollRef, signal, Text, untracked, View, windowSize } from "nsh";
import { NavPage } from "nsh/base";
import type { PlayLine } from "ntv-native";
import { errorMessage } from "../lib/error";
import { lineCanPlay, playUrlOf } from "../lib/playability";
import { type Track, VideoPlayer } from "../components/VideoPlayer";
import { EpisodePanel } from "../components/player/EpisodePanel";
import { AmbientBackdrop, NowPlaying } from "../components/player/NowPlaying";
import { PeopleRow } from "../components/sections/rows";
import { TextBlock } from "../components/sections/text";
import { GestureHud } from "../components/player/GestureHud";
import { gestureState } from "../components/player/gesture-state";
import { PlayerControls } from "../components/player/PlayerControls";
import { PlayerGestures } from "../components/player/PlayerGestures";
import { CastOverlay } from "../components/player/CastOverlay";
import { CastPanel } from "../components/player/CastPanel";
import { castControl } from "../components/player/cast-control";
import { applyMediaAction, type MediaTarget } from "../components/player/media-actions";
import { DownloadPanel } from "../components/player/DownloadPanel";
import { PlayerSettings } from "../components/player/PlayerSettings";
import { bindPlayerKeys } from "../components/player/player-keys";
import { describePlaybackError } from "../lib/playback-error";
import { darkWhile } from "../lib/theme";
import { nav } from "../nav";
import { castPause, castPlay, castSeek, castStatus, castVolume } from "../store/cast";
import { fetchDetail } from "../store/catalog";
import { downloadOf } from "../store/downloads";
import { imageReferer, pluginById } from "../store/plugins";
import { instanceById } from "../store/instances";
import { recordHistory } from "../store/history";
import { playbackRate, resizeMode, setPlaybackRate, setResizeMode, setSkip, skipOf } from "../store/player-prefs";
import type { MediaSnapshot } from "../store/snapshot";
import { Button, GUTTER, GUTTER_X, IconButton, Panel, Spinner, TABLET, wideLayout } from "../ui";

/** The delay (ms) before the controls hide by themselves. */
const CONTROLS_TIMEOUT = 3000;

/** The minimum interval (ms) between history records during playback. */
const SAVE_INTERVAL = 5000;

/** Once playing, the buffering has to last this long (ms) before the spinner shows, so the brief buffering a 10 second seek causes does not flash the play button into a spinner. */
const STALL_DELAY = 600;

/** A resume position under this many seconds starts from the beginning and one this close to the end is not seeked to. */
const RESUME_MARGIN = 5;

/** Not full screen on a phone locks portrait, since merely releasing a landscape lock would leave it sideways without a gravity sensor (or with auto-rotate turned off). A tablet is not locked. */
const WINDOWED_ORIENTATIONS: ("portrait" | "landscape")[] | undefined = TABLET ? undefined : ["portrait"];

/**
 * The video's size (points) on a sideways tablet not full screen: the width always fills between the page margins (lining up with the content, no gap at the right) and the height follows 16:9 without exceeding the first screen less the status bar,
 * With a window wider than 16:9 the height hits its limit first and the picture keeps letterbox bars in the block according to the scale mode.
 */
function windowedVideo(): { width: number; height: number } {
  const { width, height } = windowSize();
  const w = width - 2 * GUTTER;
  return { width: w, height: Math.min(Math.round((w * 9) / 16), height - 112) };
}

/** The speed of a long press speed up: 2x below 2x and 3x at 2x or above. */
const boostOf = (rate: number) => (rate < 2 ? 2 : 3);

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
}) {
  // The playback page is always dark (a light theme included), since the controls are drawn over the picture and the episode and settings panels stay dark like a cinema
  darkWhile();
  const lineIndex = signal(props.line);
  const episodeIndex = signal(props.episode);
  const paused = signal(false);
  const fullscreen = signal(false);
  /** A landscape window: a sideways tablet not full screen (the page scrolls and the video with it). */
  const landscape = () => !fullscreen() && wideLayout();
  const portrait = () => !fullscreen() && !wideLayout();
  /** Which side the panel comes from: the right in full screen and on a tablet (covering no video) and the bottom on an upright phone. */
  const panelSide = () => (fullscreen() || TABLET ? "right" : "bottom");
  const time = signal(0);
  const duration = signal(0);
  const buffering = signal(true);
  const error = signal<string | null>(null);
  const scrub = signal<number | null>(null);
  const controls = signal(true);
  const reloading = signal(false);
  const locked = signal(false);
  /** Speeding up on a long press. */
  const boosting = signal(false);
  const panel = signal<"settings" | "episodes" | "download" | "cast" | null>(null);
  const tracks = signal<{ audio: Track[]; text: Track[]; textOff: boolean }>({ audio: [], text: [], textOff: true });
  const cue = signal("");
  const levels = signal({ brightness: 0.5, volume: 0.5 });
  let player: NativeComponentRef | undefined;
  let scroll: ScrollRef | undefined;
  // Entering full screen puts the page back at the top (the video being its first block filling the screen, with no scrolling)
  effect(() => {
    if (fullscreen()) untracked(() => scroll?.scrollTo({ y: 0, animated: false }));
  });

  /** The media detail (from the media library plugin) for the facts line, the synopsis and the credits below the video, none of which show when the plugin is gone or loading failed. */
  const catalog = pluginById(props.media.catalog);
  const catalogReferer = catalog ? imageReferer(catalog) : null;
  const detailRes = resource(
    () => (catalog ? props.media.id : null),
    (id, { signal }) => fetchDetail(catalog!, id, signal),
  );
  const detail = () => (detailRes.error() ? null : (detailRes() ?? null));
  const people = () => {
    const d = detail();
    if (!d) return [];
    return [...d.directors.map((p) => ({ ...p, role: p.role ?? "导演" })), ...d.cast];
  };

  const line = () => props.lines[lineIndex()];
  const episode = () => line()?.episodes[episodeIndex()];
  const playUrl = resource(
    () => (reloading() ? null : (episode() ?? null)),
    (e, { signal }) => playUrlOf(e, signal),
  );
  const src = () => (reloading() ? "" : (playUrl()?.url ?? ""));
  const headers = () => playUrl()?.headers ?? {};
  const hasNext = () => episodeIndex() + 1 < (line()?.episodes.length ?? 0);
  const rate = () => (boosting() ? boostOf(playbackRate()) : playbackRate());
  const skip = () => skipOf(props.media);

  /** The position to seek to: seeked once after this episode loads (resuming, retrying, skipping the intro). */
  let pendingSeek = props.start;
  /** Whether this episode has loaded: time is still 0 before that, so recording would overwrite the resume position with 0. */
  let loaded = false;
  /** Whether this episode has already moved on by the end credits setting (once only). */
  let outroDone = false;
  let lastSave = 0;

  /** Records the playback history. */
  const save = () => {
    const l = line();
    const e = episode();
    if (!loaded || !l || !e) return;
    lastSave = Date.now();
    recordHistory({
      media: props.media,
      instance: props.instance,
      itemId: props.itemId,
      lineName: l.name,
      episodeIndex: episodeIndex(),
      episodeName: e.name,
      position: time(),
      duration: duration(),
    });
  };

  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;

  const seekTo = (seconds: number) => {
    player?.command("seek", seconds);
    batch(() => {
      time.set(seconds);
      scrub.set(null);
    });
    save();
    poke();
  };

  const gestures = gestureState({
    time: () => untracked(time),
    duration: () => untracked(duration),
    levels: () => untracked(levels),
    preview: (seconds) => scrub.set(seconds),
    commitSeek: seekTo,
    setLevel: (kind, value) => player?.command(kind, value),
  });

  cleanup(() => {
    save();
    clearTimeout(hideTimer);
    clearTimeout(reloadTimer);
    clearTimeout(stallTimer);
    gestures.dispose();
  });

  effect(() => {
    const failure = playUrl.error();
    if (!failure) return;
    untracked(() =>
      batch(() => {
        error.set(`无法解析播放地址：${errorMessage(failure)}`);
        buffering.set(false);
        controls.set(true);
      }),
    );
  });

  /** Whether the spinner shows: at once while this episode loads, after STALL_DELAY of buffering once playing and hidden at once when it ends. */
  const stalled = signal(true);
  effect(() => {
    const isBuffering = buffering();
    const started = duration() > 0;
    clearTimeout(stallTimer);
    if (!isBuffering) stalled.set(false);
    else if (!started) stalled.set(true);
    else stallTimer = setTimeout(() => stalled.set(true), STALL_DELAY);
  });

  const poke = () => {
    controls.set(true);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if ((!paused() || locked()) && !error() && scrub() === null && panel() === null) controls.set(false);
    }, CONTROLS_TIMEOUT);
  };
  poke();

  const playEpisode = (l: number, e: number) => {
    save();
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
      buffering.set(true);
      cue.set("");
    });
    poke();
  };

  /** Changing the line tries to stay on the same episode. */
  const switchLine = (index: number) => {
    const target = Math.min(episodeIndex(), (props.lines[index]?.episodes.length ?? 1) - 1);
    playEpisode(index, Math.max(target, 0));
  };

  /** Moves to the next episode, marking this one watched first (so resuming starts at the next one). */
  const advance = () => {
    time.set(duration());
    playEpisode(lineIndex(), episodeIndex() + 1);
  };

  const retry = () => {
    pendingSeek = time();
    loaded = false;
    batch(() => {
      error.set(null);
      buffering.set(true);
      reloading.set(true);
    });
    reloadTimer = setTimeout(() => reloading.set(false), 50);
  };

  const togglePaused = () => {
    paused.update((p) => !p);
    save();
    poke();
  };

  const setPaused = (value: boolean) => {
    paused.set(value);
    save();
    poke();
  };

  const skipBy = (delta: number) => {
    const d = duration();
    if (d <= 0) return;
    seekTo(Math.min(Math.max(time() + delta, 0), d));
  };

  const back = () => {
    if (fullscreen()) fullscreen.set(false);
    else nav.pop();
  };

  const openPanel = (which: "settings" | "episodes" | "download" | "cast") => {
    panel.set(which);
    controls.set(true);
    clearTimeout(hideTimer);
  };

  const closePanel = () => {
    panel.set(null);
    poke();
  };

  const casting = castControl({
    current: () => {
      const url = playUrl();
      const l = line();
      const e = episode();
      if (!url || !l || !e) return null;
      const local = downloadOf(props.media, l.name, episodeIndex())?.state === "done";
      return { url: url.url, headers: url.headers, title: `${props.media.title} ${e.name}`, local };
    },
    time: () => time(),
    onProgress: (position, d) => {
      loaded = true;
      batch(() => {
        time.set(position);
        duration.set(d);
      });
      if (Date.now() - lastSave > SAVE_INTERVAL) save();
    },
    onEnded: () => {
      if (untracked(hasNext)) advance();
    },
    onEnd: (position) => {
      time.set(position);
      player?.command("seek", position);
      paused.set(false);
      poke();
    },
  });

  /**
   * The "source · episode name" under the title: the source is the name the user gave (such as "量子资源") and a resource site's line names are mostly codes (lzm3u8),
   * so a line name is only written with several playable lines to tell apart.
   */
  const subtitle = () => {
    const multiLine = props.lines.filter(lineCanPlay).length > 1;
    return [instanceById(props.instance)?.name, multiLine ? line()?.name : null, episode()?.name].filter(Boolean).join(" · ");
  };

  /** The casting TV's state (handed to the player's media session); null for local playback. */
  const castInfo = () => {
    if (!casting.castingTo()) return null;
    const s = castStatus();
    return { state: s.state, position: s.position, duration: s.duration, deviceName: s.deviceName };
  };

  /** What the notification and lock screen actions apply to: the TV while casting and the local player otherwise. */
  const mediaTarget = (): MediaTarget =>
    untracked(casting.castingTo)
      ? {
          play: castPlay,
          pause: castPause,
          seek: castSeek,
          position: () => untracked(castStatus).position,
          duration: () => untracked(castStatus).duration,
          hasNext: () => untracked(hasNext),
          next: advance,
        }
      : {
          play: () => setPaused(false),
          pause: () => setPaused(true),
          seek: seekTo,
          position: () => untracked(time),
          duration: () => untracked(duration),
          hasNext: () => untracked(hasNext),
          next: advance,
        };

  // The hardware keyboard does nothing with a panel open, while casting or on an error (the panel keeps its own keys)
  bindPlayerKeys({
    enabled: () => panel() === null && casting.castingTo() === null && !error(),
    togglePaused,
    skip: skipBy,
    volume: (delta) => gestures.nudge("volume", delta),
    toggleFullscreen: () => {
      fullscreen.update((f) => !f);
      poke();
    },
  });

  /** The video's size: filling the screen in full screen, fixed in a landscape window and full width at 16:9 in portrait. */
  const videoStyle = () => {
    if (fullscreen()) return undefined;
    if (!landscape()) return { aspectRatio: 16 / 9 };
    const { width, height } = windowedVideo();
    return { width, height };
  };
  const videoBlockStyle = () => {
    if (fullscreen()) return { height: windowSize().height };
    if (portrait()) return { position: "sticky" as const, top: 0, zIndex: 1 };
    return undefined;
  };

  /** The lines and episodes in the "选集" panel on the right in full screen. */
  const episodes = () => (
    <EpisodePanel
      variant="panel"
      lines={props.lines}
      line={lineIndex()}
      episode={episodeIndex()}
      onLine={switchLine}
      onEpisode={(index) => playEpisode(lineIndex(), index)}
    />
  );

  return (
    <NavPage
      title={props.media.title}
      headerVisible={false}
      popOnBack={!fullscreen()}
      onBackPress={() => {
        if (fullscreen()) fullscreen.set(false);
      }}
      statusBar={{ hidden: fullscreen(), foreground: "light" }}
      android={{ supportedOrientations: fullscreen() ? ["landscape"] : WINDOWED_ORIENTATIONS }}
    >
      <View class="flex-1" classList={{ "bg-background": !fullscreen(), "bg-player": fullscreen() }}>
        {/* 非全屏时氛围背景铺满整页 */}
        <If when={!fullscreen()}>
          <AmbientBackdrop media={props.media} />
        </If>
        <Scroll ref={(node) => (scroll = node)} class="flex-1" scrollable={!fullscreen()} scrollbar={false}>
          {/* 视频：全屏时铺满整屏；竖排时贴顶、整宽，钉在顶上不随页面滚走；平板横放时是页边距内的大圆角块，随页面滚动 */}
          <View
            classList={{ "pt-[env(safe-area-inset-top)]": !fullscreen(), "bg-player": portrait(), [GUTTER_X]: landscape() }}
            style={videoBlockStyle()}
          >
            {/* 平板横放：给钉在页面左上角的返回钮让出一行 */}
            <If when={landscape()}>
              <View class="h-16" />
            </If>
            <View
              class="relative overflow-hidden bg-player"
              classList={{ "flex-1": fullscreen(), "rounded-(--radius)": landscape() }}
              style={videoStyle()}
            >
              <VideoPlayer
                ref={player}
                src={src()}
                headers={headers()}
                paused={paused() || casting.castingTo() !== null}
                rate={rate()}
                resizeMode={resizeMode()}
                session={{ title: props.media.title, subtitle: subtitle(), hasNext: hasNext() }}
                cast={castInfo()}
                style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                onLoad={(e) => {
                  loaded = true;
                  outroDone = false;
                  batch(() => {
                    duration.set(e.duration);
                    buffering.set(false);
                  });
                  // An intro is set and playback starts from the beginning: it starts after the intro
                  const intro = untracked(skip).intro;
                  if (intro > 0 && pendingSeek < intro && (e.duration <= 0 || intro < e.duration - RESUME_MARGIN)) pendingSeek = intro;
                  if (pendingSeek > RESUME_MARGIN && (e.duration <= 0 || pendingSeek < e.duration - RESUME_MARGIN)) {
                    player?.command("seek", pendingSeek);
                    time.set(pendingSeek);
                  }
                  pendingSeek = 0;
                  save();
                }}
                onProgress={(e) => {
                  batch(() => {
                    if (scrub() === null) time.set(e.currentTime);
                    if (e.duration > 0) duration.set(e.duration);
                  });
                  // The set end credits are reached: straight to the next episode
                  const outro = untracked(skip).outro;
                  if (!outroDone && outro > 0 && e.duration > 0 && e.duration - e.currentTime <= outro && untracked(hasNext)) {
                    outroDone = true;
                    advance();
                    return;
                  }
                  if (Date.now() - lastSave > SAVE_INTERVAL) save();
                }}
                onBuffer={(e) => buffering.set(e.isBuffering)}
                onError={(e) => {
                  // The raw error code and message only go to the log while the UI shows a Chinese explanation
                  console.warn(`ntv.player 播放错误 code=${e.code ?? ""} status=${e.status ?? ""} message=${e.message}`);
                  batch(() => {
                    error.set(describePlaybackError(e));
                    buffering.set(false);
                    controls.set(true);
                  });
                }}
                onEnd={() => {
                  if (hasNext()) advance();
                  else {
                    time.set(duration());
                    save();
                    paused.set(true);
                    controls.set(true);
                  }
                }}
                onTracks={(e) => tracks.set(e)}
                onCues={(e) => cue.set(e.text)}
                onLevels={(e) => levels.set(e)}
                onMedia={(e) => applyMediaAction(e, mediaTarget())}
              />
              <PlayerGestures
                locked={locked()}
                duration={error() ? 0 : duration()}
                onTap={() => {
                  if (controls()) controls.set(false);
                  else poke();
                }}
                onDoubleTap={togglePaused}
                onBoost={(on) => {
                  boosting.set(on);
                  if (on) controls.set(false);
                  gestures.boost(on ? boostOf(playbackRate()) : null);
                }}
                onSeek={(delta, done) => {
                  // During a gesture only the hint stays (the target time and the duration) and the controls fold away rather than overlapping it
                  controls.set(false);
                  gestures.seek(delta, done);
                }}
                onLevel={(kind, delta, done) => {
                  controls.set(false);
                  gestures.level(kind, delta, done);
                }}
              />
              {/* 字幕：控制层显示时抬高，不压在进度条上 */}
              <If when={cue()}>
                {(text) => (
                  <View
                    class="absolute inset-x-6 items-center"
                    classList={{ "bottom-14": controls(), "bottom-4": !controls() }}
                    style={{ pointerEvents: "none" }}
                  >
                    <Text class="rounded-[6px] bg-scrim/70 px-2 py-0.5 text-center text-[17px] leading-6 text-scrim-foreground">{text()}</Text>
                  </View>
                )}
              </If>
              {/* 控制层隐藏时仍显示缓冲圈 */}
              <If when={stalled() && !error() && !controls()}>
                <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
                  <Spinner size="lg" />
                </View>
              </If>
              <If when={error()}>
                {(message) => (
                  <View class="absolute inset-0 items-center justify-center gap-3 bg-scrim p-6">
                    <Text class="text-sm text-scrim-foreground text-center line-clamp-3">{`播放失败：${message()}`}</Text>
                    <Button label="重试" icon="refresh" size="sm" onPress={retry} />
                  </View>
                )}
              </If>
              <If when={gestures.hud()}>{(hud) => <GestureHud hud={hud()} />}</If>
              <If when={controls()}>
                <PlayerControls
                  title={props.media.title}
                  subtitle={subtitle()}
                  paused={paused()}
                  buffering={stalled()}
                  error={!!error()}
                  time={scrub() ?? time()}
                  duration={duration()}
                  hasNext={hasNext()}
                  fullscreen={fullscreen()}
                  locked={locked()}
                  onToggleLock={() => {
                    locked.update((l) => !l);
                    poke();
                  }}
                  onSettings={() => openPanel("settings")}
                  onEpisodes={fullscreen() ? () => openPanel("episodes") : undefined}
                  actions={
                    <>
                      <IconButton icon="cast" label="投屏" variant="glass" size="sm" onPress={() => openPanel("cast")} />
                      <IconButton icon="download" label="下载" variant="glass" size="sm" onPress={() => openPanel("download")} />
                    </>
                  }
                  onBack={back}
                  back={fullscreen() ? "button" : portrait() ? "slot" : "none"}
                  onTogglePaused={togglePaused}
                  onSkip={skipBy}
                  onNext={advance}
                  onToggleFullscreen={() => {
                    fullscreen.update((f) => !f);
                    poke();
                  }}
                  onSeeking={(seconds) => {
                    scrub.set(seconds);
                    controls.set(true);
                    clearTimeout(hideTimer);
                  }}
                  onSeek={seekTo}
                />
              </If>
              <If when={casting.castingTo()}>
                <CastOverlay
                  status={castStatus()}
                  title={props.media.title}
                  onBack={back}
                  onPlay={castPlay}
                  onPause={castPause}
                  onSeek={castSeek}
                  onVolume={castVolume}
                  onStop={casting.end}
                />
              </If>
              {/* 竖排：一直显示的返回钮，钉在视频左上角（控制层在这里留了空位） */}
              <If when={portrait()}>
                <View class="absolute left-3 top-2">
                  <IconButton icon="back" label="返回" variant="glass" size="sm" onPress={back} />
                </View>
              </If>
            </View>
          </View>

          {/* 视频下方：封面与片名、简介、线路与选集、演职员，占满整宽 */}
          <If when={!fullscreen()}>
            <View class="gap-7 pt-6 pb-[env(safe-area-inset-bottom)]">
              <NowPlaying media={props.media} subtitle={subtitle()} detail={detail()} />
              <If when={detail()?.media.overview}>{(text) => <TextBlock text={text()} lines={3} />}</If>
              <EpisodePanel
                variant="page"
                lines={props.lines}
                line={lineIndex()}
                episode={episodeIndex()}
                onLine={switchLine}
                onEpisode={(index) => playEpisode(lineIndex(), index)}
              />
              <If when={people().length > 0}>
                <PeopleRow title="演职员" people={people()} referer={catalogReferer} />
              </If>
              <View class="h-4" />
            </View>
          </If>
        </Scroll>

        {/* 平板横放：一直显示的返回钮，钉在页面左上角；内容从它下面滚过时垫一道渐变 */}
        <If when={landscape()}>
          <View class="absolute inset-x-0 top-0 pt-[env(safe-area-inset-top)]" style={{ pointerEvents: "box-none" }}>
            <View
              class="absolute inset-0 bg-linear-to-b from-background/90 via-background/70 to-transparent"
              style={{ pointerEvents: "none" }}
            />
            <View class={`h-16 flex-row items-center ${GUTTER_X}`} style={{ pointerEvents: "box-none" }}>
              <IconButton icon="back" label="返回" variant="glass" onPress={back} />
            </View>
          </View>
        </If>
      </View>

      <Panel open={panel() === "settings"} side={panelSide()} title="播放设置" onClose={closePanel}>
        <PlayerSettings
          rate={playbackRate()}
          onRate={setPlaybackRate}
          resizeMode={resizeMode()}
          onResizeMode={setResizeMode}
          skip={skip()}
          time={time()}
          duration={duration()}
          onSkip={(next) => setSkip(props.media, next)}
          audio={tracks().audio}
          text={tracks().text}
          textOff={tracks().textOff}
          onTrack={(type, id) => player?.command("selectTrack", { type, id })}
        />
      </Panel>
      <Panel open={panel() === "episodes"} side="right" title="选集" onClose={closePanel}>
        {episodes()}
      </Panel>
      <Panel open={panel() === "cast"} side={panelSide()} title="投屏" onClose={closePanel}>
        <CastPanel
          onPick={(device) => {
            closePanel();
            casting.begin(device.id);
          }}
        />
      </Panel>
      <Panel open={panel() === "download"} side={panelSide()} title="下载" onClose={closePanel}>
        <If when={line()}>
          {(l) => <DownloadPanel media={props.media} instance={props.instance} itemId={props.itemId} line={l()} />}
        </If>
      </Panel>
    </NavPage>
  );
}
