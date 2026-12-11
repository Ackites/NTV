// Batch 1 Wave 2A tests: dual subtitles, default language preferences, audio night mode,
// video chapter markers/controls/shortcuts, one-tap OP/ED skip pill, direct torrent HUD/teardown,
// and strict zero-explanatory-copy UI compliance.
import { type App, expect, open, test } from "nsh/test";
import type { Chapter } from "../components/VideoPlayer";
import {
  activeChapterIndex,
  chapterMarkers,
  chapterSkipPrompt,
  nextChapterTarget,
  prevChapterTarget,
} from "../components/player/TimeBar";
import { markerPercentages } from "../ui/seek-bar";
import { cmsWith, openApp, playShawshank } from "./fixtures";

const HARNESS = "./player-batch1-harness.tsx";
const labelOf = (app: App, id: string): string => {
  const node = app.accessibility(id);
  return node?.label ?? node?.name ?? "";
};

const SAMPLE_CHAPTERS: Chapter[] = [
  { time: 0, title: "Opening", kind: "intro" },
  { time: 90, title: "Part 1" },
  { time: 600 },
  { time: 1080, title: "Ending", kind: "outro" },
];

test("chapters & seek-bar pure helpers: marker percentages, active chapter, 3s prev/next rule, and OP/ED skip suppression", () => {
  expect(markerPercentages(undefined, 1200)).toEqual([]);
  expect(markerPercentages([0, 90, 600, 1200], 0)).toEqual([]);
  expect(markerPercentages([0, 90, 600, 1080, 1200], 1200)).toEqual([7.5, 50, 90]);
  expect(chapterMarkers([{ time: 0, title: "Only" }])).toEqual([]);
  expect(chapterMarkers(SAMPLE_CHAPTERS)).toEqual([0, 90, 600, 1080]);

  expect(activeChapterIndex(SAMPLE_CHAPTERS, 0)).toBe(0);
  expect(activeChapterIndex(SAMPLE_CHAPTERS, 89.9)).toBe(0);
  expect(activeChapterIndex(SAMPLE_CHAPTERS, 90)).toBe(1);
  expect(activeChapterIndex(SAMPLE_CHAPTERS, 650)).toBe(2);
  expect(activeChapterIndex(SAMPLE_CHAPTERS, 1100)).toBe(3);

  // 3-second rule for previous chapter.
  expect(prevChapterTarget(SAMPLE_CHAPTERS, 0)).toBeNull();
  expect(prevChapterTarget(SAMPLE_CHAPTERS, 3)).toBeNull();
  expect(prevChapterTarget(SAMPLE_CHAPTERS, 3.1)).toBe(0);
  expect(prevChapterTarget(SAMPLE_CHAPTERS, 92)).toBe(0);
  expect(prevChapterTarget(SAMPLE_CHAPTERS, 93)).toBe(0);
  expect(prevChapterTarget(SAMPLE_CHAPTERS, 93.5)).toBe(90);

  // Next chapter targets.
  expect(nextChapterTarget(SAMPLE_CHAPTERS, 0)).toBe(90);
  expect(nextChapterTarget(SAMPLE_CHAPTERS, 90)).toBe(600);
  expect(nextChapterTarget(SAMPLE_CHAPTERS, 600)).toBe(1080);
  expect(nextChapterTarget(SAMPLE_CHAPTERS, 1080)).toBeNull();

  // Intro & outro skip pill rules.
  expect(
    chapterSkipPrompt({
      chapters: SAMPLE_CHAPTERS,
      position: 20,
      duration: 1200,
      skip: { intro: 0, outro: 0 },
      dismissed: new Set(),
      hasNext: true,
    }),
  ).toEqual({ chapterIndex: 0, kind: "intro", action: "seek", seekTime: 90 });

  // Suppressed when manual intro skip is set.
  expect(
    chapterSkipPrompt({
      chapters: SAMPLE_CHAPTERS,
      position: 20,
      duration: 1200,
      skip: { intro: 85, outro: 0 },
      dismissed: new Set(),
      hasNext: true,
    }),
  ).toBeNull();

  // Suppressed when dismissed for this chapter.
  expect(
    chapterSkipPrompt({
      chapters: SAMPLE_CHAPTERS,
      position: 20,
      duration: 1200,
      skip: { intro: 0, outro: 0 },
      dismissed: new Set([0]),
      hasNext: true,
    }),
  ).toBeNull();

  // Outro advances when next episode exists, or seeks to end when last episode.
  expect(
    chapterSkipPrompt({
      chapters: SAMPLE_CHAPTERS,
      position: 1100,
      duration: 1200,
      skip: { intro: 0, outro: 0 },
      dismissed: new Set(),
      hasNext: true,
    }),
  ).toEqual({ chapterIndex: 3, kind: "outro", action: "next-episode" });
  expect(
    chapterSkipPrompt({
      chapters: SAMPLE_CHAPTERS,
      position: 1100,
      duration: 1200,
      skip: { intro: 0, outro: 0 },
      dismissed: new Set(),
      hasNext: false,
    }),
  ).toEqual({ chapterIndex: 3, kind: "outro", action: "seek", seekTime: 1200 });

  // Suppressed when manual outro skip is set.
  expect(
    chapterSkipPrompt({
      chapters: SAMPLE_CHAPTERS,
      position: 1100,
      duration: 1200,
      skip: { intro: 0, outro: 90 },
      dismissed: new Set(),
      hasNext: true,
    }),
  ).toBeNull();
});

