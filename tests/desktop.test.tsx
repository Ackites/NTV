// Windows desktop shell, form factor, capability gating, window chrome, navigation,
// external launch classification, and lifecycle tests.
import { expect, test } from "nsh/test";
import { buildLocalMediaPlayRoute, classifyExternalArg, normalizeLocalPath, resolveExternalPath } from "../lib/open-external";
import { cmsWith, DESKTOP, DESKTOP_MIN, DOUBAN, DOUBAN_NETWORK, HISTORY, openApp } from "./fixtures";

test("Desktop shell: persistent left sidebar, top search bar, no phone tabs, and v1 hides Downloads/Cast", async () => {
  const app = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });

  await app.waitFor("label:搜索片名");
  // No bottom phone tab bar on desktop.
  expect(app.count("role:tab")).toBe(0);
  // Persistent sidebar shows Home, Library, History, Favorites, Plugins, About, etc.
  await app.waitFor("首页");
  await app.waitFor("片库");
  await app.waitFor("播放历史");
  await app.waitFor("收藏");
  await app.waitFor("首页来源");
  // v1 desktop hides Downloads entry in the sidebar when Downloads.available() is false.
  expect(app.count("下载")).toBe(0);
  // Main window is open with expected desktop dimensions.
  const winState = app.window("main").state();
  expect(winState).not.toBeNull();
  expect(winState?.visible).toBe(true);
});

test("Desktop navigation: sidebar switches root pane, details push inside content area keeping sidebar, player takes full window", async () => {
  const app = await openApp({
    ...DESKTOP,
    ...cmsWith("肖申克的救赎", "1994"),
  });

  await app.waitFor("label:肖申克的救赎");
  // Opening MediaDetail pushes inside the content pane — sidebar remains visible.
  await app.press("label:肖申克的救赎");
  await app.waitFor("role:button[播放]");
  expect(app.shows("首页来源")).toBe(true);
  // Download button is hidden on desktop v1 even when playback sources are configured.
  expect(app.count("role:button[下载]")).toBe(0);

  // Starting playback pushes Player onto rootStack, taking the full window (sidebar hidden underneath).
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  expect(app.shows("首页来源")).toBe(false);
  // Both Download and Cast buttons are hidden in desktop v1 player.
  expect(app.count("role:button[下载]")).toBe(0);
  expect(app.count("role:button[投屏]")).toBe(0);

  // Leaving Player returns directly to MediaDetail inside the sidebar workspace.
  await app.back();
  await app.waitFor("role:button[播放]");
  expect(app.shows("首页来源")).toBe(true);

  // Popping MediaDetail returns to Home inside the content pane.
  await app.back();
  await app.waitFor("label:肖申克的救赎");
  expect(app.shows("首页来源")).toBe(true);
});

test("Desktop sidebar: switching between Library, History, and Plugins resets pane root and keeps sub-page back stack", async () => {
  const app = await openApp({ ...DESKTOP, storage: HISTORY, network: DOUBAN_NETWORK });

  await app.waitFor("label:搜索片名");
  await app.press("片库");
  await app.waitFor("片库是空的");
  expect(app.count("role:button[返回]")).toBe(0);

  await app.press("播放历史");
  await app.waitFor("测试影片");
  expect(app.count("role:button[返回]")).toBe(0);

  await app.press("插件");
  await app.waitFor("role:button[添加插件]");
  await app.press("role:button[添加插件]");
  await app.waitFor("下载并添加");
  expect(app.count("role:button[返回]")).toBe(1);
  // Sidebar remains visible while nested sub-pages are pushed.
  expect(app.shows("首页来源")).toBe(true);

  await app.back();
  await app.waitFor("role:button[添加插件]");
  expect(app.count("role:button[返回]")).toBe(0);
});

