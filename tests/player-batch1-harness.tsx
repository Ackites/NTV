// Dedicated headless NSH test harness for Batch 1 player UI components:
// - mode "settings": exercises `PlayerSettings` inside `Panel` (secondary subtitles, bitmap filtering, primary-Off hiding, cast hiding, audio night mode, default language pickers).
// - mode "chapters": exercises `playerSession` + `PlayerControls` + `ChapterBar` + `SeekBar` markers + `bindPlayerKeys` (`[` / `]`) + `ChapterSkipPill`.
// - mode "direct-torrent": exercises real `pages/Player.tsx` with `instance: "torrent"`, `TorrentHud`, episode switch, and unmount cleanup.
import { batch, computed, host, mount, signal, Text, untracked, View } from "nsh";
import { NavPage, NavStack, createNavStack } from "nsh/base";
import type { PlayLine } from "ntv-native";
import type { StreamHandle } from "ntv-torrent";
import type { Chapter, Track } from "../components/VideoPlayer";
import { ChapterPanel } from "../components/player/ChapterPanel";
import { PlayerControls } from "../components/player/PlayerControls";
import { PlayerSettings } from "../components/player/PlayerSettings";
import { ChapterSkipPill, chapterSkipPrompt } from "../components/player/TimeBar";
import { bindPlayerKeys } from "../components/player/player-keys";
import { playerSession } from "../components/player/session";
import { t } from "../lib/i18n";
import { Player } from "../pages/Player";
import { followLanguage } from "../store/language";
import { setSkip } from "../store/player-prefs";
import type { MediaSnapshot } from "../store/snapshot";
import { setActiveTorrentHandle } from "../store/torrent";
import { Panel } from "../ui";

const MEDIA: MediaSnapshot = {
  catalog: "douban",
  id: "movie/batch1",
  title: "测试影片",
  poster: null,
  backdrop: null,
  year: "2025",
  rating: 9.0,
};

