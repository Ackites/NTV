// Flow tests (phone form): playback page (lines, fullscreen, lock, keyboard, gestures, settings), downloads and casting.
import { mount, signal, View } from "nsh";
import { expect, test } from "nsh/test";
import { castControl, castSubtitleLabel, defaultCastSubtitleIndex, isCastableSubtitle, mergeExternalSubtitles } from "../components/player/cast-control";
import { cmsWith, DOUBAN_NETWORK, fakeDownloads, makePlugin, openApp, openShawshank, playShawshank, RESOLVER_PLUGIN, sharedOnly, subscribed } from "./fixtures";

test("播放页：切换线路时尽量停在同一集，集数不够时落到最后一集", async () => {
  const app = await openApp(
    cmsWith(
      "肖申克的救赎",
      "1994",
      "线路A$$$线路B",
      "第01集$https://a.example/a1.m3u8#第02集$https://a.example/a2.m3u8$$$第01集$https://a.example/b1.m3u8",
    ),
  );
  await playShawshank(app, "甲站 · 线路A · 第01集");
  await app.press("第02集");
  await app.waitFor("甲站 · 线路A · 第02集");
  await app.press("线路B");
  await app.waitFor("甲站 · 线路B · 第01集");
  await app.press("线路A");
  await app.waitFor("甲站 · 线路A · 第01集");
});

test("播放设置：倍速、画面比例与解码模式全局记住；没有时长时不能设片头片尾", async () => {
  const app = await openApp(cmsWith("肖申克的救赎", "1994"));
  await playShawshank(app);
  await app.press("role:button[播放设置]");
  await app.waitFor("倍速");
  await app.waitFor("解码");
  await app.waitFor("跳过片头");
  expect(app.accessibility("role:button[自动]")?.selected).toBe(true);
  expect(app.accessibility("role:button[跳过片头设为当前位置]")?.disabled).toBe(true);
  expect(app.accessibility("role:button[跳过片尾设为当前位置]")?.disabled).toBe(true);
  await app.press("1.5×");
  await app.press("填充");
  await app.press("软解");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").decoderMode === "software");
  expect(JSON.parse(app.storage()["ntv.player.v1"])).toMatchObject({
    rate: 1.5,
    resizeMode: "fill",
    decoderMode: "software",
  });
  expect(app.accessibility("role:button[软解]")?.selected).toBe(true);
  await app.press("role:button[自动]");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").decoderMode === "auto");
});

test("the player in English: the play button, the settings panel and its labels", async () => {
  const app = await openApp({ ...cmsWith("肖申克的救赎", "1994"), locale: "en-US" });
  await openShawshank(app);
  await app.press("role:button[Play]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[Playback settings]");
  await app.waitFor("Speed");
  await app.waitFor("Decoder");
  await app.waitFor("Skip the intro");
  expect(app.accessibility("role:button[Skip the intro: set to the current position]")?.disabled).toBe(true);
  await app.press("Fill");
  await app.press("Software");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").decoderMode === "software");
  expect(JSON.parse(app.storage()["ntv.player.v1"]).resizeMode).toBe("fill");
});

test("播放页：全屏时锁屏，控制层只剩解锁钮，解锁后恢复", async () => {
  const app = await openApp(cmsWith("肖申克的救赎", "1994"));
  await playShawshank(app);
  expect(app.count("role:button[锁屏]")).toBe(0);
  await app.press("role:button[全屏]");
  await app.press("role:button[锁屏]");
  await app.waitFor("role:button[解锁]");
  expect(app.count("role:button[播放设置]")).toBe(0);
  expect(app.count("role:button[返回]")).toBe(0);
  await app.press("role:button[解锁]");
  await app.waitFor("role:button[播放设置]");
});

