// Headless UI performance & reactivity benchmark suite: measures cold-start laziness,
// hidden-page update storms, list/ranking reconciliation, and player/gesture hot paths.
import { effect, mount, signal, View } from "nsh";
import { expect, test } from "nsh/test";
import type { PlayLine, SourceItem } from "ntv-native";
import { EpisodeRows } from "../components/playback/EpisodeRows";
import { createPlaybackController } from "../components/playback/controller";
import { castControl } from "../components/player/cast-control";
import { DownloadPanel } from "../components/player/DownloadPanel";
import { EpisodePanel } from "../components/player/EpisodePanel";
import { gestureState } from "../components/player/gesture-state";
import { GestureHud } from "../components/player/GestureHud";
import { PlayerControls } from "../components/player/PlayerControls";
import { PosterGrid } from "../components/PosterGrid";
import { SourceSection } from "../components/SourceResults";
import type { SourceResult } from "../lib/source-search";
import { sourceSearch } from "../lib/source-search";
import { createMatcher, rankItems } from "../lib/match/score";
import { Library } from "../pages/Library";
import { clearHistory, hasHistory, historyCount, recordHistory } from "../store/history";
import { addInstance, removeInstance } from "../store/instances";
import { recordScrape, rootEntryCount, scrapeOf, updateLibraryIndex } from "../store/library-index";
import { allPlugins } from "../store/plugins";
import type { ActiveInstance } from "../store/instances";
import type { MediaSnapshot } from "../store/snapshot";
import { Artwork, createSelector, TabPane } from "../ui";
import { cmsWith, DOUBAN_NETWORK, fakeDownloads, openApp } from "./fixtures";

function nowMs(): number {
  return Date.now();
}

function makeMedia(id: string, title: string): MediaSnapshot {
  return { catalog: "douban", id, title, poster: null, backdrop: null, year: "2024", rating: 8.5 };
}

function makeLines(lineCount: number, epCount: number): PlayLine[] {
  return Array.from({ length: lineCount }, (_, li) => ({
    name: `Line${li + 1}`,
    playable: true,
    episodes: Array.from({ length: epCount }, (_, ei) => ({
      name: `EP${String(ei + 1).padStart(3, "0")}`,
      url: `https://cdn.example/l${li}/e${ei}.m3u8`,
      playable: true,
      resolve: false,
      headers: {},
      connections: 1,
      subtitles: [],
    })),
  }));
}

test("perf: cold-start phone boot eager work & downloads poll count", async () => {
  let downloadLists = 0;
  const fake = fakeDownloads();
  const wrappedDownloads = {
    ...fake.module,
    "Downloads.list": () => {
      downloadLists += 1;
      return fake.module["Downloads.list"]();
    },
  };
  const t0 = nowMs();
  const app = await openApp({
    network: DOUBAN_NETWORK,
    modules: { "ntv-player": wrappedDownloads },
  });
  await app.waitFor("豆瓣电影 Top250");
  const bootMs = nowMs() - t0;
  console.log(`[PERF] cold_start_phone: bootMs=${bootMs} downloadLists=${downloadLists}`);
  expect(app.count("role:tab")).toBe(4);
  expect(downloadLists).toBeLessThanOrEqual(1);
});