const LINES: PlayLine[] = [
  {
    name: "主线",
    playable: true,
    episodes: [
      {
        name: "第01集",
        url: "https://video.example/ep1.mkv",
        key: "ep1",
        playable: true,
        resolve: false,
        headers: {},
        connections: 1,
        subtitles: [],
      },
      {
        name: "第02集",
        url: "https://video.example/ep2.mkv",
        key: "ep2",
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
  mode: "settings" | "chapters" | "direct-torrent";
  casting?: boolean;
  controls?: boolean;
  fullscreen?: boolean;
  hasNext?: boolean;
  tracks?: {
    audio?: Track[];
    text?: Track[];
    textOff?: boolean;
    secondaryTextOff?: boolean;
  };
  chapters?: Chapter[];
  duration?: number;
  time?: number;
  skip?: { intro?: number; outro?: number };
  torrentHandle?: StreamHandle | null;
}

const params = ((host.params as unknown as Partial<HarnessParams> | undefined) ?? { mode: "settings" }) as HarnessParams;

function SettingsHarness() {
  const casting = signal(params.casting === true);
  const audio = signal<Track[]>(params.tracks?.audio ?? []);
  const text = signal<Track[]>(params.tracks?.text ?? []);
  const textOff = signal(params.tracks?.textOff ?? false);
  const secondaryTextOff = signal(params.tracks?.secondaryTextOff ?? true);
  const audioDelay = signal(0);
  const subtitleDelay = signal(0);
  const trackLog = signal<Array<{ type: string; id: string }>>([]);

  host.on("update", (raw) => {
    const patch = raw as {
      casting?: boolean;
      audio?: Track[];
      text?: Track[];
      textOff?: boolean;
      secondaryTextOff?: boolean;
    };
    batch(() => {
      if (patch.casting !== undefined) casting.set(patch.casting);
      if (patch.audio !== undefined) audio.set(patch.audio);
      if (patch.text !== undefined) text.set(patch.text);
      if (patch.textOff !== undefined) textOff.set(patch.textOff);
      if (patch.secondaryTextOff !== undefined) secondaryTextOff.set(patch.secondaryTextOff);
    });
  });

  return (
    <View class="flex-1 bg-background">
      <Panel open side="bottom" title="播放设置" onClose={() => {}}>
        <Text testID="track-log" accessibilityLabel={JSON.stringify(trackLog())}>
          {`log:${trackLog().length}`}
        </Text>
        <PlayerSettings
          casting={casting()}
          skip={{ intro: 0, outro: 0 }}
          time={120}
          duration={2400}
          onSkip={() => {}}
          audio={audio()}
          text={text()}
          textOff={textOff()}
          secondaryTextOff={secondaryTextOff()}
          onTrack={(type, id) => {
            trackLog.update((prev) => [...prev, { type, id }]);
            if (type === "text") {
              batch(() => {
                textOff.set(id === "");
                text.update((list) =>
                  list.map((tr) => ({
                    ...tr,
                    selected: tr.id === id,
                    secondarySelected: id === "" || tr.id === id ? false : tr.secondarySelected,
                  })),
                );
                if (id === "") secondaryTextOff.set(true);
              });
            } else if (type === "secondary-text") {
              batch(() => {
                secondaryTextOff.set(id === "");
                text.update((list) => list.map((tr) => ({ ...tr, secondarySelected: tr.id === id })));
              });
            }
          }}
          heights={[]}
          info={null}
          subtitleDelay={subtitleDelay()}
          onSubtitleDelay={(s) => subtitleDelay.set(s)}
          audioDelay={audioDelay()}
          onAudioDelay={(s) => audioDelay.set(s)}
        />
      </Panel>
    </View>
  );
}

function ChaptersHarness() {
  if (params.skip) {
    setSkip(MEDIA, { intro: params.skip.intro ?? 0, outro: params.skip.outro ?? 0 });
  }
  const controls = signal(params.controls ?? true);
  const casting = signal(params.casting === true);
  const panelOpen = signal(false);
  const chaptersOpen = signal(false);
  const anyPanel = computed(() => panelOpen() || chaptersOpen());
  const fullscreen = signal(params.fullscreen === true);
  const commandLog = signal<Array<{ name: string; args?: unknown }>>([]);
  const lines: PlayLine[] =
    params.hasNext === false ? [{ name: "主线", playable: true, episodes: [LINES[0].episodes[0]] }] : LINES;

  const session = playerSession({
    media: MEDIA,
    instance: "a",
    itemId: "1",
    lines,
    line: 0,
    episode: 0,
    start: 0,
    player: () => ({
      command: (name: string, args?: unknown) => {
        commandLog.update((prev) => [...prev, { name, args }]);
      },
    }),
    onActivity: () => {},
  });

  if (params.duration !== undefined) {
    session.onLoad({ duration: params.duration });
  }
  if (params.chapters) {
    session.onChapters({ chapters: params.chapters });
  }
  if (params.time !== undefined) {
    session.onProgress({ currentTime: params.time, duration: params.duration ?? 1200 });
  }

  host.on("progress", (raw) => {
    const p = raw as { time: number; duration?: number };
    session.onProgress({ currentTime: p.time, duration: p.duration ?? untracked(session.duration) });
  });
  host.on("chapters", (raw) => {
    session.onChapters({ chapters: raw as unknown as Chapter[] });
  });
  host.on("state", (raw) => {
    const s = raw as { controls?: boolean; casting?: boolean; panelOpen?: boolean; skip?: { intro?: number; outro?: number } };
    batch(() => {
      if (s.controls !== undefined) controls.set(s.controls);
      if (s.casting !== undefined) casting.set(s.casting);
      if (s.panelOpen !== undefined) panelOpen.set(s.panelOpen);
      if (s.skip !== undefined) setSkip(MEDIA, s.skip);
    });
  });
  host.on("selectSecondary", (raw) => {
    session.selectSecondarySubtitle(String(raw ?? ""));
  });
  host.on("switchEpisode", (raw) => {
    session.playEpisode(0, Number(raw ?? 1));
  });

  const hasChapters = computed(() => !session.live() && session.duration() > 0 && session.chapters().length > 1);
  const skipPrompt = computed(() => {
    if (casting() || session.live() || anyPanel()) return null;
    return chapterSkipPrompt({
      chapters: session.chapters(),
      position: session.position(),
      duration: session.duration(),
      skip: session.skip(),
      dismissed: session.dismissedChapterSkips(),
      hasNext: session.hasNext(),
    });
  });

  const handleChapterSkip = () => {
    const prompt = untracked(skipPrompt);
    if (!prompt) return;
    session.dismissChapterSkip(prompt.chapterIndex);
    if (prompt.action === "next-episode") {
      session.advance();
    } else if (prompt.seekTime !== undefined) {
      session.seekTo(prompt.seekTime);
    }
  };

  bindPlayerKeys({
    enabled: () => !anyPanel(),
    chaptersEnabled: () => !casting() && !session.live() && session.chapters().length > 1,
    togglePaused: session.togglePaused,
    skip: session.skipBy,
    volume: () => {},
    toggleFullscreen: () => fullscreen.update((f) => !f),
    prevChapter: session.prevChapter,
    nextChapter: session.nextChapter,
  });

  return (
    <View class="flex-1 bg-player">
      <View class="relative h-[300px] w-full bg-player">
        <If when={controls()}>
          <PlayerControls
            title={MEDIA.title}
            subtitle={session.episode()?.name ?? ""}
            paused={session.paused()}
            buffering={false}
            error={false}
            time={session.position()}
            duration={session.duration()}
            hasNext={session.hasNext()}
            fullscreen={fullscreen()}
            locked={false}
            onToggleLock={() => {}}
            onSettings={() => panelOpen.set(true)}
            onBack={() => {}}
            onTogglePaused={session.togglePaused}
            onSkip={session.skipBy}
            onNext={session.advance}
            onToggleFullscreen={() => fullscreen.update((f) => !f)}
            onSeeking={session.preview}
            onSeek={session.seekTo}
            chapters={session.chapters()}
            onPrevChapter={session.prevChapter}
            onNextChapter={session.nextChapter}
            onOpenChapters={() => chaptersOpen.set(true)}
          />
        </If>
        <If when={skipPrompt()}>
          {(prompt) => (
            <ChapterSkipPill
              kind={prompt().kind}
              fullscreen={fullscreen()}
              controlsVisible={controls()}
              hasChapters={hasChapters()}
              onSkip={handleChapterSkip}
              onDismiss={() => session.dismissChapterSkip(prompt().chapterIndex)}
            />
          )}
        </If>
      </View>
      <Panel open={chaptersOpen()} side="right" title={t("player.chapters")} onClose={() => chaptersOpen.set(false)}>
        <ChapterPanel
          chapters={session.chapters()}
          time={session.position()}
          onSelect={(time) => {
            session.seekTo(time);
            chaptersOpen.set(false);
          }}
        />
      </Panel>
      <Text testID="harness-time">{`time:${Math.round(session.time())}`}</Text>
      <Text testID="harness-episode">{`ep:${session.episodeIndex()}`}</Text>
      <Text testID="harness-chapters">{`chapters:${session.chapters().length}`}</Text>
      <Text testID="command-log" accessibilityLabel={JSON.stringify(commandLog())}>
        {`cmds:${commandLog().length}`}
      </Text>
    </View>
  );
}

function DirectTorrentHarness() {
  if (params.torrentHandle) {
    setActiveTorrentHandle(params.torrentHandle);
  }
  const stack = createNavStack<
    | { name: "home" }
    | {
        name: "player";
        media: MediaSnapshot;
        instance: string;
        itemId: string;
        lines: PlayLine[];
        line: number;
        episode: number;
        start: number;
      }
  >([
    { name: "home" },
    {
      name: "player",
      media: MEDIA,
      instance: "torrent",
      itemId: "magnet:test",
      lines: LINES,
      line: 0,
      episode: 0,
      start: 0,
    },
  ]);

  host.on("popPlayer", () => {
    stack.pop();
  });

  return (
    <View class="flex-1 bg-background">
      <NavStack state={stack} class="flex-1">
        {(route) =>
          route.name === "home" ? (
            <NavPage title="Home">
              <View class="p-4">
                <Text>HOME_SCREEN</Text>
              </View>
            </NavPage>
          ) : (
            <Player
              media={route.media}
              instance={route.instance}
              itemId={route.itemId}
              lines={route.lines}
              line={route.line}
              episode={route.episode}
              start={route.start}
            />
          )
        }
      </NavStack>
    </View>
  );
}

function Harness() {
  followLanguage();
  if (params.mode === "chapters") return <ChaptersHarness />;
  if (params.mode === "direct-torrent") return <DirectTorrentHarness />;
  return <SettingsHarness />;
}

mount(Harness);