test("播放页：实体键盘 F 切换全屏；面板开着时不响应", async () => {
  const app = await openApp(cmsWith("肖申克的救赎", "1994"));
  await playShawshank(app);
  await app.keyboard.press("f");
  await app.waitFor("role:button[退出全屏]");
  await app.keyboard.press("f");
  await app.waitFor("role:button[全屏]");
  await app.press("role:button[播放设置]");
  await app.waitFor("倍速");
  await app.keyboard.press("f");
  expect(app.count("role:button[退出全屏]")).toBe(0);
  await app.back();
  await app.waitUntil(() => app.count("倍速") === 0);
  await app.keyboard.press("f");
  await app.waitFor("role:button[退出全屏]");
});

test("播放设置：清晰度与字幕样式的偏好读得回来，写得不对的回到默认", async () => {
  const base = cmsWith("肖申克的救赎", "1994");
  const read = async (saved: Record<string, unknown>) => {
    const app = await openApp({ ...base, storage: { ...base.storage, "ntv.player.v1": JSON.stringify(saved) } });
    await playShawshank(app);
    await app.press("role:button[播放设置]");
    await app.press("1.5×");
    return JSON.parse(app.storage()["ntv.player.v1"]);
  };
  expect(await read({ quality: 720, decoderMode: "software", subtitleSize: "large", subtitleBox: true })).toMatchObject({
    quality: 720,
    decoderMode: "software",
    subtitleSize: "large",
    subtitleBox: true,
  });
  expect(await read({ quality: "best", decoderMode: "hardware", subtitleSize: "huge", subtitleBox: "yes" })).toMatchObject({
    quality: "auto",
    decoderMode: "auto",
    subtitleSize: "normal",
    subtitleBox: false,
  });
  expect((await read({ quality: 720.5 })).quality).toBe("auto");
});

