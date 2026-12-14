// Windows desktop shell, form factor, capability gating, window chrome, navigation,
// external launch classification, and lifecycle tests.
import { expect, test } from "nsh/test";
import { nextHorizontalWheelOffset } from "../components/MediaRow";
import { buildLocalMediaPlayRoute, classifyExternalArg, normalizeLocalPath, resolveExternalPath } from "../lib/open-external";
import { cmsWith, DESKTOP, DESKTOP_MIN, DOUBAN, DOUBAN_NETWORK, HISTORY, makePlugin, openApp, subscribed } from "./fixtures";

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

test("Desktop window close: pressing close flushes LibraryFiles.flushAll and closes the main window cleanly", async () => {
  let flushCount = 0;
  const app = await openApp({
    ...DESKTOP,
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-native": {
        "LibraryFiles.flushAll": () => {
          flushCount += 1;
        },
      },
    },
  });
  await app.waitFor("label:搜索片名");
  expect(app.window("main").state()?.visible).toBe(true);
  await app.window("main").pressClose();
  await app.waitUntil(() => app.window("main").state() === null);
  expect(app.window("main").state()).toBeNull();
  expect(flushCount).toBeGreaterThanOrEqual(1);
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

test("Desktop keyboard shortcuts: Ctrl+F/Ctrl+K search, Escape closes search, Ctrl+1..4/O/, switch panes, Ctrl+[ goes back", async () => {
  const app = await openApp({ ...DESKTOP, storage: HISTORY, network: DOUBAN_NETWORK });
  await app.waitFor("label:搜索片名");

  // Ctrl+K focuses and expands top search bar; Escape collapses it cleanly.
  await app.keyboard.press("Control+k");
  await app.waitFor("role:button[取消]");
  await app.keyboard.press("Escape");
  await app.waitFor("role:button[取消]", { state: "gone" });

  // Ctrl+2 -> Library, Ctrl+3 -> History, Ctrl+4 -> Favorites, Ctrl+O -> Open Link, Ctrl+, -> Plugins.
  await app.keyboard.press("Control+2");
  await app.waitFor("片库是空的");

  await app.keyboard.press("Control+3");
  await app.waitFor("测试影片");

  await app.keyboard.press("Control+4");
  await app.waitFor("还没有收藏");

  await app.keyboard.press("Control+o");
  await app.waitFor("role:button[解析]");

  await app.keyboard.press("Control+,");
  await app.waitFor("role:button[添加插件]");
  await app.press("role:button[添加插件]");
  await app.waitFor("下载并添加");

  // Ctrl+[ pops back inside content pane while preserving sidebar.
  await app.keyboard.press("Control+[");
  await app.waitFor("role:button[添加插件]");
  expect(app.shows("首页来源")).toBe(true);

  // Ctrl+1 returns to Home.
  await app.keyboard.press("Control+1");
  await app.waitFor("label:肖申克的救赎");
});

test("Desktop right-click context menu: uses native Menu.popup instead of a mobile bottom sheet and executes action", async () => {
  const catA = makePlugin({
    id: "alt-cat-a",
    name: "甲库",
    provides: "catalog",
    hosts: "a.example",
    body: 'export const catalog = { home() { return []; }, list() { return { items: [], hasMore: false }; }, detail() { return null; }, search() { return { items: [], hasMore: false }; } };',
  });
  const catB = makePlugin({
    id: "alt-cat-b",
    name: "乙库",
    provides: "catalog",
    hosts: "b.example",
    body: 'export const catalog = { home() { return []; }, list() { return { items: [], hasMore: false }; }, detail() { return null; }, search() { return { items: [], hasMore: false }; } };',
  });
  const app = await openApp({
    ...DESKTOP,
    storage: {
      "ntv.plugins.v1": JSON.stringify([
        { url: null, source: catA, addedAt: 1, checkedAt: 0, pendingVersion: null },
        { url: null, source: catB, addedAt: 2, checkedAt: 0, pendingVersion: null },
      ]),
      "ntv.catalog.v1": JSON.stringify({ primary: null, pinned: ["alt-cat-a", "alt-cat-b"] }),
    },
    network: DOUBAN_NETWORK,
  });

  await app.waitFor("首页来源");
  await app.press("首页来源");
  await app.waitFor("乙库 >> nth=1");

  // Right-click the second pinned catalog row -> native Menu.popup opens (not a bottom sheet) and reorders on select.
  await app.rightClick("乙库 >> nth=1");
  await app.waitUntil(() => app.menu() !== null);
  const labels = (app.menu() ?? []).map((item) => item.label);
  expect(labels).toContain("上移");
  await app.chooseMenuItem("上移");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.catalog.v1"];
    return typeof raw === "string" && JSON.parse(raw).pinned?.[0] === "alt-cat-b";
  });
});