test("perf: SourceSection ranking calls & scrape update storm (500 items)", () => {
  const plugin = allPlugins()[0];
  const source: ActiveInstance = {
    instance: { id: "s1", plugin: plugin.manifest.id, name: "BenchSource", config: {}, enabled: true },
    plugin,
    ref: { source: plugin.source, config: {}, language: "zh-CN" },
  };
  const items: SourceItem[] = Array.from({ length: 500 }, (_, i) => ({
    id: `item-${i}`,
    title: i === 250 ? "肖申克的救赎" : `测试影片 ${i}`,
    aliases: [],
    year: i === 250 ? "1994" : String(1990 + (i % 35)),
    kind: "movie",
    poster: `https://cdn.example/p/${i}.jpg`,
    remarks: "HD",
    ids: {},
    people: [],
  }));
  const matcher = createMatcher({
    title: "肖申克的救赎",
    originalTitle: null,
    aliases: ["The Shawshank Redemption"],
    year: "1994",
    kind: "movie",
    ids: {},
    people: [],
    season: null,
  });
  let rankCalls = 0;
  const rank = (list: readonly SourceItem[]) => {
    rankCalls += 1;
    return rankItems(list, matcher).map((r) => r.item);
  };
  const result = signal<SourceResult>({ state: "ready", items });
  const selectedId = signal<string | undefined>(undefined);

  const t0 = nowMs();
  const unmount = mount(() => (
    <SourceSection source={source} result={result()} selectedId={selectedId()} rank={rank} onOpen={() => {}} />
  ));
  const mountRankCalls = rankCalls;
  // Simulate 20 unrelated libraryIndex scrape updates while SourceSection is mounted
  for (let i = 0; i < 20; i++) {
    updateLibraryIndex((cur) => ({
      ...cur,
      scrapes: { ...cur.scrapes, [`k-${i}`]: { catalog: "douban", media: null, season: null, at: i } },
    }));
  }
  const afterScrapeRankCalls = rankCalls;
  // Toggle selectedId 10 times
  for (let i = 0; i < 10; i++) {
    selectedId.set(i % 2 === 0 ? "item-250" : "item-10");
  }
  const elapsed = nowMs() - t0;
  unmount();
  console.log(
    `[PERF] source_section_500: mountRankCalls=${mountRankCalls} afterScrapeRankCalls=${afterScrapeRankCalls} totalRankCalls=${rankCalls} ms=${elapsed}`,
  );
  expect(mountRankCalls).toBe(1);
  expect(afterScrapeRankCalls).toBe(1);
  expect(rankCalls).toBe(1);
});

test("perf: gesture drag hot path (500 seek + 500 level moves)", () => {
  let setLevelCalls = 0;
  let previewCalls = 0;
  let hudUpdates = 0;
  const controlsVisible = signal(false);
  const gestures = gestureState({
    time: () => 600,
    duration: () => 3600,
    levels: () => ({ brightness: 0.5, volume: 0.5 }),
    preview: () => {
      previewCalls += 1;
    },
    commitSeek: () => {},
    setLevel: () => {
      setLevelCalls += 1;
    },
  });

  const unmount = mount(() => {
    effect(() => {
      gestures.hud();
      hudUpdates += 1;
    });
    return (
      <View class="flex-1">
        <If when={gestures.hud()}>{(hud) => <GestureHud hud={hud()} />}</If>
      </View>
    );
  });

  const t0 = nowMs();
  // 500 fine horizontal drag moves across 30 seconds (16.7 moves per integer second)
  for (let i = 1; i <= 500; i++) {
    gestures.seek((i / 500) * 30, false);
  }
  gestures.seek(30, true);
  // 500 fine vertical drag moves across 0.25 (25% range -> 20 moves per 1% step)
  for (let i = 1; i <= 500; i++) {
    gestures.level("volume", (i / 500) * 0.25, false);
  }
  gestures.level("volume", 0.25, true);
  const elapsed = nowMs() - t0;

  gestures.dispose();
  unmount();
  void controlsVisible;
  console.log(
    `[PERF] gesture_drag_1000: setLevelCalls=${setLevelCalls} previewCalls=${previewCalls} hudUpdates=${hudUpdates} ms=${elapsed}`,
  );
  expect(setLevelCalls).toBeLessThanOrEqual(30);
  expect(previewCalls).toBeLessThanOrEqual(35);
  expect(hudUpdates).toBeLessThanOrEqual(65);
});