test("播放设置：片头片尾按影视记住，损坏的数据被丢弃", async () => {
  const base = cmsWith("肖申克的救赎", "1994");
  const prefs = {
    "ntv.player.v1": JSON.stringify({
      rate: 9,
      resizeMode: "奇怪",
      skips: { "douban|movie/1292052": { intro: 90, outro: 0 }, "douban|movie/2": { intro: -1, outro: "x" } },
    }),
  };
  const app = await openApp({ ...base, storage: { ...base.storage, ...prefs } });
  await playShawshank(app);
  await app.press("role:button[播放设置]");
  await app.waitFor("01:30");
  expect(app.accessibility("role:button[1×]")?.selected).toBe(true);
  await app.press("role:button[清除跳过片头]");
  await app.waitUntil(() => !(JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").skips ?? {})["douban|movie/1292052"]);
});

test("播放页：右半屏上滑调音量，滑动中显示音量提示", async () => {
  const app = await openApp(cmsWith("肖申克的救赎", "1994"));
  await playShawshank(app);
  await app.dragAndHold("label:播放画面", { x: 0, y: -80 });
  const labels = (n: { label?: string | null; children?: unknown[] } | null): string[] =>
    n ? [n.label ?? "", ...((n.children ?? []) as never[]).flatMap(labels)] : [];
  await app.waitUntil(() => labels(app.accessibility()).some((l) => l.startsWith("音量 ")));
  await app.drop();
});

test("下载：播放页加入下载，下载页按影视分组，下载完离线播放", async () => {
  const fake = fakeDownloads();
  const app = await openApp({ ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": fake.module } });
  await playShawshank(app);
  await app.press("role:button[下载]");
  await app.waitFor("label:下载第02集");
  await app.press("label:下载第02集");
  await app.waitFor("label:第02集，45%");
  expect(fake.tasks[0].media.url).toBe("https://a.example/2.m3u8");
  expect(JSON.parse(fake.tasks[0].meta)).toMatchObject({ lineName: "线路A", episodeIndex: 1, episodeName: "第02集", instance: "a" });
  await app.back();
  await app.back();
  await app.back();
  await app.waitFor("role:tab[我的]");
  await app.press("role:tab[我的]");
  await app.waitFor("0 集 · 下载中 1");
  await app.press("下载");
  await app.waitFor("下载中 1");
  fake.finish();
  await app.waitFor("已下载 1 集", { timeout: 8000 });
  await openShawshank(app);
  await app.waitFor("300 MB");
  await app.press("第02集");
  await app.waitFor("甲站 · 第02集");
  expect(app.count("第01集")).toBe(0);
});

test("下载：读不了的旧下载连同数据删掉；播放源删了以后，分组标题与离线播放仍写下载时的播放源名", async () => {
  const fake = fakeDownloads();
  const media = { url: "https://a.example/old.m3u8", headers: {}, key: "https://a.example/old.m3u8", connections: 1, renewable: false };
  fake.tasks.push({ id: "old", media, meta: JSON.stringify({ instance: "a", itemId: "1", lineName: "线路A", episodeIndex: 0, episodeName: "第01集" }) });
  const app = await openApp({ ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": fake.module } });
  await app.waitUntil(() => !fake.tasks.some((t) => t.id === "old"));
  await playShawshank(app);
  await app.press("role:button[下载]");
  await app.press("label:下载第02集");
  await app.waitUntil(() => fake.tasks.length === 1);
  expect(JSON.parse(fake.tasks[0].meta)).toMatchObject({ instance: "a", sourceName: "甲站", episode: { name: "第02集" } });
  fake.finish();

  const storage = { ...app.storage() };
  delete storage["ntv.instances.v1"];
  const again = await openApp({ storage, network: cmsWith("肖申克的救赎", "1994").network, modules: { "ntv-player": fake.module } });
  await again.press("role:tab[我的]");
  await again.press("下载");
  await openShawshank(again);
  await again.waitFor("甲站");
  await again.press("第02集");
  await again.waitFor("甲站 · 第02集");
});

test("下载：详情页点下载先查找播放源，找到后弹出下载面板", async () => {
  const fake = fakeDownloads();
  const app = await openApp({ ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": fake.module } });
  await openShawshank(app);
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  await app.press("role:button[下载]");
  await app.waitFor("label:下载第01集");
  await app.press("role:button[全部下载]");
  await app.waitUntil(() => fake.tasks.length === 2);
  expect(fake.tasks.map((t) => t.media.url)).toEqual(["https://a.example/1.m3u8", "https://a.example/2.m3u8"]);
  await app.back();
  await app.waitFor("label:更换播放源，当前：甲站 · 线路A");
});

const IDLE_CAST = {
  state: "idle",
  device: "",
  deviceName: "",
  position: 0,
  duration: 0,
  volume: -1,
  speed: 1,
  supportedSpeeds: [1],
  subtitle: -1,
  error: null,
};

test("投屏：搜到电视后投放当前这一集，电视的进度记进历史，结束后回到手机", async () => {
  const started: { device: string; media: { url: string; key: string }; start: number; local: boolean }[] = [];
  let stopped = 0;
  const cast = {
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅的电视" }], error: null }),
    "Cast.start": (r: (typeof started)[number]) => {
      started.push(r);
    },
    "Cast.status": () =>
      started.length > stopped
        ? {
            state: "playing",
            device: "uuid:tv",
            deviceName: "客厅的电视",
            position: 600,
            duration: 2700,
            volume: 30,
            speed: 1,
            supportedSpeeds: [1],
            subtitle: -1,
            error: null,
          }
        : IDLE_CAST,
    "Cast.stop": () => {
      stopped += 1;
    },
    "Cast.play": () => {},
    "Cast.pause": () => {},
    "Cast.seek": () => {},
    "Cast.volume": () => {},
    "Cast.setSpeed": () => {},
    "Cast.setSubtitle": () => {},
  };
  const app = await openApp({ ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": cast } });
  await playShawshank(app);
  await app.press("role:button[投屏]");
  await app.press("客厅的电视");
  await app.waitFor("客厅的电视 · 播放中");
  expect(started[0]).toMatchObject({ device: "uuid:tv", media: { url: "https://a.example/1.m3u8", key: "https://a.example/1.m3u8" }, local: false });
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.history.v3"] ?? "[]")[0]?.position === 600);
  await app.press("第02集");
  await app.waitUntil(() => started.length === 2);
  expect(started[1]).toMatchObject({ media: { url: "https://a.example/2.m3u8" }, start: 0 });
  await app.press("role:button[结束投屏]");
  await app.waitUntil(() => app.count("role:button[结束投屏]") === 0);
  expect(stopped).toBe(1);
});

test("投屏：这一集投不了时投屏层写明原因，结束投屏后回到手机", async () => {
  const cast = {
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅的电视" }], error: null }),
    "Cast.start": () => {
      throw new Error("蓝光原盘镜像（ISO）不能投屏：电视不认 ISO");
    },
    "Cast.status": () => IDLE_CAST,
    "Cast.stop": () => {},
    "Cast.setSpeed": () => {},
    "Cast.setSubtitle": () => {},
  };
  const app = await openApp({ ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": cast } });
  await playShawshank(app);
  await app.press("role:button[投屏]");
  await app.press("客厅的电视");
  await app.waitFor("蓝光原盘镜像（ISO）不能投屏：电视不认 ISO");
  await app.waitFor("客厅的电视 · 出错");
  await app.press("role:button[结束投屏]");
  await app.waitUntil(() => app.count("role:button[结束投屏]") === 0);
});

test("投屏：离线播放非首集下载时标记 local 为 true，且多集稀疏下载不发生索引错位", async () => {
  const fake = fakeDownloads();
  const started: { device: string; media: { url: string; key: string }; start: number; local: boolean }[] = [];
  const cast = {
    ...fake.module,
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅的电视" }], error: null }),
    "Cast.start": (r: (typeof started)[number]) => {
      started.push(r);
    },
    "Cast.status": () =>
      started.length > 0
        ? {
            state: "playing",
            device: "uuid:tv",
            deviceName: "客厅的电视",
            position: 10,
            duration: 2700,
            volume: 30,
            speed: 1,
            supportedSpeeds: [1],
            subtitle: -1,
            error: null,
          }
        : IDLE_CAST,
    "Cast.stop": () => {},
    "Cast.play": () => {},
    "Cast.pause": () => {},
    "Cast.seek": () => {},
    "Cast.volume": () => {},
    "Cast.setSpeed": () => {},
    "Cast.setSubtitle": () => {},
  };
  const base = cmsWith(
    "肖申克的救赎",
    "1994",
    "线路A",
    "第01集$https://a.example/1.m3u8#第02集$https://a.example/2.m3u8#第03集$https://a.example/3.m3u8",
  );
  const app = await openApp({ ...base, modules: { "ntv-player": cast } });
  await playShawshank(app);
  await app.press("role:button[下载]");
  await app.press("label:下载第02集");
  await app.press("label:下载第03集");
  await app.waitUntil(() => fake.tasks.length === 2);
  fake.finish();
  await app.back();
  await app.back();
  await app.back();
  await app.press("role:tab[我的]");
  await app.press("下载");
  await app.waitFor("已下载 2 集", { timeout: 8000 });
  await openShawshank(app);
  await app.press("第02集");
  await app.waitFor("甲站 · 第02集");

  // Opening the download panel during offline playback still recognizes Episode 2 as downloaded.
  await app.press("role:button[下载]");
  await app.waitFor("label:第02集，已下载");
  await app.back();

  // Casting Episode 2 (dense offline index 0, original index 1) sets local: true.
  await app.press("role:button[投屏]");
  await app.press("客厅的电视");
  await app.waitFor("客厅的电视 · 播放中");
  expect(started[0]).toMatchObject({
    device: "uuid:tv",
    media: { url: "https://a.example/2.m3u8", key: "https://a.example/2.m3u8" },
    local: true,
  });

  // Switching to Episode 3 (dense offline index 1, colliding with Episode 2's original index 1) casts Episode 3 with local: true.
  await app.press("第03集");
  await app.waitUntil(() => started.length === 2);
  expect(started[1]).toMatchObject({
    device: "uuid:tv",
    media: { url: "https://a.example/3.m3u8", key: "https://a.example/3.m3u8" },
    local: true,
  });
});

test("投屏：已下载的解析 HLS 片源从详情页播放与投屏时直接命中下载时的地址", async () => {
  const fake = fakeDownloads();
  const started: { device: string; media: { url: string; key: string; renewable: boolean }; local: boolean }[] = [];
  let resolveCalls = 0;
  const base = cmsWith("肖申克的救赎", "1994");
  const storage = subscribed(RESOLVER_PLUGIN, base.storage);
  const network = {
    ...base.network,
    "https://a.example/api.php/provide/vod/*": sharedOnly("第01集$https://v.share.example/share/1"),
    "POST https://api.share.example/parse": () => {
      resolveCalls += 1;
      return { body: { m3u8: `https://cdn.example/signed-${resolveCalls}.m3u8` } };
    },
  };
  const cast = {
    ...fake.module,
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅的电视" }], error: null }),
    "Cast.start": (r: (typeof started)[number]) => {
      started.push(r);
    },
    "Cast.status": () =>
      started.length > 0
        ? {
            state: "playing",
            device: "uuid:tv",
            deviceName: "客厅的电视",
            position: 10,
            duration: 2700,
            volume: 30,
            speed: 1,
            supportedSpeeds: [1],
            subtitle: -1,
            error: null,
          }
        : IDLE_CAST,
    "Cast.stop": () => {},
    "Cast.setSpeed": () => {},
    "Cast.setSubtitle": () => {},
  };
  const app = await openApp({ storage, network, modules: { "ntv-player": cast } });
  await openShawshank(app);
  await app.press("role:button[下载]");
  await app.waitFor("label:下载第01集");
  await app.press("label:下载第01集");
  await app.waitUntil(() => fake.tasks.length === 1);
  expect(fake.tasks[0].media.url).toBe("https://cdn.example/signed-1.m3u8");
  expect(resolveCalls).toBe(1);
  fake.finish();
  await app.waitFor("label:第01集，已下载", { timeout: 8000 });
  await app.back();

  // Playing from the online detail page prefers the completed HLS download's cached URL without re-resolving.
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[投屏]");
  await app.press("客厅的电视");
  await app.waitFor("客厅的电视 · 播放中");
  expect(resolveCalls).toBe(1);
  expect(started[0]).toMatchObject({
    device: "uuid:tv",
    media: {
      url: "https://cdn.example/signed-1.m3u8",
      key: "https://v.share.example/share/1",
      renewable: false,
    },
    local: true,
  });
});

test("投屏：网盘外挂字幕自动带上，投屏设置可切换字幕与电视支持倍速，隐藏本地设置项，全屏可切选集", async () => {
  const quarkLike = makePlugin({
    id: "quark-mock",
    name: "夸克测试",
    provides: "source",
    hosts: "*",
    body: [
      "export const source = {",
      '  search(keyword) { return { items: [{ id: "q1", title: keyword, year: "1994" }], hasMore: false }; },',
      "  detail(id) {",
      "    return {",
      '      id, title: "肖申克的救赎", lines: [{',
      '        name: "原画",',
      '        episodes: [',
      '          { name: "第01集", url: "fid:ep1", key: "fid:ep1", resolve: true },',
      '          { name: "第02集", url: "fid:ep2", key: "fid:ep2", resolve: true },',
      "        ],",
      "      }],",
      "    };",
      "  },",
      "  resolve(url) {",
      "    return {",
      '      url: "https://dl.quark.example/file?auth=1&response-content-disposition=attachment%3Bfilename%3D%22" + url.slice(4) + ".mkv%22",',
      '      headers: { Cookie: "quark=ok", Referer: "https://pan.quark.cn/" },',
      "      connections: 4,",
      "      subtitles: [",
      '        { url: "https://dl.quark.example/sub_zh?auth=1", name: "简体中文", language: "zh-Hans", format: "ass" },',
      '        { url: "https://dl.quark.example/sub_en?auth=1", name: "English", language: "en", format: "srt" },',
      '        { url: "https://dl.quark.example/sub_pgs.sup", name: "PGS位图", language: "en", format: "sup" },',
      "      ],",
      "    };",
      "  },",
      "};",
    ],
  });

  const started: Array<{
    device: string;
    media: { url: string; headers: Record<string, string>; subtitles: Array<{ url: string; name?: string | null; format: string }> };
    start: number;
    subtitle?: number | null;
    speed?: number | null;
  }> = [];
  const subtitleCalls: number[] = [];
  const speedCalls: number[] = [];
  const seekCalls: number[] = [];
  const volumeCalls: number[] = [];
  let pausedCalls = 0;

  let curStatus = {
    state: "playing",
    device: "uuid:tv",
    deviceName: "客厅的电视",
    position: 120,
    duration: 2700,
    volume: 40,
    speed: 1,
    supportedSpeeds: [0.5, 1, 1.5, 2],
    subtitle: 0,
    error: null as string | null,
  };

  const cast = {
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅的电视" }], error: null }),
    "Cast.start": (r: (typeof started)[number]) => {
      started.push(r);
      curStatus = { ...curStatus, state: "playing", subtitle: r.subtitle ?? -1, speed: r.speed ?? 1 };
    },
    "Cast.status": () => (started.length > 0 ? { ...curStatus } : IDLE_CAST),
    "Cast.stop": () => {
      curStatus = { ...curStatus, state: "idle" };
    },
    "Cast.play": () => {
      curStatus = { ...curStatus, state: "playing" };
    },
    "Cast.pause": () => {
      pausedCalls += 1;
      curStatus = { ...curStatus, state: "paused" };
    },
    "Cast.seek": (sec: number) => {
      seekCalls.push(sec);
      curStatus = { ...curStatus, position: sec };
    },
    "Cast.volume": (v: number) => {
      volumeCalls.push(v);
      curStatus = { ...curStatus, volume: v };
    },
    "Cast.setSpeed": (rate: number) => {
      speedCalls.push(rate);
      curStatus = { ...curStatus, speed: rate };
    },
    "Cast.setSubtitle": (idx: number) => {
      subtitleCalls.push(idx);
      curStatus = { ...curStatus, subtitle: idx };
    },
  };

  const storage = subscribed(quarkLike, {
    "ntv.instances.v1": JSON.stringify([{ id: "q", plugin: "quark-mock", name: "夸克网盘", config: {} }]),
  });
  const app = await openApp({ storage, network: DOUBAN_NETWORK, modules: { "ntv-player": cast } });
  await playShawshank(app, "夸克网盘 · 第01集");
  await app.press("role:button[投屏]");
  await app.press("客厅的电视");
  await app.waitFor("客厅的电视 · 播放中");

  // Initial cast request carries Quark headers + external subtitles and selects first text subtitle (0).
  expect(started[0].subtitle).toBe(0);
  expect(started[0].speed).toBe(1);
  expect(started[0].media.headers).toMatchObject({ Cookie: "quark=ok", Referer: "https://pan.quark.cn/" });
  expect(started[0].media.subtitles.map((s) => s.name)).toEqual(["简体中文", "English", "PGS位图"]);

  // Open cast-mode playback settings from CastOverlay top bar.
  await app.press("role:button[播放设置]");
  await app.waitFor("字幕");
  await app.waitFor("倍速");
  await app.waitFor("跳过片头");
  await app.waitFor("简体中文");
  await app.waitFor("English");
  // Bitmap PGS subtitle and local-only controls must NOT appear in cast mode.
  expect(app.count("PGS位图")).toBe(0);
  expect(app.count("画面")).toBe(0);
  expect(app.count("解码")).toBe(0);
  expect(app.count("字幕大小")).toBe(0);
  expect(app.count("字幕底色")).toBe(0);
  expect(app.count("字幕延迟")).toBe(0);
  expect(app.count("音频延迟")).toBe(0);
  expect(app.accessibility("role:button[简体中文]")?.selected).toBe(true);

  // Switch external subtitle to English (index 1), then Off (-1), and switch TV speed to 1.5x.
  await app.press("English");
  await app.waitUntil(() => subtitleCalls[0] === 1);
  expect(app.accessibility("role:button[English]")?.selected).toBe(true);
  await app.press("关闭");
  await app.waitUntil(() => subtitleCalls[1] === -1);
  await app.press("1.5×");
  await app.waitUntil(() => speedCalls[0] === 1.5);
  await app.back();
  await app.waitFor("客厅的电视 · 播放中 · 1.5×");

  // Hardware keyboard shortcuts work safely while casting (seek, volume, pause) and fullscreen exposes Episodes.
  await app.keyboard.press("right");
  await app.waitUntil(() => seekCalls.length === 1 && seekCalls[0] === 130);
  await app.keyboard.press("up");
  await app.waitUntil(() => volumeCalls.length === 1 && volumeCalls[0] === 45);
  await app.keyboard.press("space");
  await app.waitUntil(() => pausedCalls === 1);

  await app.press("role:button[全屏]");
  await app.waitFor("role:button[选集]");
  await app.press("role:button[选集]");
  await app.waitFor("第02集");
  await app.press("第02集");
  await app.waitUntil(() => started.length === 2);
  // Preserves user's explicit subtitle-off choice (-1) and cast speed (1.5x) across episodes.
  expect(started[1].subtitle).toBe(-1);
  expect(started[1].speed).toBe(1.5);
});

test("投屏：仅支持 1× 的电视隐藏倍速；跳过片头片尾在投屏中生效", async () => {
  const started: Array<{ media: { url: string }; start: number }> = [];
  let pos = 100;
  const cast = {
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅的电视" }], error: null }),
    "Cast.start": (r: (typeof started)[number]) => {
      started.push(r);
      pos = r.start;
    },
    "Cast.status": () =>
      started.length > 0
        ? {
            state: "playing",
            device: "uuid:tv",
            deviceName: "客厅的电视",
            position: pos,
            duration: 2700,
            volume: 30,
            speed: 1,
            supportedSpeeds: [1],
            subtitle: -1,
            error: null,
          }
        : IDLE_CAST,
    "Cast.stop": () => {},
    "Cast.play": () => {},
    "Cast.pause": () => {},
    "Cast.seek": () => {},
    "Cast.volume": () => {},
    "Cast.setSpeed": () => {},
    "Cast.setSubtitle": () => {},
  };
  const base = cmsWith("肖申克的救赎", "1994");
  const storage = {
    ...base.storage,
    "ntv.player.v1": JSON.stringify({
      skips: { "douban|movie/1292052": { intro: 90, outro: 60 } },
    }),
  };
  const app = await openApp({ storage, network: base.network, modules: { "ntv-player": cast } });
  await playShawshank(app);
  await app.press("role:button[投屏]");
  await app.press("客厅的电视");
  await app.waitFor("客厅的电视 · 播放中");

  // Intro skip applied on initial cast start (0 -> 90s).
  expect(started[0]).toMatchObject({ media: { url: "https://a.example/1.m3u8" }, start: 90 });

  // Capability-gated speed: TV only supports [1] -> Speed section hidden in cast settings.
  await app.press("role:button[播放设置]");
  await app.waitFor("跳过片头");
  expect(app.count("倍速")).toBe(0);
  await app.back();

  // Reaching outro threshold (remaining 40s <= 60s outro) automatically casts Episode 2 with intro skip (90s).
  pos = 2660;
  await app.waitUntil(() => started.length === 2, { timeout: 5000 });
  expect(started[1]).toMatchObject({ media: { url: "https://a.example/2.m3u8" }, start: 90 });
});

test("投屏：合并 Stremio 运行时字幕、跳过位图字幕、沿用本地选中外挂字幕与显式关闭偏好", () => {
  const base = [
    { url: "https://nas.local/movie.sup", name: "PGS", language: "eng", format: "sup" as const, headers: null, isolateHeaders: null },
    { url: "https://nas.local/movie.ass", name: "简中特效", language: "zh-Hans", format: "ass" as const, headers: null, isolateHeaders: null },
  ];
  const stremioRuntime = [
    { url: "https://nas.local/movie.ass", name: null, language: "zho", format: "auto" as const, headers: null, isolateHeaders: true },
    { url: "https://opensubtitles.example/en.srt", name: null, language: "eng", format: "auto" as const, headers: null, isolateHeaders: true },
  ];
  const merged = mergeExternalSubtitles(base, stremioRuntime);
  expect(merged.map((s) => s.url)).toEqual([
    "https://nas.local/movie.sup",
    "https://nas.local/movie.ass",
    "https://opensubtitles.example/en.srt",
  ]);
  expect(merged[2].isolateHeaders).toBe(true);
  expect(isCastableSubtitle(merged[0])).toBe(false);
  expect(isCastableSubtitle(merged[1])).toBe(true);
  expect(isCastableSubtitle(merged[2])).toBe(true);

  // Default picks first castable text subtitle (index 1, skipping bitmap index 0).
  expect(defaultCastSubtitleIndex(merged, [], false)).toBe(1);
  // Respects currently selected local external subtitle (`ext:2`).
  expect(
    defaultCastSubtitleIndex(merged, [{ id: "ext:2", label: "English", selected: true }], false),
  ).toBe(2);
  // Respects explicit user subtitle-off preference.
  expect(
    defaultCastSubtitleIndex(merged, [{ id: "ext:2", label: "English", selected: true }], true),
  ).toBe(-1);
  // Label helper reuses local track label, falls back to subtitle name / language.
  expect(castSubtitleLabel(merged[2], 2, 2, [{ id: "ext:2", label: "英语 (OpenSubtitles)", selected: false }])).toBe(
    "英语 (OpenSubtitles)",
  );
  expect(castSubtitleLabel(merged[1], 1, 1, [])).toBe("简中特效");
});

test("投屏：投屏开始后晚到的运行时字幕不会在当前投屏快照中产生越界项", () => {
  const runtimeSubs = signal<
    Array<{ url: string; name: string | null; language: string | null; format: "auto" | "srt"; headers: null; isolateHeaders: boolean }>
  >([]);
  const baseSubs = [
    { url: "https://nas.local/zh.srt", name: "中文", language: "zh", format: "srt" as const, headers: null, isolateHeaders: null },
  ];
  let ctrl!: ReturnType<typeof castControl>;
  const unmount = mount(() => {
    ctrl = castControl({
      current: () => ({
        media: {
          url: "https://nas.local/movie.mkv",
          headers: {},
          key: "k-1",
          connections: 1,
          renewable: false,
          subtitles: mergeExternalSubtitles(baseSubs, runtimeSubs()),
        },
        title: "电影",
        local: false,
      }),
      time: () => 0,
      onProgress: () => {},
      onEnded: () => {},
      onEnd: () => {},
    });
    return <View />;
  });

  ctrl.begin("uuid:tv");
  expect(ctrl.subtitles().map((s) => s.url)).toEqual(["https://nas.local/zh.srt"]);

  // Late-arriving Stremio runtime subtitle on the same media.key does NOT mutate the active cast snapshot.
  runtimeSubs.set([
    { url: "https://opensubtitles.example/late.srt", name: null, language: "eng", format: "auto", headers: null, isolateHeaders: true },
  ]);
  expect(ctrl.subtitles().map((s) => s.url)).toEqual(["https://nas.local/zh.srt"]);

  ctrl.end();
  expect(ctrl.subtitles()).toEqual([]);
  unmount();
});
