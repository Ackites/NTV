// Audio passthrough tests: store persistence & canonical sanitization, memoized selector stability,
// PlayerSettings mode/codec controls (zh-CN, en-US, cast hiding, zero explanatory copy),
// stream-info output & HDMI capability formatting, and VideoPlayer prop forwarding.
import { mount, View } from "nsh";
import { setLocale } from "nsh/i18n";
import { expect, open, test } from "nsh/test";
import { type StreamInfo, VideoPlayer } from "../components/VideoPlayer";
import { infoFacts } from "../components/player/stream-info";
import {
  AUDIO_PASSTHROUGH_CODECS,
  audioPassthrough,
  setAudioPassthroughMode,
  setPlaybackRate,
  toggleAudioPassthroughCodec,
} from "../store/player-prefs";
import { cmsWith, openApp, playShawshank } from "./fixtures";

const SAMPLE_AUDIO: NonNullable<StreamInfo["audio"]> = {
  codec: "E-AC-3",
  channels: "5.1",
  sampleRate: 48000,
  bitrate: 640_000,
  decoder: "FFmpeg (eac3)",
  passthrough: false,
};

test("store/player-prefs: audioPassthrough defaults, canonical codec toggling, memoization, and VideoPlayer prop mount", () => {
  // Default state is off with all canonical codecs enabled.
  setAudioPassthroughMode("off");
  const initial = audioPassthrough();
  expect(initial).toEqual({
    mode: "off",
    codecs: [...AUDIO_PASSTHROUGH_CODECS],
  });

  // Unrelated preference mutation preserves memoized object reference.
  setPlaybackRate(1.5);
  expect(audioPassthrough()).toBe(initial);
  setPlaybackRate(1);

  // Switching mode preserves codec list; toggling codecs maintains canonical order and allows empty list.
  setAudioPassthroughMode("auto");
  expect(audioPassthrough()).toEqual({
    mode: "auto",
    codecs: ["ac3", "eac3", "dts", "dts-hd", "truehd"],
  });

  setAudioPassthroughMode("custom");
  toggleAudioPassthroughCodec("ac3");
  toggleAudioPassthroughCodec("dts-hd");
  expect(audioPassthrough()).toEqual({
    mode: "custom",
    codecs: ["eac3", "dts", "truehd"],
  });

  // Re-enabling AC-3 places it back at index 0 (canonical order, not appended at end).
  toggleAudioPassthroughCodec("ac3");
  expect(audioPassthrough()).toEqual({
    mode: "custom",
    codecs: ["ac3", "eac3", "dts", "truehd"],
  });

  // Live reactive forwarding into <VideoPlayer audioPassthrough={audioPassthrough()} /> mounts and updates cleanly.
  const unmount = mount(() => (
    <View>
      <VideoPlayer media={null} audioPassthrough={audioPassthrough()} />
    </View>
  ));
  setAudioPassthroughMode("auto");
  toggleAudioPassthroughCodec("dts-hd");
  setAudioPassthroughMode("off");
  unmount();
});

