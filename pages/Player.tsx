// The playback page: the video area (the gesture layer and the controls of components/player, hidden after 3 seconds without input) and below it "now playing" (the cover, the title, the source and the episode name,
// the year, region, genres and rating from components/player/NowPlaying), the synopsis, the lines and episodes and the credits (the synopsis and credits coming from the media library plugin's detail);
// when not full screen a blurred, darkened still fills the page behind (AmbientBackdrop). Everything is stacked vertically without columns, the whole page being one scroll view with the video as its first block:
// - portrait (a phone or an upright tablet): the video is at the top and full width with the page not scrolling, and the content below sits in its own scroll view filling the space under the video.
//   The video is not pinned with sticky, since nsh's content clipping (a scroll view only building native views for what is near the viewport) judges the views inside a sticky element by where they would be unpinned,
//   so controls and spinners appearing after the page scrolls far would never be built (taps on the video doing nothing) and, with the video overlapping the content, the gesture layer would take no native presses and a tap on the video would hit the episodes underneath.
// - a sideways tablet, not full screen: the video is a large rounded block between the page margins taking most of the first screen and scrolling with the page, where a vertical swipe over it scrolls too (changing no brightness or volume).
// - the back button: on a phone it sits in the controls (appearing when a tap shows them, covering no picture) and on a tablet not full screen it is always at the video's top left (upright or sideways).
// - full screen: the video block fills the screen with the page back at the top and not scrolling, and the back button sits in the controls.
// The layouts only change sizes, class names and styles while the video stays the same node, so rotating and entering or leaving full screen never reloads it.
// The state and rules of "now playing" (the episodes, resolving URLs, resuming, skipping the intro and end credits, recording the history, moving on when an episode ends, retrying after an error) are in components/player/session
// while this only handles the layouts, the showing of the controls and the wiring of the parts.
// Full screen locks landscape, hides the status bar and makes the back key leave it first; the episodes and the playback settings are a right side panel in full screen and on a tablet, while on an upright phone the settings are a bottom panel.
// Casting (DLNA): the local player pauses and the picture becomes the casting controls (CastOverlay), a new episode is cast when one is picked, the next is cast when the TV finishes an episode,
// the progress is recorded as usual, ending the cast carries on from the TV's position on the phone and leaving the page ends the cast.
// In the background the player hooks up the system media session (controllable from the notification bar and the lock screen), local playback and casting both continue in the background and with the screen off, an episode ending moves on as usual
// and the actions on the notification (media events) land on the local or the casting side as it stands (components/player/media-actions).
// The hardware keyboard: space / K play and pause, ← / → back and forward 10 seconds, ↑ / ↓ the volume and F full screen (components/player/player-keys).
import { cleanup, computed, effect, type NativeComponentRef, resource, Scroll, type ScrollRef, signal, Text, untracked, View, windowSize } from "nsh";
import { NavPage } from "nsh/base";
import type { PlayLine } from "ntv-native";
import { lineCanPlay } from "../lib/playability";
import { type StreamInfo, VideoPlayer } from "../components/VideoPlayer";
import { EpisodePanel } from "../components/player/EpisodePanel";
import { AmbientBackdrop, NowPlaying } from "../components/player/NowPlaying";
import { creditsOf, PeopleRow } from "../components/sections/rows";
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
import { boostOf, playerSession } from "../components/player/session";
import { darkWhile } from "../lib/theme";
import { nav } from "../nav";
import { castPause, castPlay, castSeek, castStatus, castVolume } from "../store/cast";
import { fetchDetail } from "../store/catalog";
import { downloadedSourceName, downloadOf } from "../store/downloads";
import { imageReferer, pluginById } from "../store/plugins";
import { instanceById } from "../store/instances";
import {
  playbackRate,
  quality,
  resizeMode,
  setPlaybackRate,
  setQuality,
  setResizeMode,
  setSkip,
  setSubtitleBox,
  setSubtitleSize,
  subtitleBox,
  subtitleSize,
  subtitleStyle,
} from "../store/player-prefs";
import type { MediaSnapshot } from "../store/snapshot";
import { Button, GUTTER, GUTTER_X, IconButton, PAGE_END, Panel, Spinner, TABLET, wideLayout } from "../ui";
import { t } from "../lib/i18n";

