import { mount, nativeComponent, signal, Text, View } from "nsh";

type PlayerProps = {
  src: string;
  headers?: Record<string, string>;
  paused?: boolean;
};

type PlayerEvents = {
  loadStart: Record<string, never>;
  load: { duration: number; size: { width: number; height: number } };
  progress: { currentTime: number; duration: number };
  buffer: { isBuffering: boolean };
  error: { message: string; code?: string };
  end: Record<string, never>;
};

const Player = nativeComponent<PlayerProps, PlayerEvents>("ntv.player", {
  props: ["src", "headers", "paused"],
  events: ["loadStart", "load", "progress", "buffer", "error", "end"],
});

const SRC = "http://127.0.0.1:8899/x36xhzz/x36xhzz.m3u8";
const HEADERS = { Referer: "https://ntv.test/", "User-Agent": "NTV-Probe/0.1" };

function Probe() {
  const withHeaders = signal(false);
  const log = signal<string[]>([]);
  const progress = signal("");
  const add = (line: string) => log.update((l) => [...l.slice(-7), line]);

  return (
    <View class="flex-1 bg-background gap-3" style={{ paddingTop: "env(safe-area-inset-top)" }}>
      <Player
        src={SRC}
        headers={withHeaders() ? HEADERS : {}}
        style={{ width: "100%", aspectRatio: 16 / 9 }}
        onLoadStart={() => add(`loadStart（${withHeaders() ? "带请求头" : "无请求头"}）`)}
        onLoad={(e) => add(`load ${e.size.width}x${e.size.height} 时长 ${e.duration.toFixed(1)}s`)}
        onBuffer={(e) => add(`buffer ${e.isBuffering}`)}
        onProgress={(e) => progress.set(`${e.currentTime.toFixed(1)} / ${e.duration.toFixed(1)} s`)}
        onError={(e) => {
          add(`error ${e.code ?? ""} ${e.message}`);
          if (!withHeaders()) withHeaders.set(true);
        }}
        onEnd={() => add("end")}
      />
      <View class="px-4 gap-1">
        <Text class="text-foreground" style={{ fontSize: 16 }}>{`进度：${progress() || "-"}`}</Text>
        {log().map((line) => (
          <Text class="text-muted-foreground" style={{ fontSize: 13 }}>{line}</Text>
        ))}
      </View>
    </View>
  );
}

mount(Probe);
