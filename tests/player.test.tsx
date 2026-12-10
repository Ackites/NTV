// Flow tests (phone form): playback page (lines, fullscreen, lock, keyboard, gestures, settings), downloads and casting.
import { expect, test } from "nsh/test";
import { cmsWith, fakeDownloads, openApp, openShawshank, playShawshank, RESOLVER_PLUGIN, sharedOnly, subscribed } from "./fixtures";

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
  await app.press("自动");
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

const IDLE_CAST = { state: "idle", device: "", deviceName: "", position: 0, duration: 0, volume: -1, error: null };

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
        ? { state: "playing", device: "uuid:tv", deviceName: "客厅的电视", position: 600, duration: 2700, volume: 30, error: null }
        : IDLE_CAST,
    "Cast.stop": () => {
      stopped += 1;
    },
    "Cast.play": () => {},
    "Cast.pause": () => {},
    "Cast.seek": () => {},
    "Cast.volume": () => {},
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
        ? { state: "playing", device: "uuid:tv", deviceName: "客厅的电视", position: 10, duration: 2700, volume: 30, error: null }
        : IDLE_CAST,
    "Cast.stop": () => {},
    "Cast.play": () => {},
    "Cast.pause": () => {},
    "Cast.seek": () => {},
    "Cast.volume": () => {},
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
        ? { state: "playing", device: "uuid:tv", deviceName: "客厅的电视", position: 10, duration: 2700, volume: 30, error: null }
        : IDLE_CAST,
    "Cast.stop": () => {},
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