/** The delay (ms) before the controls hide by themselves. */
const CONTROLS_TIMEOUT = 3000;

/** The height (points) the subtitles keep clear of while the controls show, for the progress bar and times along the bottom. */
const SUBTITLE_INSET_CONTROLS = 56;

/** Not full screen on a phone locks portrait, since merely releasing a landscape lock would leave it sideways without a gravity sensor (or with auto-rotate turned off). A tablet is not locked. */
const WINDOWED_ORIENTATIONS: ("portrait" | "landscape")[] | undefined = TABLET ? undefined : ["portrait"];
const LANDSCAPE_ORIENTATIONS: ("portrait" | "landscape")[] = ["landscape"];
const ASPECT_VIDEO = { aspectRatio: 16 / 9 } as const;
const FILL_ABSOLUTE = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;
const BOX_NONE = { pointerEvents: "box-none" } as const;

/**
 * The video's size (points) on a sideways tablet not full screen: the width always fills between the page margins (lining up with the content, no gap at the right) and the height follows 16:9 without exceeding the first screen less the status bar,
 * the top spacing and the part showing below (about 24 + 16 + 24 points), so the first screen is almost all video and scrolling down reveals the cover, the synopsis, the episodes and the credits.
 * With a window wider than 16:9 the height hits its limit first and the picture keeps letterbox bars in the block according to the scale mode.
 */
