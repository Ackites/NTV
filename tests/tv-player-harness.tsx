// Dedicated headless NSH test harness for TV Player loaded-VOD remote interactions:
// exercises real `playerSession`, `gestureState`, `bindPlayerKeys({ tv: true })`, `PlayerControls` (`tv`),
// `GestureHud`, and right-side `Panel` with a finite-duration loaded VOD stream under `idiom: "tv"`.
import { host, mount, signal, Text, untracked, View } from "nsh";
import type { PlayLine } from "ntv-native";
import { GestureHud } from "../components/player/GestureHud";
import { PlayerControls } from "../components/player/PlayerControls";
import { gestureState } from "../components/player/gesture-state";
import { bindPlayerKeys } from "../components/player/player-keys";
import { playerSession } from "../components/player/session";
import { t } from "../lib/i18n";
import { followLanguage } from "../store/language";
import type { MediaSnapshot } from "../store/snapshot";
import { Panel } from "../ui";

const TV_CONTROLS_TIMEOUT = 5000;
const BOX_NONE = { pointerEvents: "box-none" } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;

const MEDIA: MediaSnapshot = {
  catalog: "douban",
  id: "movie/tv-vod",
  title: "电视测试影片",
  poster: null,
  backdrop: null,
  year: "2025",
  rating: 9.2,
};

const LINES: PlayLine[] = [
  {
    name: "主线",
    playable: true,
    episodes: [
      {
        name: "第01集",
        url: "https://video.example/ep1.mkv",
        key: "tv-ep1",
        playable: true,
        resolve: false,
        headers: {},
        connections: 1,
        subtitles: [],
      },
      {
        name: "第02集",
        url: "https://video.example/ep2.mkv",
        key: "tv-ep2",
        playable: true,
        resolve: false,
        headers: {},
        connections: 1,
        subtitles: [],
      },
    ],
  },
];

interface HarnessParams {
  duration?: number;
  time?: number;
}

const params = ((host.params as unknown as Partial<HarnessParams> | undefined) ?? {}) as HarnessParams;

function TvPlayerHarness() {
  followLanguage();
  const controls = signal(true);
  const panel = signal<"settings" | null>(null);
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  const poke = () => {
    controls.set(true);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!session.paused() && !session.scrubbing() && panel() === null) {
        controls.set(false);
      }
    }, TV_CONTROLS_TIMEOUT);
  };

  const session = playerSession({
    media: MEDIA,
    instance: "a",
    itemId: "1",
    lines: LINES,
    line: 0,
    episode: 0,
    start: 0,
    player: () => ({ command: () => {} }),
    onActivity: poke,
  });

  const duration = params.duration ?? 1200;
  const startTime = params.time ?? 100;
  session.onLoad({ duration });
  session.onProgress({ currentTime: startTime, duration });

  const gestures = gestureState({
    time: () => untracked(session.time),
    duration: () => untracked(session.duration),
    levels: () => ({ brightness: 0.5, volume: 0.5 }),
    preview: session.preview,
    commitSeek: session.seekTo,
    setLevel: () => {},
  });

  poke();

  bindPlayerKeys({
    tv: true,
    enabled: () => !controls() && panel() === null,
    revealControls: poke,
    togglePaused: () => {
      session.togglePaused();
      poke();
    },
    skip: (delta) => {
      const from = untracked(session.time);
      const target = session.skipBy(delta, { silent: true });
      if (target !== null) gestures.nudgeSeek(from, target, untracked(session.duration));
    },
    volume: () => {},
    toggleFullscreen: () => {},
  });

  return (
    <View class="relative flex-1 bg-player">
      <If when={gestures.hud()}>{(hud) => <GestureHud hud={hud()} />}</If>
      <View
        testID="tv-player-controls"
        class="absolute inset-0"
        classList={{ hidden: !controls() }}
        style={controls() ? BOX_NONE : POINTER_NONE}
        accessibilityElementsHidden={!controls()}
        onFocusIn={() => {
          if (untracked(controls)) poke();
        }}
        onKeyDown={() => {
          if (untracked(controls)) poke();
        }}
      >
        <PlayerControls
          title={MEDIA.title}
          subtitle="甲站 · 第01集"
          paused={session.paused()}
          buffering={false}
          error={false}
          time={session.position()}
          duration={session.duration()}
          hasNext={session.hasNext()}
          fullscreen
          locked={false}
          tv
          onToggleLock={() => {}}
          onSettings={() => {
            clearTimeout(hideTimer);
            panel.set("settings");
            controls.set(true);
          }}
          onBack={() => {}}
          onTogglePaused={session.togglePaused}
          onSkip={(delta) => session.skipBy(delta)}
          onNext={session.advance}
          onToggleFullscreen={() => {}}
          onSeeking={(s) => {
            session.preview(s);
            clearTimeout(hideTimer);
          }}
          onSeek={session.seekTo}
        />
      </View>
      <Panel
        open={panel() === "settings"}
        side="right"
        title={t("player.settings")}
        onClose={() => {
          panel.set(null);
          poke();
        }}
      >
        <Text>TV_SETTINGS_BODY</Text>
      </Panel>
      <View class="absolute left-2 top-2" style={POINTER_NONE}>
        <Text testID="tv-harness-time">{`time:${Math.round(session.time())}`}</Text>
        <Text testID="tv-harness-paused">{`paused:${session.paused()}`}</Text>
        <Text testID="tv-harness-controls">{`controls:${controls()}`}</Text>
      </View>
    </View>
  );
}

mount(TvPlayerHarness);