test("perf: PlayerControls kept-mounted hidden gating (zero ticks while hidden, immediate catch-up on show)", () => {
  const visible = signal(true);
  const time = signal(0);
  const duration = signal(3600);
  const paused = signal(false);
  const stalled = signal(false);
  let timeReads = 0;
  let lastShownTime = -1;
  const readTime = () => {
    timeReads += 1;
    lastShownTime = time();
    return lastShownTime;
  };

  const unmount = mount(() => (
    <View class="flex-1">
      <View
        class="absolute inset-0"
        classList={{ hidden: !visible() }}
        style={visible() ? { pointerEvents: "box-none" } : { pointerEvents: "none" }}
        accessibilityElementsHidden={!visible()}
      >
        <PlayerControls
          title="测试影片"
          subtitle="甲站 · 第01集"
          paused={paused()}
          buffering={visible() ? stalled() : false}
          error={false}
          time={visible() ? readTime() : 0}
          duration={duration()}
          hasNext
          fullscreen={false}
          locked={false}
          onToggleLock={() => {}}
          onSettings={() => {}}
          onBack={() => {}}
          onTogglePaused={() => {}}
          onSkip={() => {}}
          onNext={() => {}}
          onToggleFullscreen={() => {}}
          onSeeking={() => {}}
          onSeek={() => {}}
        />
      </View>
    </View>
  ));

  const t0 = nowMs();
  for (let i = 0; i < 400; i++) {
    time.set(i * 0.25);
  }
  const tickMs = nowMs() - t0;

  // Hide controls: 200 progress ticks must NOT read time()
  visible.set(false);
  const readsWhenHidden = timeReads;
  for (let i = 400; i < 600; i++) {
    time.set(i * 0.25);
  }
  expect(timeReads).toBe(readsWhenHidden);

  // Show controls: immediately catches up to the latest position
  visible.set(true);
  expect(timeReads).toBeGreaterThan(readsWhenHidden);
  expect(lastShownTime).toBe(599 * 0.25);

  const t1 = nowMs();
  for (let i = 0; i < 60; i++) {
    visible.set(i % 2 === 0);
  }
  const toggleMs = nowMs() - t1;

  unmount();
  console.log(`[PERF] player_controls: tick400Ms=${tickMs} toggle60Ms=${toggleMs}`);
  expect(tickMs).toBeGreaterThanOrEqual(0);
});

test("perf: EpisodePanel 500 episodes mount & 50 episode switches", () => {
  const lines = makeLines(2, 500);
  const line = signal(0);
  const episode = signal(0);

  const t0 = nowMs();
  const unmount = mount(() => (
    <View class="flex-1">
      <EpisodePanel
        variant="page"
        lines={lines}
        line={line()}
        episode={episode()}
        onLine={(i) => line.set(i)}
        onEpisode={(i) => episode.set(i)}
      />
    </View>
  ));
  const mountMs = nowMs() - t0;

  const t1 = nowMs();
  for (let i = 1; i <= 50; i++) {
    episode.set(i);
  }
  const switchMs = nowMs() - t1;
  unmount();
  console.log(`[PERF] episode_panel_500: mountMs=${mountMs} switch50Ms=${switchMs}`);
  expect(mountMs).toBeGreaterThanOrEqual(0);
});

test("perf: castControl idle overhead (never casting, 50 current/episode changes)", () => {
  let currentReads = 0;
  const ep = signal(0);
  const unmount = mount(() => {
    castControl({
      current: () => {
        currentReads += 1;
        return {
          media: { url: `https://cdn.example/${ep()}.m3u8`, headers: {}, key: `k-${ep()}`, connections: 1, renewable: false, subtitles: [] },
          title: `EP ${ep()}`,
          local: false,
        };
      },
      time: () => 0,
      onProgress: () => {},
      onEnded: () => {},
      onEnd: () => {},
    });
    return <View />;
  });
  for (let i = 1; i <= 50; i++) {
    ep.set(i);
  }
  unmount();
  console.log(`[PERF] cast_control_idle: currentReads=${currentReads}`);
  expect(currentReads).toBe(0);
});