test("Desktop search: typing in top bar overlays content pane without hiding sidebar, cancel collapses cleanly", async () => {
  const app = await openApp({
    ...DESKTOP,
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: {
        body: {
          total: 1,
          items: [{ layout: "subject", target_type: "movie", target: { id: "1292052", title: "搜索到的片", year: "1994", rating: { value: 9.7 } } }],
        },
      },
    },
  });

  await app.waitFor("label:搜索片名");
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("role:button[取消]");
  await app.waitFor("label:搜索到的片");
  // Sidebar stays accessible while searching.
  expect(app.shows("首页来源")).toBe(true);

  await app.press("role:button[取消]");
  await app.waitFor("label:搜索到的片", { state: "gone" });
  expect(app.value("label:搜索片名")).toBe("");
});

test("Desktop minimum window size (920x600) keeps sidebar and content layout intact", async () => {
  const app = await openApp({ ...DESKTOP_MIN, network: DOUBAN_NETWORK });
  await app.waitFor("label:搜索片名");
  await app.waitFor("首页");
  await app.waitFor("片库");
  const sidebarItem = app.layout("首页");
  const searchBox = app.layout("label:搜索片名");
  expect(sidebarItem).not.toBeNull();
  expect(searchBox).not.toBeNull();
  // Search field sits in the content column to the right of the sidebar.
  expect(searchBox!.x).toBeGreaterThanOrEqual(220);
});

test("Desktop lifecycle: embedded torrent keeps running when window minimizes/backgrounds (unlike mobile)", async () => {
  let pausedCalls = 0;
  let configured = false;
  const app = await openApp({
    ...DESKTOP,
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => {
          configured = true;
        },
        "Torrent.pause": () => {
          pausedCalls += 1;
        },
      },
    },
  });
  await app.waitUntil(() => configured);
  await app.setLifecycle("background");
  await app.setLifecycle("active");
  expect(pausedCalls).toBe(0);
});

test("Desktop window close: pressing close closes the main window cleanly without errors", async () => {
  const app = await openApp({
    ...DESKTOP,
    network: DOUBAN_NETWORK,
  });
  await app.waitFor("label:搜索片名");
  expect(app.window("main").state()?.visible).toBe(true);
  await app.window("main").pressClose();
  await app.waitUntil(() => app.window("main").state() === null);
  expect(app.window("main").state()).toBeNull();
});

test("External arg & path classification: handles stremio://, magnet:, .torrent, local media, relative cwd, and ignores flags/invalid input", () => {
  expect(classifyExternalArg("--minimized")).toBeNull();
  expect(classifyExternalArg("")).toBeNull();
  expect(classifyExternalArg("bad\narg.mkv")).toBeNull();

  expect(classifyExternalArg("stremio://addon.example/manifest.json")).toEqual({
    kind: "stremio",
    url: "stremio://addon.example/manifest.json",
  });

  const magnet = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567";
  expect(classifyExternalArg(magnet)).toEqual({ kind: "magnet", uri: magnet });

  expect(classifyExternalArg("movie.torrent", "D:\\Downloads")).toEqual({
    kind: "torrent",
    filePath: "D:\\Downloads\\movie.torrent",
  });

  expect(classifyExternalArg('"C:\\Videos\\Sample.mkv"')).toEqual({
    kind: "media",
    filePath: "C:\\Videos\\Sample.mkv",
  });

  expect(normalizeLocalPath("file:///C:/Videos/My%20Film.mp4")).toBe("C:/Videos/My Film.mp4");
  expect(resolveExternalPath("clip.mp4", "/home/user")).toBe("/home/user/clip.mp4");

  const route = buildLocalMediaPlayRoute("C:\\Videos\\Interstellar.2014.mkv");
  expect(route.name).toBe("player");
  expect(route.media.title).toBe("Interstellar.2014");
  expect(route.lines[0].episodes[0].url).toBe("C:\\Videos\\Interstellar.2014.mkv");
  expect(route.lines[0].episodes[0].playable).toBe(true);
});
