// Headless test harness for playerSession, PlayerControls, and PlayerSettings live-stream transitions.
import { mount, signal, Text, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { Button } from "../../ui";
import { PlayerControls } from "./PlayerControls";
import { PlayerSettings } from "./PlayerSettings";
import { playerSession } from "./session";

function LiveHarness() {
  setLocale("en-US");
  const commands = signal<string[]>([]);
  const explicitLive = signal(false);
  const showSettings = signal(false);
  const fakePlayer = {
    command: (name: string, arg?: unknown) => {
      commands.update((list) => [...list, `${name}:${JSON.stringify(arg)}`]);
    },
  };

  const session = playerSession({
    media: { catalog: "tv", id: "ch/1", title: "News Live", poster: null, backdrop: null, year: null, rating: null },
    instance: "iptv",
    itemId: "ch1",
    lines: [
      {
        name: "HLS",
        playable: true,
        episodes: [
          {
            name: "Channel 1",
            url: "https://tv.example/live/ch1",
            key: "live-ch1",
            playable: true,
            resolve: false,
            headers: {},
            connections: 1,
            subtitles: [],
          },
          {
            name: "Channel 2",
            url: "https://tv.example/live/ch2",
            key: "live-ch2",
            playable: true,
            resolve: false,
            headers: {},
            connections: 1,
            subtitles: [],
          },
        ],
      },
    ],
    line: 0,
    episode: 0,
    start: 120,
    player: () => fakePlayer,
    onActivity: () => {},
  });

  const isLive = () => explicitLive() || session.live();

  return (
    <View class="flex-1 bg-background p-2 gap-2">
      <Text testID="state">
        {`live=${isLive()} stalled=${session.stalled()} rate=${session.rate()} time=${session.time()} dur=${session.duration()} cmds=${commands().length}`}
      </Text>
      <View class="flex-row flex-wrap gap-1">
        <Button label="load-live" size="sm" onPress={() => session.onLoad({ duration: 0 })} />
        <Button label="load-vod" size="sm" onPress={() => session.onLoad({ duration: 3600 })} />
        <Button label="progress-live-1" size="sm" onPress={() => session.onProgress({ currentTime: 1, duration: 0 })} />
        <Button label="progress-live-2" size="sm" onPress={() => session.onProgress({ currentTime: 2, duration: 0 })} />
        <Button label="progress-vod" size="sm" onPress={() => session.onProgress({ currentTime: 10, duration: 3600 })} />
        <Button label="buf-on" size="sm" onPress={() => session.onBuffer({ isBuffering: true })} />
        <Button label="buf-off" size="sm" onPress={() => session.onBuffer({ isBuffering: false })} />
        <Button label="seek-try" size="sm" onPress={() => session.seekTo(50)} />
        <Button label="skip-try" size="sm" onPress={() => session.skipBy(10)} />
        <Button label="boost-on" size="sm" onPress={() => session.boost(true)} />
        <Button label="explicit-live" size="sm" onPress={() => explicitLive.set(true)} />
        <Button label="toggle-settings" size="sm" onPress={() => showSettings.update((v) => !v)} />
      </View>
      <If
        when={showSettings()}
        else={
          <View class="relative h-64 bg-player">
            <PlayerControls
              title="News Live"
              subtitle="IPTV · Channel 1"
              paused={session.paused()}
              buffering={session.stalled()}
              error={false}
              time={session.position()}
              duration={session.duration()}
              live={isLive()}
              hasNext={session.hasNext()}
              fullscreen
              locked={false}
              onToggleLock={() => {}}
              onSettings={() => showSettings.set(true)}
              onDownload={() => {}}
              onBack={() => {}}
              onTogglePaused={session.togglePaused}
              onSkip={session.skipBy}
              onNext={session.advance}
              onToggleFullscreen={() => {}}
              onSeeking={() => {}}
              onSeek={session.seekTo}
            />
          </View>
        }
      >
        <PlayerSettings
          skip={session.skip()}
          time={session.time()}
          duration={session.duration()}
          live={isLive()}
          onSkip={() => {}}
          audio={[]}
          text={[]}
          textOff
          onTrack={() => {}}
          heights={[]}
          info={null}
          subtitleDelay={0}
          onSubtitleDelay={() => {}}
          audioDelay={0}
          onAudioDelay={() => {}}
        />
      </If>
    </View>
  );
}

mount(LiveHarness);
