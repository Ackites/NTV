// Flow tests (phone form): the bottom navigation and the entries in "我的" (playback sources, about, language). The tablet form is in tablet.test.tsx.
// The shared fake data and stand-ins are in fixtures.ts.
import { appInfo } from "nsh";
import { expect, test } from "nsh/test";
import type { TorrentInspection } from "ntv-torrent";
import { DOUBAN_NETWORK, openApp, openMine } from "./fixtures";

// The tablet's navigation and search are in tablet.test.tsx
test("导航（手机）：只有图标的底栏，四个 Tab（首页、片库、搜索、我的）", async () => {
  const phone = await openApp();
  expect(phone.count("role:tab")).toBe(4);
  expect(phone.count("role:tab[片库]")).toBe(1);
  expect(phone.count("text:我的")).toBe(0);
});

test("切到我的 Tab 进入播放源并返回", async () => {
  const app = await openApp();
  await openMine(app, "播放源");
  await app.waitFor("还没有播放源");
  await app.back();
  await app.waitFor("还没有播放源", { state: "gone" });
});

test("关于页可从我的 Tab 打开，显示版本", async () => {
  const app = await openApp();
  await openMine(app, "关于");
  await app.waitFor(`版本 ${appInfo().version}`);
});

test("开源许可：关于页列出随应用分发的第三方组件，点开一项显示它的许可证全文", async () => {
  const app = await openApp();
  await openMine(app, "关于");
  await app.press("开源许可");
  await app.waitFor("原生库");
  await app.waitFor("mpv (libmpv)");
  await app.waitUntil(() => app.texts().some((t) => t.includes("LGPL-")));
  await app.press("FFmpeg");
  await app.waitUntil(() => app.texts().some((t) => t.includes("GNU LESSER GENERAL PUBLIC LICENSE")));
  await app.back();
  await app.waitFor("原生库");
});

test("语言：跟随系统时繁体中文设备显示简体中文，应用没有的语言显示英文", async () => {
  const taiwan = await openApp({ locale: "zh-TW" });
  await taiwan.press("role:tab[我的]");
  await taiwan.waitFor("播放历史");
  const french = await openApp({ locale: "fr-FR" });
  await french.press("role:tab[Mine]");
  await french.waitFor("Playback history");
  await french.waitFor("Follow system");
});

test("语言：在我的里选英文立即生效，重启后仍是英文，改回跟随系统后是中文", async () => {
  const app = await openApp();
  await openMine(app, "语言");
  await app.press("English");
  await app.waitFor("Language");
  await app.back();
  await app.waitFor("Playback history");
  await app.waitUntil(() => app.storage()["ntv.language.v1"] === JSON.stringify("en"));

  const again = await openApp({ storage: app.storage() });
  await again.press("role:tab[Mine]");
  await again.waitFor("Playback history");
  await again.press("Language");
  await again.press("Follow system");
  await again.waitFor("语言");
  await again.back();
  await again.waitFor("播放历史");
});

test("备份与同步与种子入口：从我的 Tab 进入真实 BackupSync 与 TorrentOpen 页面并可返回", async () => {
  const app = await openApp({
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
      },
    },
  });
  await openMine(app, "备份与同步");
  await app.waitFor("本地备份");
  await app.waitFor("WebDAV 同步");
  await app.back();
  await app.waitFor("本地备份", { state: "gone" });

  await app.press("种子与 P2P");
  await app.waitFor("打开磁力 / 种子");
  await app.press("打开磁力 / 种子");
  await app.waitFor("解析");
  await app.back();
  await app.waitFor("打开磁力 / 种子");
});

test("磁力深度链接：App.tsx 将启动与运行时 magnet: 路由至 TorrentOpen 并去重", async () => {
  const launchMagnet = "MAGNET:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=LaunchPack";
  const liveMagnet = "magnet:?xt=urn:btih:18ada5a7a6183aae1e09d831df6748d566095a11&dn=LivePack";

  const makePack = (infoHash: string, name: string): TorrentInspection => ({
    infoHash,
    name,
    sources: [],
    files: [
      { idx: 0, name: `${name}.E01.mkv`, path: `${name}/${name}.E01.mkv`, size: 500_000_000, isVideo: true },
      { idx: 1, name: `${name}.E02.mkv`, path: `${name}/${name}.E02.mkv`, size: 510_000_000, isVideo: true },
    ],
    defaultFileIdx: 0,
    isPrivate: false,
  });

  const inspectedMagnets: string[] = [];

  const app = await openApp({
    locale: "en-US",
    urlScheme: launchMagnet,
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
        "Torrent.cancel": () => undefined,
        "Torrent.inspectMagnet": (uri: string) => {
          inspectedMagnets.push(uri);
          return uri.includes("LivePack")
            ? makePack("18ada5a7a6183aae1e09d831df6748d566095a11", "LivePack")
            : makePack("08ada5a7a6183aae1e09d831df6748d566095a10", "LaunchPack");
        },
      },
    },
  });

  // Launch `MAGNET:` deep link opens TorrentOpen directly (case-insensitive) and deduplicates back stack.
  await app.waitFor("LaunchPack");
  expect(inspectedMagnets).toEqual([launchMagnet]);
  await app.back();
  await app.waitFor("LaunchPack", { state: "gone" });
  await app.waitFor("role:tab[Home]");

  // Live `magnet:` deep link opens TorrentOpen and ignores duplicate top-route pushes.
  await app.openWithUrl(liveMagnet);
  await app.waitFor("LivePack");
  await app.openWithUrl(liveMagnet);
  await app.back();
  await app.waitFor("LivePack", { state: "gone" });
  await app.waitFor("role:tab[Home]");
});

test("启动期与切前台自动同步：启用 WebDAV 自动同步且配置恢复后自动触发拉取推送", async () => {
  let pullCount = 0;
  let pushCount = 0;

  const app = await openApp({
    locale: "en-US",
    clock: { time: 1_800_000_000_000 },
    network: DOUBAN_NETWORK,
    storage: {
      "ntv.sync.v1": JSON.stringify({
        enabled: true,
        autoSync: true,
        url: "https://dav.example.com/ntv/",
        username: "alice",
        password: "pw",
        path: "ntv-sync.json",
        includeCredentials: false,
        encrypted: false,
        lastSyncAt: null,
        lastEtag: null,
        lastError: null,
      }),
    },
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
      },
      "ntv-native": {
        "Backup.webdavPull": () => {
          pullCount += 1;
          return { exists: false, content: null, etag: null };
        },
        "Backup.webdavPush": () => {
          pushCount += 1;
          return { conflict: false, etag: `"etag-sync-${pushCount}"` };
        },
      },
    },
  });

  await app.waitUntil(() => pullCount === 1 && pushCount === 1);
  expect(pullCount).toBe(1);
  expect(pushCount).toBe(1);

  // Returning to foreground before the 5-minute throttle window stays throttled; after 5 minutes it syncs again.
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  await app.wait(50);
  expect(pullCount).toBe(1);

  await app.setLifecycle("background");
  app.clock?.setSystemTime(1_800_000_000_000 + 6 * 60 * 1000);
  await app.setLifecycle("active");
  await app.waitUntil(() => pullCount === 2 && pushCount === 2);
  expect(pullCount).toBe(2);
  expect(pushCount).toBe(2);
});
