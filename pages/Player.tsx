import { batch, cleanup, type NativeComponentRef, platform, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import type { PlayLine } from "ntv-native";
import { VideoPlayer } from "../components/VideoPlayer";
import { describePlaybackError } from "../lib/playback-error";
import { formatDuration } from "../lib/time";
import { nav } from "../nav";
import { recordHistory } from "../store/history";
import { Button, Chip, IconButton, SeekBar, Spinner } from "../ui";

/** The delay (ms) before the controls hide by themselves. */
const CONTROLS_TIMEOUT = 3000;

/** The minimum interval (ms) between history records during playback. */
const SAVE_INTERVAL = 5000;

/** A resume position under this many seconds starts from the beginning and one this close to the end is not seeked to. */
const RESUME_MARGIN = 5;

/** Not full screen on a phone locks portrait, since merely releasing a landscape lock would leave it sideways without a gravity sensor (or with auto-rotate turned off). A tablet is not locked. */
const WINDOWED_ORIENTATIONS = platform.idiom === "phone" ? (["portrait"] as const) : undefined;

export function Player(props: {
  api: string;
  id: string;
  title: string;
  pic: string | null;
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
  const src = () => (reloading() ? "" : (episode()?.url ?? ""));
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
      api: props.api,
      vodId: props.id,
      name: props.title,
      pic: props.pic,
      lineName: l.name,
      episodeIndex: episodeIndex(),
      episodeName: e.name,
      position: time(),
      duration: duration(),
    });
  };

  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    save();
    clearTimeout(hideTimer);
    clearTimeout(reloadTimer);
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

  const back = () => {
    if (fullscreen()) fullscreen.set(false);
    else nav.pop();
  };

  const label = () => `${props.title} ${episode()?.name ?? ""}`;

  return (
    <NavPage
      title={props.title}
      headerVisible={false}
      popOnBack={!fullscreen()}
      onBackPress={() => {
        if (fullscreen()) fullscreen.set(false);
      }}
      statusBar={{ hidden: fullscreen(), foreground: "light" }}
      android={{ supportedOrientations: fullscreen() ? ["landscape"] : WINDOWED_ORIENTATIONS ? [...WINDOWED_ORIENTATIONS] : undefined }}
    >
      <View class="flex-1 bg-background" classList={{ "pt-[env(safe-area-inset-top)] bg-player": !fullscreen() }}>
        <View class="relative bg-player" classList={{ "flex-1": fullscreen() }} style={fullscreen() ? undefined : { aspectRatio: 16 / 9 }}>
          <VideoPlayer
            ref={player}
            src={src()}
            headers={{}}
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
            <If when={buffering() && !error()}>
              <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
                <Spinner size="lg" tone="on-primary" />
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
              <View class="absolute inset-x-0 top-0 flex-row items-center gap-1 px-2 py-1">
                <IconButton icon="back" label="返回" variant="overlay" size="sm" onPress={back} />
                <Text class="flex-1 text-sm font-medium text-scrim-foreground line-clamp-1">{label()}</Text>
              </View>
              <If when={!error() && !buffering()}>
                <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "box-none" }}>
                  <IconButton
                    icon={paused() ? "play" : "pause"}
                    label={paused() ? "播放" : "暂停"}
                    variant="overlay"
                    size="lg"
                    onPress={togglePaused}
                  />
                </View>
              </If>
              <View class="absolute inset-x-0 bottom-0 flex-row items-center gap-2 bg-scrim px-3 py-1">
                <Text class="text-xs text-scrim-foreground">{formatDuration(scrub() ?? time())}</Text>
                <SeekBar
                  value={scrub() ?? time()}
                  max={duration()}
                  disabled={duration() <= 0}
                  class="flex-1"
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
                <Text class="text-xs text-scrim-foreground">{formatDuration(duration())}</Text>
                <If when={hasNext()}>
                  <IconButton
                    icon="forward"
                    label="下一集"
                    variant="ghost"
                    tone="on-scrim"
                    size="sm"
                    onPress={() => playEpisode(lineIndex(), episodeIndex() + 1)}
                  />
                </If>
                <IconButton
                  icon={fullscreen() ? "fullscreen-exit" : "fullscreen"}
                  label={fullscreen() ? "退出全屏" : "全屏"}
                  variant="ghost"
                  tone="on-scrim"
                  size="sm"
                  onPress={() => {
                    fullscreen.update((f) => !f);
                    poke();
                  }}
                />
              </View>
            </If>
          </View>
        </View>

        <If when={!fullscreen()}>
          <Scroll class="flex-1 bg-background">
            <View class="gap-5 p-4 pb-[env(safe-area-inset-bottom)]">
              <View class="gap-1">
                <Text class="text-lg font-semibold text-foreground">{props.title}</Text>
                <Text class="text-sm text-muted-foreground">{`${line()?.name ?? ""} · ${episode()?.name ?? ""}`}</Text>
              </View>
              <If when={props.lines.filter((l) => l.playable).length > 1}>
                <View class="gap-3">
                  <Text class="text-base font-semibold text-foreground">线路</Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={props.lines}>
                      {(l, index) => (
                        <If when={l().playable}>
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
                  </View>
                </View>
              </If>
              <View class="gap-3">
                <Text class="text-base font-semibold text-foreground">{`选集（${line()?.episodes.length ?? 0}）`}</Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={line()?.episodes ?? []}>
                    {(e, index) => (
                      <Chip
                        label={e().name}
                        selected={episodeIndex() === index()}
                        disabled={!e().playable}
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