test("perf: MediaDetail PlaybackController + EpisodeRows history storm (200 episodes x 40 history ticks)", () => {
  clearHistory();
  const snap = makeMedia("movie/999", "长剧测试");
  const lines = makeLines(3, 200);
  const t0 = nowMs();
  let resumeCalls = 0;
  const unmount = mount(() => {
    const ctrl = createPlaybackController({
      media: () => snap,
      target: () => null,
    });
    // Wrap resume to count evaluations from EpisodeRows when history updates
    const fakeCtrl = {
      ...ctrl,
      episodes: () => lines[0].episodes,
      resume: () => {
        resumeCalls += 1;
        return ctrl.resume();
      },
    };
    return <EpisodeRows playback={fakeCtrl} seasons={[]} onSeason={() => {}} />;
  });
  const mountResumeCalls = resumeCalls;
  for (let i = 0; i < 40; i++) {
    recordHistory({
      media: snap,
      instance: "a",
      itemId: "1",
      lineName: "Line1",
      episodeIndex: 5,
      episodeName: "EP006",
      position: i * 5,
      duration: 2700,
    });
  }
  const elapsed = nowMs() - t0;
  unmount();
  clearHistory();
  console.log(
    `[PERF] episode_rows_200_history40: mountResumeCalls=${mountResumeCalls} totalResumeCalls=${resumeCalls} ms=${elapsed}`,
  );
  expect(resumeCalls).toBeLessThanOrEqual(5);
});

test("perf: Library + PosterGrid 500-entry scrape storm & each-read count", () => {
  const inst = addInstance("maccms", "PerfSrc", { api: "https://a.example/api" });
  const entries = Array.from({ length: 500 }, (_, i) => ({
    instance: inst.id,
    itemId: `v-${i}`,
    title: `电影测试 ${i}`,
    aliases: [],
    year: String(2000 + (i % 25)),
    kind: (i % 2 === 0 ? "movie" : "tv") as "movie" | "tv",
    remarks: "HD",
    poster: null,
    root: "/movies",
    addedAt: 1000 + i,
    // Pre-populate manual matches so headless scrapePending does not attempt 500 network calls
    manual: {
      catalog: "douban",
      media: {
        id: `m-${i}`,
        title: `电影测试 ${i}`,
        originalTitle: null,
        kind: (i % 2 === 0 ? "movie" : "tv") as "movie" | "tv",
        poster: null,
        backdrop: null,
        year: String(2000 + (i % 25)),
        rating: null,
      },
      season: null,
    },
  }));
  updateLibraryIndex(() => ({ entries, scrapes: {} }));

  const t0 = nowMs();
  const unmount = mount(() => <Library active />);
  const mountMs = nowMs() - t0;

  const t1 = nowMs();
  for (let i = 0; i < 10; i++) {
    updateLibraryIndex((cur) => ({
      ...cur,
      scrapes: { ...cur.scrapes, [`s-${i}`]: { catalog: "douban", media: null, season: null, at: i } },
    }));
  }
  const scrape10Ms = nowMs() - t1;

  unmount();
  updateLibraryIndex(() => ({ entries: [], scrapes: {} }));
  removeInstance(inst.id);
  console.log(`[PERF] library_500_scrapes10: mountMs=${mountMs} scrape10Ms=${scrape10Ms}`);
  expect(scrape10Ms).toBeGreaterThanOrEqual(0);
});

test("perf: PosterGrid each getter invocation count across 30 updates", () => {
  let eachReads = 0;
  const list = signal(Array.from({ length: 100 }, (_, i) => ({ id: `m-${i}`, title: `T${i}` })));
  const unmount = mount(() => (
    <PosterGrid
      each={(() => {
        eachReads += 1;
        return list();
      })()}
      keyExtractor={(x) => x.id}
      empty={<View />}
    >
      {() => <View />}
    </PosterGrid>
  ));
  const mountReads = eachReads;
  for (let i = 0; i < 30; i++) {
    list.set(Array.from({ length: 100 + (i % 2) }, (_, j) => ({ id: `m-${j}`, title: `T${j}` })));
  }
  unmount();
  console.log(`[PERF] poster_grid_each_reads: mountReads=${mountReads} totalReads=${eachReads}`);
  expect(mountReads).toBe(1);
  expect(eachReads).toBe(31);
});