function windowedVideo(): { width: number; height: number } {
  const { width, height } = windowSize();
  const w = width - 2 * GUTTER;
  return { width: w, height: Math.min(Math.round((w * 9) / 16), height - 64) };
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
}) {
  // The playback page is always dark (a light theme included), since the controls are drawn over the picture and the episode and settings panels stay dark like a cinema
  darkWhile();
  let player: NativeComponentRef | undefined;
  let scroll: ScrollRef | undefined;
  const session = playerSession({
    media: props.media,
    instance: props.instance,
    itemId: props.itemId,
    lines: props.lines,
    line: props.line,
    episode: props.episode,
    start: props.start,
    player: () => player,
    onActivity: () => poke(),
  });
  const fullscreen = signal(false);
  /** A landscape window: a sideways tablet not full screen (the page scrolls and the video with it). */
  const landscape = computed(() => !fullscreen() && wideLayout());
  /** A portrait window: a phone or an upright tablet not full screen (the video stays at the top while the content below scrolls). */
  const portrait = computed(() => !fullscreen() && !wideLayout());
  /** Which side the panel comes from: the right in full screen and on a tablet (covering no video) and the bottom on an upright phone. */
  const panelSide = computed<"right" | "bottom">(() => (fullscreen() || TABLET ? "right" : "bottom"));
  const controls = signal(true);
  const locked = signal(false);
  const panel = signal<"settings" | "episodes" | "download" | "cast" | null>(null);
  const levels = signal({ brightness: 0.5, volume: 0.5 });
  /** The video information (the "info" in the playback settings), reported empty first on an episode change and updated once the formats and decoders come in. */
  const streamInfo = signal<StreamInfo | null>(null);
  /** The subtitle and audio delay (seconds), kept only within this playback page (components/player/delay.ts). */
  const subtitleDelay = signal(0);
  const audioDelay = signal(0);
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
  const detail = computed(() => (detailRes.error() ? null : (detailRes() ?? null)));
  const people = computed(() => {
    const d = detail();
    return d ? creditsOf(d) : [];
  });

  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  const gestures = gestureState({
    time: () => untracked(session.time),
    duration: () => untracked(session.duration),
    levels: () => untracked(levels),
    preview: session.preview,
    commitSeek: session.seekTo,
    setLevel: (kind, value) => player?.command(kind, value),
  });

  cleanup(() => {
    clearTimeout(hideTimer);
    gestures.dispose();
  });

  /** Shows the controls and times their hiding while playing (they stay up while paused, on an error, during a drag and with a panel open, while a pause after locking still hides them). */
  const poke = () => {
    controls.set(true);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if ((!session.paused() || locked()) && !session.error() && !session.scrubbing() && panel() === null) controls.set(false);
    }, CONTROLS_TIMEOUT);
  };
  poke();

  const back = () => {
    if (fullscreen()) fullscreen.set(false);
    else nav.pop();
  };

  const toggleFullscreen = () => {
    fullscreen.update((f) => !f);
    poke();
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
      const url = session.playUrl();
      const l = session.line();
      const e = session.episode();
      if (!url || !l || !e) return null;
      const local = downloadOf(props.media, l.name, session.episodeIndex())?.state === "done";
      return { media: url, title: `${props.media.title} ${e.name}`, local };
    },
    time: () => session.time(),
    onProgress: session.castProgress,
    onEnded: () => {
      if (untracked(session.hasNext)) session.advance();
    },
    onEnd: session.resumeAt,
  });

  /**
   * The "source · episode name" under the title: the source is the name the user gave (such as "我的资源站") and a resource site's line names are mostly codes (lzm3u8),
   * so a line name is only written with several playable lines to tell apart.
   */
  const multiLine = computed(() => props.lines.filter(lineCanPlay).length > 1);
  const subtitle = computed(() => {
    // The source is deleted (playing a downloaded episode offline): the name recorded at download time is used
    return [instanceById(props.instance)?.name ?? downloadedSourceName(props.media, props.instance), multiLine() ? session.line()?.name : null, session.episode()?.name]
      .filter(Boolean)
      .join(" · ");
  });

  /** The casting TV's state (handed to the player's media session); null for local playback. */
  const castInfo = computed(() => {
    if (!casting.castingTo()) return null;
    const s = castStatus();
    return { state: s.state, position: s.position, duration: s.duration, deviceName: s.deviceName };
  });

  const mediaSession = computed(() => ({
    title: props.media.title,
    subtitle: subtitle(),
    hasNext: session.hasNext(),
  }));

  /** What the notification and lock screen actions apply to: the TV while casting and the local player otherwise. */
  const mediaTarget = (): MediaTarget =>
    untracked(casting.castingTo)
      ? {
          play: castPlay,
          pause: castPause,
          seek: castSeek,
          position: () => untracked(castStatus).position,
          duration: () => untracked(castStatus).duration,
          hasNext: () => untracked(session.hasNext),
          next: session.advance,
        }
      : {
          play: () => session.setPaused(false),
          pause: () => session.setPaused(true),
          seek: session.seekTo,
          position: () => untracked(session.time),
          duration: () => untracked(session.duration),
          hasNext: () => untracked(session.hasNext),
          next: session.advance,
        };

  // The hardware keyboard does nothing with a panel open, while casting or on an error (the panel keeps its own keys)
  bindPlayerKeys({
    enabled: () => panel() === null && casting.castingTo() === null && !session.error(),
    togglePaused: session.togglePaused,
    skip: session.skipBy,
    volume: (delta) => gestures.nudge("volume", delta),
    toggleFullscreen,
  });

  /** The video's size: filling the screen in full screen, fixed in a landscape window and full width at 16:9 in portrait. */
  const videoStyle = computed(() => {
    if (fullscreen()) return undefined;
    if (!landscape()) return ASPECT_VIDEO;
    return windowedVideo();
  });
  const fullscreenBoxStyle = computed(() => (fullscreen() ? { height: windowSize().height } : undefined));

  /** The content below the video (in its own scroll view in portrait and right after the video in landscape; the two never appear together). */
  const below = () => (
    <View class={`gap-7 pt-6 ${PAGE_END}`}>
      <NowPlaying media={props.media} subtitle={subtitle()} detail={detail()} />
      <If when={detail()?.media.overview}>{(text) => <TextBlock text={text()} lines={3} />}</If>
      <EpisodePanel
        variant="page"
        lines={props.lines}
        line={session.lineIndex()}
        episode={session.episodeIndex()}
        onLine={session.switchLine}
        onEpisode={(index) => session.playEpisode(session.lineIndex(), index)}
      />
      <If when={people().length > 0}>
        <PeopleRow title={t("sections.cast")} people={people()} referer={catalogReferer} />
      </If>
      <View class="h-4" />
    </View>
  );

  /** The lines and episodes in the "选集" panel on the right in full screen. */
  const episodes = () => (
    <EpisodePanel
      variant="panel"
      lines={props.lines}
      line={session.lineIndex()}
      episode={session.episodeIndex()}
      onLine={session.switchLine}
      onEpisode={(index) => session.playEpisode(session.lineIndex(), index)}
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
      android={{ supportedOrientations: fullscreen() ? LANDSCAPE_ORIENTATIONS : WINDOWED_ORIENTATIONS }}
    >
      <View class="flex-1" classList={{ "bg-background": !fullscreen(), "bg-player": fullscreen() }}>
        {/* Outside full screen the ambient backdrop fills the page */}
        <If when={!fullscreen()}>
          <AmbientBackdrop media={props.media} />
        </If>
        {/* Only a sideways tablet scrolls the whole page; grow: the content is at least as tall as the viewport, so upright the scroll view below the video fills the rest */}
        <Scroll ref={(node) => (scroll = node)} class="flex-1" contentClass="grow" scrollable={landscape()} scrollbar={false}>
          {/* The video: the whole screen in full screen; at the top and full width upright; on a sideways tablet a large rounded block inside the page margins, scrolling with the page */}
          <View
            classList={{ "pt-[env(safe-area-inset-top)]": !fullscreen(), "bg-player": portrait(), [GUTTER_X]: landscape() }}
            style={fullscreenBoxStyle()}
          >
            {/* Sideways tablet: a little space between the rounded block and the status bar */}
            <If when={landscape()}>
              <View class="h-4" />
            </If>
            <View
              class="relative overflow-hidden bg-player"
              classList={{ "flex-1": fullscreen(), "rounded-(--radius)": landscape() }}
              style={videoStyle()}
            >
              <VideoPlayer
                ref={player}
                media={session.media()}
                paused={session.paused() || casting.castingTo() !== null}
                rate={session.rate()}
                resizeMode={resizeMode()}
                subtitleInset={controls() ? SUBTITLE_INSET_CONTROLS : 0}
                quality={quality()}
                subtitleStyle={subtitleStyle()}
                subtitleDelay={subtitleDelay()}
                audioDelay={audioDelay()}
                session={mediaSession()}
                cast={castInfo()}
                style={FILL_ABSOLUTE}
                onLoad={session.onLoad}
                onProgress={session.onProgress}
                onBuffer={session.onBuffer}
                onError={session.onError}
                onEnd={session.onEnd}
                onTracks={session.onTracks}
                onInfo={(e) => streamInfo.set(e)}
                onExpired={session.onExpired}
                onLevels={(e) => levels.set(e)}
                onMedia={(e) => applyMediaAction(e, mediaTarget())}
              />
              <PlayerGestures
                locked={locked()}
                duration={session.error() ? 0 : session.duration()}
                pageScroll={landscape()}
                onTap={() => {
                  if (untracked(controls)) controls.set(false);
                  else poke();
                }}
                onDoubleTap={session.togglePaused}
                onBoost={(on) => {
                  session.boost(on);
                  if (on && untracked(controls)) controls.set(false);
                  gestures.boost(on ? boostOf(playbackRate()) : null);
                }}
                onSeek={(delta, done) => {
                  // During a gesture only the hint stays (the target time and the duration) and the controls fold away rather than overlapping it
                  if (untracked(controls)) controls.set(false);
                  gestures.seek(delta, done);
                }}
                onLevel={(kind, delta, done) => {
                  if (untracked(controls)) controls.set(false);
                  gestures.level(kind, delta, done);
                }}
              />
              {/* The buffering spinner shows while the controls are hidden too */}
              <If when={session.stalled() && !session.error() && !controls()}>
                <View class="absolute inset-0 items-center justify-center" style={POINTER_NONE}>
                  <Spinner size="lg" />
                </View>
              </If>
              <If when={session.error()}>
                {(message) => (
                  <View class="absolute inset-0 items-center justify-center gap-3 bg-scrim p-6">
                    <Text class="text-sm text-scrim-foreground text-center line-clamp-3">{t("player.failed", { reason: message() })}</Text>
                    <Button label={t("common.retry")} icon="refresh" size="sm" onPress={session.retry} />
                  </View>
                )}
              </If>
              <If when={gestures.hud()}>{(hud) => <GestureHud hud={hud()} />}</If>
              {/* Keep PlayerControls mounted to avoid native view teardown/recreation on toggles, while gating time/buffering so hidden controls cost zero ticks. */}
              <View
                class="absolute inset-0"
                classList={{ hidden: !controls() }}
                style={controls() ? BOX_NONE : POINTER_NONE}
                accessibilityElementsHidden={!controls()}
              >
                <PlayerControls
                  title={props.media.title}
                  subtitle={subtitle()}
                  paused={session.paused()}
                  buffering={controls() ? session.stalled() : false}
                  error={!!session.error()}
                  time={controls() ? session.position() : 0}
                  duration={session.duration()}
                  hasNext={session.hasNext()}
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
                      <IconButton icon="cast" label={t("player.cast")} variant="video" size="sm" onPress={() => openPanel("cast")} />
                      <IconButton icon="download" label={t("playback.download")} variant="video" size="sm" onPress={() => openPanel("download")} />
                    </>
                  }
                  onBack={back}
                  back={fullscreen() || !TABLET ? "button" : "slot"}
                  onTogglePaused={session.togglePaused}
                  onSkip={session.skipBy}
                  onNext={session.advance}
                  onToggleFullscreen={toggleFullscreen}
                  onSeeking={(seconds) => {
                    session.preview(seconds);
                    if (!untracked(controls)) controls.set(true);
                    clearTimeout(hideTimer);
                  }}
                  onSeek={session.seekTo}
                />
              </View>
              <If when={casting.castingTo()}>
                <CastOverlay
                  status={castStatus()}
                  title={props.media.title}
                  fullscreen={fullscreen()}
                  onBack={back}
                  onPlay={castPlay}
                  onPause={castPause}
                  onSeek={castSeek}
                  onVolume={castVolume}
                  onStop={casting.end}
                />
              </If>
              {/* A tablet outside full screen: a back button always shown, pinned to the video's top left (the controls leave room for it); on a phone it is only in the controls */}
              <If when={TABLET && !fullscreen()}>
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
          rate={playbackRate()}
          onRate={setPlaybackRate}
          resizeMode={resizeMode()}
          onResizeMode={setResizeMode}
          skip={session.skip()}
          time={session.time()}
          duration={session.duration()}
          onSkip={(next) => setSkip(props.media, next)}
          audio={session.tracks().audio}
          text={session.tracks().text}
          textOff={session.tracks().textOff}
          onTrack={(type, id) => player?.command("selectTrack", { type, id })}
          heights={session.tracks().video}
          quality={quality()}
          onQuality={setQuality}
          subtitleSize={subtitleSize()}
          onSubtitleSize={setSubtitleSize}
          subtitleBox={subtitleBox()}
          onSubtitleBox={setSubtitleBox}
          info={streamInfo()}
          subtitleDelay={subtitleDelay()}
          onSubtitleDelay={(s) => subtitleDelay.set(s)}
          audioDelay={audioDelay()}
          onAudioDelay={(s) => audioDelay.set(s)}
        />
      </Panel>
      <Panel open={panel() === "episodes"} side="right" title={t("player.episodes")} onClose={closePanel}>
        {episodes()}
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
    </NavPage>
  );
}