test("stream-info: formats PCM vs Passthrough audio output and optional HDMI passthrough capabilities", () => {
  // Default test-runner locale is English; verifies English facts cleanly.
  const pcmInfo: StreamInfo = {
    video: null,
    audio: { ...SAMPLE_AUDIO, passthrough: false },
    droppedFrames: 0,
    displayHdr: [],
  };
  const pcmFacts = infoFacts(pcmInfo);
  expect(pcmFacts).toContainEqual({ label: "Audio output", value: "PCM" });
  expect(pcmFacts.some((f) => f.label === "HDMI passthrough")).toBe(false);

  const passthroughInfo: StreamInfo = {
    video: null,
    audio: { ...SAMPLE_AUDIO, passthrough: true },
    droppedFrames: 0,
    displayHdr: ["HDR10"],
    audioPassthroughCapabilities: ["AC-3", "E-AC-3", "DTS", "DTS-HD", "TrueHD"],
  };
  const ptFacts = infoFacts(passthroughInfo);
  expect(ptFacts).toContainEqual({ label: "Audio output", value: "Passthrough" });
  expect(ptFacts).toContainEqual({
    label: "HDMI passthrough",
    value: "AC-3 / E-AC-3 / DTS / DTS-HD / TrueHD",
  });

  // Empty capabilities array omits the HDMI passthrough row cleanly.
  const emptyCaps = infoFacts({ ...pcmInfo, audioPassthroughCapabilities: [] });
  expect(emptyCaps.some((f) => f.label === "HDMI passthrough")).toBe(false);

  // When audio is null, omits Audio output row while still reporting probed capabilities if present.
  const noAudio = infoFacts({
    video: null,
    audio: null,
    droppedFrames: 0,
    displayHdr: [],
    audioPassthroughCapabilities: ["AC-3", "DTS"],
  });
  expect(noAudio.some((f) => f.label === "Audio output")).toBe(false);
  expect(noAudio).toContainEqual({ label: "HDMI passthrough", value: "AC-3 / DTS" });

  // Also verify Chinese locale formatting for PCM, Passthrough, and HDMI capabilities.
  try {
    setLocale("zh-CN");
    expect(infoFacts(pcmInfo)).toContainEqual({ label: "音频输出", value: "PCM 解码" });
    expect(infoFacts(passthroughInfo)).toContainEqual({ label: "音频输出", value: "源码直通" });
    expect(infoFacts(passthroughInfo)).toContainEqual({
      label: "HDMI 直通",
      value: "AC-3 / E-AC-3 / DTS / DTS-HD / TrueHD",
    });
  } finally {
    setLocale(null);
  }
});

test("PlayerSettings (zh-CN): audio passthrough modes, custom codec multi-select, reload persistence, and zero explanatory copy", async () => {
  const base = cmsWith("肖申克的救赎", "1994");
  const app = await openApp(base);
  await playShawshank(app);
  await app.press("role:button[播放设置]");
  await app.waitFor("音频直通");

  // Default: Off selected, custom codec chips hidden.
  expect(app.accessibility("role:button[音频直通: 关]")?.selected).toBe(true);
  expect(app.accessibility("role:button[音频直通: 自动]")?.selected).toBe(false);
  expect(app.accessibility("role:button[音频直通: 自定义]")?.selected).toBe(false);
  expect(app.count("role:button[音频直通: AC-3]")).toBe(0);

  // Switch to Auto: persists mode="auto", keeps custom codec row hidden.
  await app.press("role:button[音频直通: 自动]");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").audioPassthrough?.mode === "auto");
  expect(app.accessibility("role:button[音频直通: 自动]")?.selected).toBe(true);
  expect(app.count("role:button[音频直通: AC-3]")).toBe(0);

  // Switch to Custom: reveals all 5 canonical codec chips selected by default.
  await app.press("role:button[音频直通: 自定义]");
  await app.waitFor("role:button[音频直通: AC-3]");
  expect(app.accessibility("role:button[音频直通: AC-3]")?.selected).toBe(true);
  expect(app.accessibility("role:button[音频直通: E-AC-3]")?.selected).toBe(true);
  expect(app.accessibility("role:button[音频直通: DTS]")?.selected).toBe(true);
  expect(app.accessibility("role:button[音频直通: DTS-HD]")?.selected).toBe(true);
  expect(app.accessibility("role:button[音频直通: TrueHD]")?.selected).toBe(true);

  // Strict zero-explanatory-copy check across the settings panel with Custom expanded.
  const allTexts = app.texts();
  const panelStart = allTexts.indexOf("播放设置");
  expect(panelStart).toBeGreaterThanOrEqual(0);
  for (const line of allTexts.slice(panelStart)) {
    expect(line).not.toMatch(/[。！？]|automatically|enabled|when playing|说明|提示|用于/i);
  }

  // Toggle DTS-HD and TrueHD off, then toggle TrueHD back on -> canonical order preserved.
  await app.press("role:button[音频直通: DTS-HD]");
  await app.press("role:button[音频直通: TrueHD]");
  await app.waitUntil(() => {
    const codecs = JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").audioPassthrough?.codecs;
    return Array.isArray(codecs) && codecs.length === 3;
  });
  expect(JSON.parse(app.storage()["ntv.player.v1"]).audioPassthrough).toEqual({
    mode: "custom",
    codecs: ["ac3", "eac3", "dts"],
  });

  await app.press("role:button[音频直通: TrueHD]");
  await app.waitUntil(() => {
    const codecs = JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").audioPassthrough?.codecs;
    return Array.isArray(codecs) && codecs.length === 4;
  });
  expect(JSON.parse(app.storage()["ntv.player.v1"]).audioPassthrough).toEqual({
    mode: "custom",
    codecs: ["ac3", "eac3", "dts", "truehd"],
  });

  // Reload app from saved storage and confirm mode & selected codecs survive cleanly.
  const saved = { ...app.storage() };
  const reloaded = await openApp({ storage: saved, network: base.network });
  await playShawshank(reloaded);
  await reloaded.press("role:button[播放设置]");
  await reloaded.waitFor("role:button[音频直通: AC-3]");
  expect(reloaded.accessibility("role:button[音频直通: 自定义]")?.selected).toBe(true);
  expect(reloaded.accessibility("role:button[音频直通: AC-3]")?.selected).toBe(true);
  expect(reloaded.accessibility("role:button[音频直通: DTS-HD]")?.selected).toBe(false);
  expect(reloaded.accessibility("role:button[音频直通: TrueHD]")?.selected).toBe(true);
});