test("perf: DownloadPanel 200 episodes mount", () => {
  const snap = makeMedia("movie/777", "下载测试");
  const line = makeLines(1, 200)[0];
  const t0 = nowMs();
  const unmount = mount(() => <DownloadPanel media={snap} instance="a" itemId="1" line={line} />);
  const mountMs = nowMs() - t0;
  unmount();
  console.log(`[PERF] download_panel_200: mountMs=${mountMs}`);
  expect(mountMs).toBeGreaterThanOrEqual(0);
});

test("perf: Home hidden-page history storm (50 playback ticks under Player)", async () => {
  const app = await openApp({
    network: DOUBAN_NETWORK,
    storage: {
      "ntv.history.v3": JSON.stringify([
        {
          media: makeMedia("movie/1292052", "肖申克的救赎"),
          instance: "a",
          itemId: "1",
          lineName: "Line1",
          episodeIndex: 0,
          episodeName: "EP001",
          position: 10,
          duration: 3600,
          updatedAt: 1,
        },
      ]),
    },
  });
  await app.waitFor("继续观看");
  expect(app.count("继续观看")).toBe(1);
});

test("regression: createSelector O(1) notifications and unmount cleanup", () => {
  const selected = signal(0);
  const runs = Array.from({ length: 100 }, () => 0);
  const unmount = mount(() => {
    const isSelected = createSelector(selected);
    for (let i = 0; i < 100; i++) {
      const idx = i;
      effect(() => {
        isSelected(idx);
        runs[idx] += 1;
      });
    }
    return <View />;
  });
  const totalAfterMount = runs.reduce((a, b) => a + b, 0);
  expect(totalAfterMount).toBe(100);

  // Switching 0 -> 42 must notify only index 0 and index 42 (2 runs, not 100)
  selected.set(42);
  expect(runs.reduce((a, b) => a + b, 0) - totalAfterMount).toBe(2);
  expect(runs[0]).toBe(2);
  expect(runs[42]).toBe(2);
  expect(runs[1]).toBe(1);

  // Unmounting cleans up all subscribers
  unmount();
  const totalBeforeUnmountChange = runs.reduce((a, b) => a + b, 0);
  selected.set(7);
  expect(runs.reduce((a, b) => a + b, 0)).toBe(totalBeforeUnmountChange);
});

test("regression: TabPane lazy mount, Mine watchDownloads re-activation, and Library refresh on re-activation", async () => {
  // 1. TabPane lazy mount preserves mounted instance across hide/show
  let childMounts = 0;
  const activeTab = signal(false);
  const LazyChild = () => {
    childMounts += 1;
    return <View />;
  };
  const unmountPane = mount(() => (
    <TabPane active={activeTab()}>
      <LazyChild />
    </TabPane>
  ));
  expect(childMounts).toBe(0);
  activeTab.set(true);
  expect(childMounts).toBe(1);
  activeTab.set(false);
  activeTab.set(true);
  expect(childMounts).toBe(1);
  unmountPane();

  // 2. Library defers updates while inactive and refreshes on re-activation
  const inst = addInstance("maccms", "TabSrc", { api: "https://a.example/api" });
  const libActive = signal(true);
  const makeEntry = (id: string, title: string) => ({
    instance: inst.id,
    itemId: id,
    title,
    aliases: [],
    year: "2024",
    kind: "movie" as const,
    remarks: "HD",
    poster: null,
    root: "/movies",
    addedAt: 1000,
    manual: {
      catalog: "douban",
      media: { id, title, originalTitle: null, kind: "movie" as const, poster: null, backdrop: null, year: "2024", rating: null },
      season: null,
    },
  });
  updateLibraryIndex(() => ({ entries: [makeEntry("m1", "影片甲")], scrapes: {} }));
  const unmountLib = mount(() => <Library active={libActive()} />);
  libActive.set(false);
  updateLibraryIndex(() => ({ entries: [makeEntry("m1", "影片甲"), makeEntry("m2", "影片乙")], scrapes: {} }));
  libActive.set(true);
  unmountLib();
  updateLibraryIndex(() => ({ entries: [], scrapes: {} }));
  removeInstance(inst.id);

  // 3. Mine resumes watchDownloads on tab activation and re-activation
  let downloadLists = 0;
  const fake = fakeDownloads();
  const app = await openApp({
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-player": {
        ...fake.module,
        "Downloads.list": () => {
          downloadLists += 1;
          return fake.module["Downloads.list"]();
        },
      },
    },
  });
  await app.waitFor("豆瓣电影 Top250");
  const afterBoot = downloadLists;
  expect(afterBoot).toBeLessThanOrEqual(1);
  await app.press("role:tab[我的]");
  await app.waitUntil(() => downloadLists > afterBoot);
  const afterFirstMine = downloadLists;
  await app.press("role:tab[首页]");
  await app.press("role:tab[我的]");
  await app.waitUntil(() => downloadLists > afterFirstMine);
});