test("PlayerSettings: secondary subtitle filters bitmap tracks, disables primary track, hides when primary is Off or casting", async () => {
  const app = await open(HARNESS, {
    locale: "zh-CN",
    host: {
      params: {
        mode: "settings",
        tracks: {
          text: [
            { id: "s:1", label: "简体中文", selected: true, secondarySupported: true, secondarySelected: false },
            { id: "s:2", label: "English", selected: false, secondarySupported: true, secondarySelected: false },
            { id: "s:3", label: "PGS位图", selected: false, secondarySupported: false, secondarySelected: false },
          ],
          textOff: false,
          secondaryTextOff: true,
        },
      },
    },
  });

  await app.waitFor("第二字幕");
  // Bitmap PGS appears in primary subtitles, NOT in secondary subtitles.
  expect(app.count("role:button[PGS位图]")).toBe(1);
  expect(app.count("role:button[第二字幕: PGS位图]")).toBe(0);
  // Primary-selected track is disabled in secondary row; Off is selected by default.
  expect(app.accessibility("role:button[第二字幕: 关闭]")?.selected).toBe(true);
  expect(app.accessibility("role:button[第二字幕: 简体中文]")?.disabled).toBe(true);
  expect(app.accessibility("role:button[第二字幕: English]")?.disabled).toBe(false);
  await expect(app.press("role:button[第二字幕: 简体中文]")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });

  // Selecting English as secondary subtitle emits secondary-text and marks it selected.
  await app.press("role:button[第二字幕: English]");
  await app.waitUntil(() => app.accessibility("role:button[第二字幕: English]")?.selected === true);
  expect(JSON.parse(labelOf(app, "id:track-log") || "[]")).toEqual([{ type: "secondary-text", id: "s:2" }]);

  // Turning secondary subtitle off emits empty id.
  await app.press("role:button[第二字幕: 关闭]");
  await app.waitUntil(() => app.accessibility("role:button[第二字幕: 关闭]")?.selected === true);
  expect(JSON.parse(labelOf(app, "id:track-log") || "[]")).toEqual([
    { type: "secondary-text", id: "s:2" },
    { type: "secondary-text", id: "" },
  ]);

  // Turning primary subtitle Off hides the entire secondary subtitle row.
  await app.press("role:button[关闭]");
  await app.waitUntil(() => app.count("第二字幕") === 0);

  // Only bitmap tracks present -> secondary subtitle row stays hidden even when primary is on.
  await app.host.send("update", {
    text: [{ id: "s:3", label: "PGS位图", selected: true, secondarySupported: false, secondarySelected: false }],
    textOff: false,
  });
  expect(app.count("第二字幕")).toBe(0);

  // Cast mode hides secondary subtitles, audio night mode, and default language preferences.
  await app.host.send("update", {
    casting: true,
    text: [
      { id: "s:1", label: "简体中文", selected: true, secondarySupported: true },
      { id: "s:2", label: "English", selected: false, secondarySupported: true },
    ],
    textOff: false,
  });
  await app.waitUntil(() => app.count("夜间模式") === 0);
  expect(app.count("第二字幕")).toBe(0);
  expect(app.count("默认音轨")).toBe(0);
  expect(app.count("默认字幕")).toBe(0);
  expect(app.count("默认第二字幕")).toBe(0);
});

