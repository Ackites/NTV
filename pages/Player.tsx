import { batch, cleanup, effect, type NativeComponentRef, resource, Scroll, signal, Text, untracked, View } from "nsh";
import { NavPage } from "nsh/base";
import type { PlayLine } from "ntv-native";
import { errorMessage } from "../lib/error";
import { canPlay, lineCanPlay, playUrlOf } from "../lib/playability";
import { VideoPlayer } from "../components/VideoPlayer";
import { PlayerControls } from "../components/PlayerControls";
import { isTablet } from "../lib/device";
import { describePlaybackError } from "../lib/playback-error";
import { nav } from "../nav";
import { recordHistory } from "../store/history";
import type { MediaSnapshot } from "../store/snapshot";
import { Button, Chip, SectionHeader, Spinner } from "../ui";

/** The delay (ms) before the controls hide by themselves. */
const CONTROLS_TIMEOUT = 3000;

/** The minimum interval (ms) between history records during playback. */
const SAVE_INTERVAL = 5000;

/** Once playing, the buffering has to last this long (ms) before the spinner shows, so the brief buffering a 10 second seek causes does not flash the play button into a spinner. */
const STALL_DELAY = 600;

/** A resume position under this many seconds starts from the beginning and one this close to the end is not seeked to. */
const RESUME_MARGIN = 5;

/** Not full screen on a phone locks portrait, since merely releasing a landscape lock would leave it sideways without a gravity sensor (or with auto-rotate turned off). A tablet is not locked. */
const WINDOWED_ORIENTATIONS: ("portrait" | "landscape")[] | undefined = isTablet ? undefined : ["portrait"];

export function Player(props: {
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
  const lineIndex = signal(props.line);
  const episodeIndex = signal(props.episode);
  const paused = signal(false);
  const fullscreen = signal(false);
  const time = signal(0);
  const duration = signal(0);
  const buffering = signal(true);
  const error = signal<string | null>(null);
  /** The position while the progress bar is dragged; null when it is not. */
  const scrub = signal<number | null>(null);
  const controls = signal(true);
  const reloading = signal(false);
  let player: NativeComponentRef | undefined;

  const line = () => props.lines[lineIndex()];
  const episode = () => line()?.episodes[episodeIndex()];
  const playUrl = resource(
    () => (reloading() ? null : (episode() ?? null)),
    (e) => playUrlOf(e),
  );
  const src = () => (reloading() ? "" : (playUrl()?.url ?? ""));
  const headers = () => playUrl()?.headers ?? {};
  const hasNext = () => episodeIndex() + 1 < (line()?.episodes.length ?? 0);

  let pendingSeek = props.start;
  /** Whether this episode has loaded: time is still 0 before that, so recording would overwrite the resume position with 0. */
  let loaded = false;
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
  cleanup(() => {
    save();
    clearTimeout(hideTimer);
    clearTimeout(reloadTimer);
    clearTimeout(stallTimer);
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
      if (!paused() && !error() && scrub() === null) controls.set(false);
    }, CONTROLS_TIMEOUT);
  };
  poke();

  const playEpisode = (l: number, e: number) => {
    save();
    loaded = false;
    pendingSeek = 0;
    batch(() => {
      lineIndex.set(l);
      episodeIndex.set(e);
      time.set(0);
      duration.set(0);
      error.set(null);
      paused.set(false);
      buffering.set(true);
    });
    poke();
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

  const skip = (delta: number) => {
    const d = duration();
    if (d <= 0) return;
    const target = Math.min(Math.max(time() + delta, 0), d);
    player?.command("seek", target);
    time.set(target);
    save();
    poke();
  };

  const back = () => {
    if (fullscreen()) fullscreen.set(false);
    else nav.pop();
  };

  const subtitle = () => `${line()?.name ?? ""} · ${episode()?.name ?? ""}`;
  const playableLines = () => props.lines.filter(lineCanPlay).length;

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
      <View class="flex-1 bg-background" classList={{ "pt-[env(safe-area-inset-top)] bg-player": !fullscreen() }}>
        <View class="relative bg-player" classList={{ "flex-1": fullscreen() }} style={fullscreen() ? undefined : { aspectRatio: 16 / 9 }}>
          <VideoPlayer
            ref={player}
            src={src()}
            headers={headers()}
            paused={paused()}
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            onLoad={(e) => {
              loaded = true;
              batch(() => {
                duration.set(e.duration);
                buffering.set(false);
              });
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
              time.set(duration());
              if (hasNext()) playEpisode(lineIndex(), episodeIndex() + 1);
              else {
                save();
                paused.set(true);
                controls.set(true);
              }
            }}
          />
          <View
            class="absolute inset-0"
            onPress={() => {
              if (controls()) controls.set(false);
              else poke();
            }}
          >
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
                onBack={back}
                onTogglePaused={togglePaused}
                onSkip={skip}
                onNext={() => playEpisode(lineIndex(), episodeIndex() + 1)}
                onToggleFullscreen={() => {
                  fullscreen.update((f) => !f);
                  poke();
                }}
                onSeeking={(seconds) => {
                  scrub.set(seconds);
                  controls.set(true);
                  clearTimeout(hideTimer);
                }}
                onSeek={(seconds) => {
                  player?.command("seek", seconds);
                  batch(() => {
                    time.set(seconds);
                    scrub.set(null);
                  });
                  save();
                  poke();
                }}
              />
            </If>
          </View>
        </View>

        <If when={!fullscreen()}>
          <Scroll class="flex-1 bg-background" scrollbar={false}>
            <View class="gap-6 pt-4 pb-[env(safe-area-inset-bottom)]">
              <View class="gap-1 px-4">
                <Text role="header" class="text-[22px] leading-7 font-bold text-foreground line-clamp-2">{props.media.title}</Text>
                <Text class="text-[15px] text-muted-foreground line-clamp-1">{subtitle()}</Text>
              </View>
              <If when={playableLines() > 1}>
                <View class="gap-3">
                  <SectionHeader title="线路" />
                  <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 px-4">
                    <Each of={props.lines}>
                      {(l, index) => (
                        <If when={lineCanPlay(l())}>
                          <Chip
                            label={l().name}
                            selected={lineIndex() === index()}
                            onPress={() => {
                              if (lineIndex() === index()) return;
                              const target = Math.min(episodeIndex(), l().episodes.length - 1);
                              playEpisode(index(), Math.max(target, 0));
                            }}
                          />
                        </If>
                      )}
                    </Each>
                  </Scroll>
                </View>
              </If>
              <View class="gap-3">
                <SectionHeader title={`选集（${line()?.episodes.length ?? 0}）`} />
                <View class="flex-row flex-wrap gap-2 px-4">
                  <Each of={line()?.episodes ?? []}>
                    {(e, index) => (
                      <Chip
                        label={e().name}
                        selected={episodeIndex() === index()}
                        disabled={!canPlay(e())}
                        class="max-w-56"
                        onPress={() => {
                          if (episodeIndex() !== index()) playEpisode(lineIndex(), index());
                        }}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </View>
          </Scroll>
        </If>
      </View>
    </NavPage>
  );
}