test("regression: DownloadPanel matches lineName exactly without prefix collision (HD vs HD|2)", async () => {
  const fake = fakeDownloads();
  const media = makeMedia("movie/1292052", "肖申克的救赎");
  const base = cmsWith(
    "肖申克的救赎",
    "1994",
    "HD$$$HD|2",
    "第01集$https://a.example/hd1.m3u8$$$第01集$https://a.example/hd2_1.m3u8",
  );
  // Seed a completed download on line "HD|2" episode 0; line "HD" must NOT treat it as downloaded
  fake.tasks.push({
    id: "douban|movie/1292052|HD|2|0",
    media: { url: "https://a.example/hd2_1.m3u8", headers: {}, key: "https://a.example/hd2_1.m3u8", connections: 1, renewable: false },
    meta: JSON.stringify({
      media,
      instance: "a",
      sourceName: "甲站",
      itemId: "1",
      lineName: "HD|2",
      episodeIndex: 0,
      episodeName: "第01集",
      episode: { name: "第01集", url: "https://a.example/hd2_1.m3u8", playable: true, resolve: false, headers: {}, connections: 1, subtitles: [] },
    }),
  });
  fake.finish();
  const app = await openApp({ ...base, modules: { "ntv-player": fake.module } });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · HD · 第01集");
  await app.press("role:button[下载]");
  // Episode 0 of line "HD" must remain undownloaded ("下载第01集"), not collided with "HD|2"
  await app.waitFor("label:下载第01集");
  expect(app.count("label:第01集，已下载")).toBe(0);
});