test("PlayerSettings (full app): audio night mode toggle & default language pickers persist across reload and have zero explanatory copy", async () => {
  const base = cmsWith("肖申克的救赎", "1994");
  const app = await openApp(base);
  await playShawshank(app);
  await app.press("role:button[播放设置]");
  await app.waitFor("夜间模式");
  await app.waitFor("默认音轨");
  await app.waitFor("默认字幕");
  await app.waitFor("默认第二字幕");

  // Strict zero-explanatory-copy check on the settings panel (excluding the movie synopsis on the page behind it).
  const allTexts = app.texts();
  const panelStart = allTexts.indexOf("播放设置");
  expect(panelStart).toBeGreaterThanOrEqual(0);
  for (const line of allTexts.slice(panelStart)) {
    expect(line).not.toMatch(/[。！？]|automatically|enabled|when playing|说明|提示|用于/i);
  }

  // Toggle Audio Night Mode on.
  expect(app.accessibility("role:switch[夜间模式]")?.checked).toBe("false");
  await app.press("role:switch[夜间模式]");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").audioNightMode === true);
  expect(app.accessibility("role:switch[夜间模式]")?.checked).toBe("true");

  // Pick default audio language -> 日语 ("ja").
  await app.press("label:默认音轨");
  await app.waitFor("日语");
  await app.press("日语");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").audioLang === "ja");

  // Pick default primary subtitle -> 简体中文 ("zh-Hans").
  await app.press("label:默认字幕");
  await app.waitFor("简体中文");
  await app.press("简体中文");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").subtitleLang === "zh-Hans");

  // Pick default secondary subtitle -> 英语 ("en").
  await app.press("label:默认第二字幕");
  await app.waitFor("英语");
  await app.press("英语");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").secondarySubtitleLang === "en");

  // Reload the app from saved storage and confirm every preference survives cleanly.
  const saved = { ...app.storage() };
  const reloaded = await openApp({ storage: saved, network: base.network });
  await playShawshank(reloaded);
  await reloaded.press("role:button[播放设置]");
  await reloaded.waitFor("夜间模式");
  expect(reloaded.accessibility("role:switch[夜间模式]")?.checked).toBe("true");
  expect(reloaded.texts()).toContain("日语");
  expect(reloaded.texts()).toContain("简体中文");
  expect(reloaded.texts()).toContain("英语");
});

test("PlayerSettings (English locale): renders localized night mode and default language labels", async () => {
  const app = await openApp({ ...cmsWith("肖申克的救赎", "1994"), locale: "en-US" });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[Play]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[Playback settings]");
  await app.waitFor("Night mode");
  await app.waitFor("Default audio");
  await app.waitFor("Default subtitles");
  await app.waitFor("Default secondary");

  await app.press("role:switch[Night mode]");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").audioNightMode === true);
  await app.press("label:Default audio");
  await app.waitFor("Original");
  await app.press("Original");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").audioLang === "original");
});