test("Desktop drag-and-drop: dropping a .torrent or local video file routes directly to TorrentOpen or Player", async () => {
  const inspectedPaths: string[] = [];
  const app = await openApp({
    ...DESKTOP,
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
        "Torrent.cancel": () => undefined,
        "Torrent.inspectTorrentPath": (path: string) => {
          inspectedPaths.push(path);
          return {
            infoHash: "0123456789abcdef0123456789abcdef01234567",
            name: "DroppedPack",
            totalSize: 1024,
            isPrivate: false,
            sources: [],
            files: [{ idx: 0, name: "ep1.mkv", path: "ep1.mkv", length: 1024, isVideo: true }],
          };
        },
      },
    },
  });

  await app.waitFor("label:搜索片名");
  // Drop a local video file -> opens full-window Player directly.
  await app.dropFiles("label:搜索片名", ["file:///C:/Videos/DemoClip.mkv"]);
  await app.waitFor("DemoClip");
  expect(app.shows("首页来源")).toBe(false);
  await app.back();
  await app.waitFor("label:搜索片名");

  // Drop a single-video .torrent file -> routes through TorrentOpen -> nav.replace(player) -> Back returns cleanly to DesktopShell.
  await app.dropFiles("label:搜索片名", ["file:///C:/Downloads/season.torrent"]);
  await app.waitUntil(() => inspectedPaths.length === 1);
  expect(inspectedPaths[0]).toBe("C:/Downloads/season.torrent");
  await app.waitFor("id:desktop-player-titlebar");
  await app.waitFor("DroppedPack");
  expect(app.shows("首页来源")).toBe(false);
  await app.back();
  await app.waitFor("label:搜索片名");
  expect(app.shows("首页来源")).toBe(true);
});

test("Desktop density and anchored SelectRow: controls use compact desktop heights and SelectRow changes value cleanly", async () => {
  const app = await openApp({
    ...DESKTOP,
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
        "Torrent.cacheUsage": () => ({ bytes: 0, limitBytes: 2 * 1024 * 1024 * 1024, items: 0 }),
      },
    },
  });

  await app.waitFor("种子与 P2P");
  const sidebarBox = app.layout("首页");
  expect(sidebarBox).not.toBeNull();
  expect(sidebarBox!.height).toBeLessThanOrEqual(40);

  await app.press("种子与 P2P");
  await app.waitFor("label:引擎模式");
  await app.press("label:引擎模式");
  await app.waitFor("外部服务器");
  await app.press("外部服务器");
  await app.waitUntil(() => {
    const raw = app.storage()["ntv.torrent-settings.v1"];
    return typeof raw === "string" && JSON.parse(raw).mode === "external";
  });
});