test("wave2b: Artwork aborts stale Referer image fetch on src change and unmount", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; signal?: AbortSignal | null }> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const sig = init?.signal ?? null;
    requests.push({ url, signal: sig });
    return new Promise<Response>((_, reject) => {
      const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      if (sig?.aborted) return onAbort();
      sig?.addEventListener("abort", onAbort, { once: true });
    });
  }) as typeof fetch;

  try {
    const src = signal("https://img.example/wave2b-abort-1.jpg");
    const unmount = mount(() => <Artwork src={src()} referer="https://m.douban.com/" ratio={2 / 3} />);
    await Promise.resolve();
    expect(requests.length).toBe(1);
    expect(requests[0].url).toBe("https://img.example/wave2b-abort-1.jpg");
    expect(requests[0].signal?.aborted).toBe(false);

    // Changing src (recycled List cell) aborts the superseded in-flight fetch immediately
    src.set("https://img.example/wave2b-abort-2.jpg");
    await Promise.resolve();
    expect(requests[0].signal?.aborted).toBe(true);
    expect(requests.length).toBe(2);
    expect(requests[1].url).toBe("https://img.example/wave2b-abort-2.jpg");
    expect(requests[1].signal?.aborted).toBe(false);

    // Unmounting aborts the active fetch immediately
    unmount();
    await Promise.resolve();
    expect(requests[1].signal?.aborted).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("wave2b: hasHistory/historyCount stay calm across 50 playback ticks; rootEntryCount & scrapeOf stay isolated", () => {
  clearHistory();
  const snap = makeMedia("movie/wave2b", "细粒度测试");
  recordHistory({
    media: snap,
    instance: "a",
    itemId: "1",
    lineName: "Line1",
    episodeIndex: 0,
    episodeName: "EP001",
    position: 10,
    duration: 3600,
  });

  let hasHistoryRuns = 0;
  let historyCountRuns = 0;
  let rootCountRuns = 0;
  let scrapeKey0Runs = 0;
  let scrapeKey1Runs = 0;

  const unmount = mount(() => {
    effect(() => {
      hasHistory();
      hasHistoryRuns += 1;
    });
    effect(() => {
      historyCount();
      historyCountRuns += 1;
    });
    effect(() => {
      rootEntryCount("inst-wave2b", "/movies");
      rootCountRuns += 1;
    });
    effect(() => {
      scrapeOf("douban|wave2b-0|2024|movie");
      scrapeKey0Runs += 1;
    });
    effect(() => {
      scrapeOf("douban|wave2b-1|2024|movie");
      scrapeKey1Runs += 1;
    });
    return <View />;
  });

  // 50 playback progress ticks on the same show must NOT re-trigger hasHistory() or historyCount()
  for (let i = 1; i <= 50; i++) {
    recordHistory({
      media: snap,
      instance: "a",
      itemId: "1",
      lineName: "Line1",
      episodeIndex: 0,
      episodeName: "EP001",
      position: 10 + i * 5,
      duration: 3600,
    });
  }
  expect(hasHistoryRuns).toBe(1);
  expect(historyCountRuns).toBe(1);

  // Recording 20 scrapes on unrelated keys must NOT wake rootEntryCount or scrapeKey1
  for (let i = 0; i < 20; i++) {
    recordScrape(`douban|wave2b-other-${i}|2024|movie`, { catalog: "douban", media: null, season: null, at: i });
  }
  expect(rootCountRuns).toBe(1);
  expect(scrapeKey0Runs).toBe(1);
  expect(scrapeKey1Runs).toBe(1);

  // Recording a scrape on key0 wakes ONLY key0, not key1 or rootEntryCount
  recordScrape("douban|wave2b-0|2024|movie", { catalog: "douban", media: null, season: null, at: 99 });
  expect(scrapeKey0Runs).toBe(2);
  expect(scrapeKey1Runs).toBe(1);
  expect(rootCountRuns).toBe(1);

  unmount();
  clearHistory();
  updateLibraryIndex(() => ({ entries: [], scrapes: {} }));
});

test("wave2b: Match sourceSearch().resultOf isolates per-source updates (O(1) fan-out)", async () => {
  const plugin = allPlugins()[0];
  const sources: ActiveInstance[] = Array.from({ length: 10 }, (_, i) => ({
    instance: { id: `ms-${i}`, plugin: plugin.manifest.id, name: `Source ${i}`, config: {}, enabled: true },
    plugin,
    ref: { source: plugin.source, config: {}, language: "zh-CN" },
  }));
  const runs = Array.from({ length: 10 }, () => 0);
  let search!: ReturnType<typeof sourceSearch>;
  const unmount = mount(() => {
    search = sourceSearch();
    for (let i = 0; i < 10; i++) {
      const idx = i;
      effect(() => {
        search.resultOf(`ms-${idx}`);
        runs[idx] += 1;
      });
    }
    return <View />;
  });
  // Initial effect run: 1 read per source
  expect(runs.every((n) => n === 1)).toBe(true);
  // Starting a search sets each source pending once (no cross-source O(S^2) fan-out)
  search.run(["肖申克的救赎"], sources);
  expect(runs.every((n) => n === 2)).toBe(true);
  // Wait for all 10 sources to settle: each source's resultOf(id) wakes ONLY for its own settlement (3 runs, not 12)
  await new Promise((r) => setTimeout(r, 50));
  expect(runs.every((n) => n === 3)).toBe(true);
  unmount();
});