test("Chapters UI: SeekBar ticks render in order, ChapterBar & [ ] shortcuts follow 3s rule, and episode switch clears chapters", async () => {
  const app = await open(HARNESS, {
    locale: "zh-CN",
    host: {
      params: {
        mode: "chapters",
        duration: 1200,
        time: 0,
        chapters: SAMPLE_CHAPTERS,
      },
    },
  });

  // 3 interior chapter ticks (90s, 600s, 1080s) rendered along SeekBar in ascending X order.
  await app.waitFor("id:seek-bar-markers");
  const m0 = app.layout("id:seek-bar-marker-0");
  const m1 = app.layout("id:seek-bar-marker-1");
  const m2 = app.layout("id:seek-bar-marker-2");
  expect(m0).not.toBeNull();
  expect(m1).not.toBeNull();
  expect(m2).not.toBeNull();
  expect(m0!.x).toBeLessThan(m1!.x);
  expect(m1!.x).toBeLessThan(m2!.x);
  expect(app.layout("id:seek-bar-marker-3")).toBeNull();

  // Active chapter pill shows Opening; Prev disabled at t=0, Next enabled.
  await app.waitFor("Opening");
  expect(app.accessibility("role:button[上一章节]")?.disabled).toBe(true);
  expect(app.accessibility("role:button[下一章节]")?.disabled).toBe(false);

  // `]` shortcut jumps to chapter 1 (90s -> "Part 1").
  await app.keyboard.press("]");
  await app.waitFor("Part 1");
  expect(labelOf(app, "id:harness-time")).toBe("time:90");

  // Advance to t=95 (>3s into Part 1): `[` restarts Part 1 (seeks to 90s).
  await app.host.send("progress", { time: 95 });
  await app.waitUntil(() => labelOf(app, "id:harness-time") === "time:95");
  await app.keyboard.press("[");
  await app.waitUntil(() => labelOf(app, "id:harness-time") === "time:90");

  // Immediately pressing `[` again (<=3s into Part 1) jumps to Opening (0s).
  await app.keyboard.press("[");
  await app.waitUntil(() => labelOf(app, "id:harness-time") === "time:0");
  await app.waitFor("Opening");

  // Next chapter button walks through Part 1 -> untitled "第 3 章" -> Ending (where Next disables).
  await app.press("role:button[下一章节]");
  await app.waitFor("Part 1");
  await app.press("role:button[下一章节]");
  await app.waitFor("第 3 章");
  await app.press("role:button[下一章节]");
  await app.waitFor("Ending");
  expect(app.accessibility("role:button[下一章节]")?.disabled).toBe(true);

  // While casting, `[` and `]` shortcuts are unbound and do not seek.
  await app.host.send("state", { casting: true });
  await app.keyboard.press("[");
  expect(labelOf(app, "id:harness-time")).toBe("time:1080");

  // `selectSecondarySubtitle` forwards `selectTrack` with `type: "secondary-text"`.
  await app.host.send("selectSecondary", "s:2");
  await app.waitUntil(() =>
    (JSON.parse(labelOf(app, "id:command-log") || "[]") as Array<{ name: string; args?: unknown }>).some(
      (c) => c.name === "selectTrack",
    ),
  );
  const commands = JSON.parse(labelOf(app, "id:command-log") || "[]") as Array<{ name: string; args?: unknown }>;
  expect(commands.find((c) => c.name === "selectTrack")).toEqual({
    name: "selectTrack",
    args: { type: "secondary-text", id: "s:2" },
  });

  // Switching episode clears chapters, chapter bar, and SeekBar markers.
  await app.host.send("switchEpisode", 1);
  await app.waitUntil(() => labelOf(app, "id:harness-chapters") === "chapters:0");
  expect(app.count("id:seek-bar-markers")).toBe(0);
  expect(app.count("id:active-chapter-pill")).toBe(0);
});

test("One-tap OP/ED Skip Pill: works while controls hidden, respects dismiss & manual Skip suppression, and advances on outro", async () => {
  const app = await open(HARNESS, {
    locale: "zh-CN",
    host: {
      params: {
        mode: "chapters",
        controls: false,
        duration: 1200,
        time: 20,
        chapters: SAMPLE_CHAPTERS,
      },
    },
  });

  // Visible even when controls are hidden inside an intro chapter.
  await app.waitFor("id:chapter-skip-pill");
  await app.waitFor("role:button[跳过片头]");
  await app.press("role:button[跳过片头]");
  await app.waitUntil(() => labelOf(app, "id:harness-time") === "time:90");
  await app.waitUntil(() => app.count("id:chapter-skip-pill") === 0);

  // Re-entering chapter 0 in the same episode does NOT resurrect the dismissed pill.
  await app.host.send("progress", { time: 15 });
  await app.waitUntil(() => labelOf(app, "id:harness-time") === "time:15");
  expect(app.count("id:chapter-skip-pill")).toBe(0);

  // Entering outro chapter with manual outro skip configured suppresses the pill.
  await app.host.send("state", { skip: { outro: 60 } });
  await app.host.send("progress", { time: 1100 });
  await app.waitUntil(() => labelOf(app, "id:harness-time") === "time:1100");
  expect(app.count("id:chapter-skip-pill")).toBe(0);

  // Clearing manual outro skip reveals the outro Skip Pill; pressing it advances to episode 2.
  await app.host.send("state", { skip: { outro: 0 } });
  await app.waitFor("role:button[跳过片尾]");
  await app.press("role:button[跳过片尾]");
  await app.waitUntil(() => labelOf(app, "id:harness-episode") === "ep:1");
});