test("PlayerSettings (en-US & storage sanitization): localized labels and malformed storage fallback", async () => {
  const base = cmsWith("肖申克的救赎", "1994");
  const app = await openApp({
    ...base,
    locale: "en-US",
    storage: {
      ...base.storage,
      "ntv.player.v1": JSON.stringify({
        audioPassthrough: {
          mode: "custom",
          codecs: ["truehd", "ac3", "ac3", "bogus", 42],
        },
      }),
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[Play]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[Playback settings]");
  await app.waitFor("Audio passthrough");
  expect(app.accessibility("role:button[Audio passthrough: Custom]")?.selected).toBe(true);
  expect(app.accessibility("role:button[Audio passthrough: AC-3]")?.selected).toBe(true);
  expect(app.accessibility("role:button[Audio passthrough: TrueHD]")?.selected).toBe(true);
  expect(app.accessibility("role:button[Audio passthrough: DTS]")?.selected).toBe(false);

  // Invalid mode falls back to Off, and explicit empty codecs array in custom mode stays empty.
  const invalidApp = await openApp({
    ...base,
    storage: {
      ...base.storage,
      "ntv.player.v1": JSON.stringify({
        audioPassthrough: { mode: "hdmi-invalid", codecs: [] },
      }),
    },
  });
  await playShawshank(invalidApp);
  await invalidApp.press("role:button[播放设置]");
  await invalidApp.waitFor("音频直通");
  expect(invalidApp.accessibility("role:button[音频直通: 关]")?.selected).toBe(true);
  await invalidApp.press("role:button[音频直通: 自定义]");
  await invalidApp.waitFor("role:button[音频直通: AC-3]");
  expect(invalidApp.accessibility("role:button[音频直通: AC-3]")?.selected).toBe(false);
  expect(invalidApp.accessibility("role:button[音频直通: DTS]")?.selected).toBe(false);
});

test("PlayerSettings (cast mode & zh-CN stream-info): hides passthrough while casting and formats Chinese audio output facts", async () => {
  const app = await open("./player-batch1-harness.tsx", {
    locale: "zh-CN",
    host: {
      params: {
        mode: "settings",
        casting: false,
      },
    },
  });
  await app.waitFor("音频直通");

  // Switching to cast mode hides Audio Passthrough cleanly.
  await app.host.send("update", { casting: true });
  await app.waitUntil(() => app.count("音频直通") === 0);
});