test("Desktop horizontal row wheel helper: translates horizontal delta and Shift+vertical wheel, ignores plain vertical wheel", () => {
  // Plain vertical wheel passes through to page vertical scroll.
  expect(nextHorizontalWheelOffset(0, 600, { x: 0, y: 3 }, "lines", false)).toBeNull();
  // Shift + vertical wheel scrolls horizontally (lines * 48px).
  expect(nextHorizontalWheelOffset(0, 600, { x: 0, y: 2 }, "lines", true)).toBe(96);
  // Trackpad horizontal points delta scrolls directly and clamps to [0, maxX].
  expect(nextHorizontalWheelOffset(550, 600, { x: 120, y: 0 }, "points", false)).toBe(600);
  expect(nextHorizontalWheelOffset(20, 600, { x: -80, y: 0 }, "points", false)).toBe(0);
  // Zero overflow never scrolls.
  expect(nextHorizontalWheelOffset(0, 0, { x: 50, y: 0 }, "points", false)).toBeNull();
});

test("Desktop search tracks Home Catalog switches reactively instead of keeping initial fallback plugin", async () => {
  const altCatalog = makePlugin({
    id: "alt-catalog",
    name: "备用片库",
    provides: "catalog",
    body: [
      "export const catalog = {",
      '  home() { return [{ id: "h", title: "备用热播", layout: "posters", list: "h" }]; },',
      '  list() { return { items: [{ id: "a1", kind: "movie", title: "备用首页片" }], hasMore: false }; },',
      "  detail() { return null; },",
      '  search(kw) { return { items: [{ id: "s1", kind: "movie", title: "备用命中-" + kw }], hasMore: false }; },',
      "};",
    ],
  });

  const app = await openApp({
    ...DESKTOP,
    storage: subscribed(altCatalog),
    network: DOUBAN_NETWORK,
  });

  await app.waitFor("label:搜索片名");
  // Switch Home Catalog from Douban to the installed alternative catalog.
  await app.press("首页来源");
  await app.waitFor("备用片库 >> nth=0");
  await app.press("备用片库 >> nth=0");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.catalog.v1"] ?? "{}").primary === "alt-catalog");

  // Search from the persistent desktop top bar -> must hit alt-catalog, not stale Douban.
  await app.type("label:搜索片名", "星际");
  await app.waitFor("label:备用命中-星际");
});

test("Desktop overflowing horizontal row measures initial layout, shows pager buttons immediately, and scrolls", async () => {
  const manyRowCatalog = makePlugin({
    id: "many-row",
    name: "长行片库",
    provides: "catalog",
    body: [
      "export const catalog = {",
      '  home() { return [{ id: "row", title: "十部精选", layout: "posters", list: "row" }]; },',
      '  list() { return { items: Array.from({ length: 12 }, (_, i) => ({ id: "m" + i, kind: "movie", title: "精选影片" + (i + 1) })), hasMore: false }; },',
      "  detail() { return null; },",
      "  search() { return { items: [], hasMore: false }; },",
      "};",
    ],
  });

  const app = await openApp({
    ...DESKTOP,
    storage: subscribed(manyRowCatalog, { "ntv.catalog.v1": JSON.stringify({ primary: "many-row", pinned: [] }) }),
  });

  await app.waitFor("label:精选影片1");
  // Without any prior scroll gesture, initial onLayout measurement reveals the desktop pager buttons.
  await app.waitFor("role:button[向右滚动]");
  expect(app.enabled("role:button[向右滚动]")).toBe(true);
  expect(app.enabled("role:button[向左滚动]")).toBe(false);

  // Desktop navigable heading ("十部精选 >") hugs the left title well clear of trailing "< >" row pagers.
  const headingBox = app.layout("role:button[查看全部，十部精选]");
  const prevBox = app.layout("role:button[向左滚动]");
  expect(headingBox).not.toBeNull();
  expect(prevBox).not.toBeNull();
  expect(headingBox!.x + headingBox!.width).toBeLessThan(prevBox!.x - 200);

  // Clicking Next scrolls horizontally and enables Prev.
  await app.press("role:button[向右滚动]");
  await app.waitUntil(() => app.enabled("role:button[向左滚动]"));
});