test("One-tap OP/ED Skip Pill: dismiss button hides pill without seeking, and outro seeks to end on last episode", async () => {
  const app = await open(HARNESS, {
    locale: "zh-CN",
    host: {
      params: {
        mode: "chapters",
        controls: false,
        hasNext: false,
        duration: 1200,
        time: 10,
        chapters: SAMPLE_CHAPTERS,
      },
    },
  });

  await app.waitFor("id:chapter-skip-pill");
  await app.press("role:button[关闭]");
  await app.waitUntil(() => app.count("id:chapter-skip-pill") === 0);
  expect(labelOf(app, "id:harness-time")).toBe("time:10");

  // Outro on last episode seeks to end (`duration = 1200`).
  await app.host.send("progress", { time: 1100 });
  await app.waitFor("role:button[跳过片尾]");
  await app.press("role:button[跳过片尾]");
  await app.waitUntil(() => labelOf(app, "id:harness-time") === "time:1200");
  await app.waitUntil(() => app.count("id:chapter-skip-pill") === 0);
});

test("Direct torrent playback in Player.tsx: renders TorrentHud and stops active torrent on episode switch and unmount", async () => {
  const stopped: Array<{ handleId: string; deleteFiles: boolean }> = [];
  const torrentModule = {
    "Torrent.stats": () => ({
      handleId: "h-direct-1",
      state: "streaming",
      progress: 0.42,
      downloadedBytes: 42_000_000,
      totalBytes: 100_000_000,
      downloadBytesPerSec: 3_500_000,
      uploadBytesPerSec: 0,
      peersLive: 12,
      peersSeen: 20,
      error: null,
    }),
    "Torrent.stop": (handleId: string, deleteFiles: boolean) => {
      stopped.push({ handleId, deleteFiles });
    },
    "Torrent.cancel": () => {},
  };

  const app = await open(HARNESS, {
    locale: "zh-CN",
    modules: { "ntv-torrent": torrentModule },
    host: {
      params: {
        mode: "direct-torrent",
        torrentHandle: {
          handleId: "h-direct-1",
          streamUrl: "http://127.0.0.1:18888/stream/h-direct-1",
          fileName: "ep1.mkv",
          fileSize: 100_000_000,
          mode: "embedded",
        },
      },
    },
  });

  // TorrentHud displays live peers & throughput without stremioCtx.
  await app.waitFor("12 · 3.3 MB/s");

  // Switching episode inside Player stops the active torrent handle cleanly.
  await app.press("第02集");
  await app.waitUntil(() => stopped.length === 1);
  expect(stopped[0]).toEqual({ handleId: "h-direct-1", deleteFiles: false });

  // Open another direct-torrent Player and verify unmount stops the active torrent handle too.
  stopped.length = 0;
  const app2 = await open(HARNESS, {
    locale: "zh-CN",
    modules: { "ntv-torrent": torrentModule },
    host: {
      params: {
        mode: "direct-torrent",
        torrentHandle: {
          handleId: "h-direct-2",
          streamUrl: "http://127.0.0.1:18888/stream/h-direct-2",
          fileName: "ep1.mkv",
          fileSize: 100_000_000,
          mode: "embedded",
        },
      },
    },
  });
  await app2.waitFor("12 · 3.3 MB/s");
  await app2.host.send("popPlayer");
  await app2.waitFor("HOME_SCREEN");
  await app2.waitUntil(() => stopped.length === 1);
  expect(stopped[0]).toEqual({ handleId: "h-direct-2", deleteFiles: false });
});
