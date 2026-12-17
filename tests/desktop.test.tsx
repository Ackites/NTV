// Windows desktop shell, borderless chrome, minimal sidebar + pinned Settings hub,
// integrated Search route, widescreen MediaDetail action bar, left-aligned content,
// keyboard shortcuts, native context menu, drag-and-drop, and lifecycle tests.
import { appInfo } from "nsh";
import { expect, test } from "nsh/test";
import { nextHorizontalWheelOffset } from "../components/MediaRow";
import { buildLocalMediaPlayRoute, classifyExternalArg, normalizeLocalPath, resolveExternalPath } from "../lib/open-external";
import { cmsWith, DESKTOP, DESKTOP_MIN, DOUBAN, DOUBAN_NETWORK, HISTORY, makePlugin, openApp, openMine, subscribed } from "./fixtures";

test("Desktop shell: minimal browse sidebar with pinned Settings, borderless chrome, no phone tabs, and v1 hides Downloads", async () => {
  const app = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });

  await app.waitFor("label:搜索片名");
  // No bottom phone tab bar ("我的"/"搜索") and no top-bar Back button at root; the 6 sidebar tabs live in `desktop-sidebar-rail`.
  expect(app.count("role:tab[我的]")).toBe(0);
  expect(app.count("role:tab[搜索]")).toBe(0);
  expect(app.count("role:tab")).toBe(6);
  expect(app.count("role:button[返回]")).toBe(0);

  // Core browse destinations only in the main sidebar.
  await app.waitFor("首页");
  await app.waitFor("片库");
  await app.waitFor("播放历史");
  await app.waitFor("收藏");
  await app.waitFor("打开链接");
  await app.waitFor("设置");
  // Settings categories live inside the Settings hub, not cluttering the main sidebar.
  expect(app.shows("首页来源")).toBe(false);
  expect(app.shows("种子与 P2P")).toBe(false);
  expect(app.shows("语言")).toBe(false);
  // v1 desktop hides Downloads entry in the sidebar when Downloads.available() is false.
  expect(app.count("下载")).toBe(0);

  // Sidebar width stays within 216..240pt, uses elevated card surface, Settings is pinned at the bottom, and titlebar sits flush at y = 0.
  const sidebarBox = app.layout("id:desktop-sidebar");
  const titlebarBox = app.layout("id:desktop-titlebar");
  const openLinkBox = app.layout("打开链接");
  const settingsBox = app.layout("设置");
  expect(sidebarBox).not.toBeNull();
  expect(titlebarBox).not.toBeNull();
  expect(sidebarBox!.width).toBeGreaterThanOrEqual(216);
  expect(sidebarBox!.width).toBeLessThanOrEqual(240);
  expect(titlebarBox!.x).toBe(sidebarBox!.width);
  expect(titlebarBox!.y).toBe(0);
  expect(openLinkBox).not.toBeNull();
  expect(settingsBox).not.toBeNull();
  expect(settingsBox!.y).toBeGreaterThan(openLinkBox!.y + 100);
  expect(app.viewStyle("id:desktop-sidebar")?.backgroundColor).toBe("#1b1c21ff");

  // Main window is open with expected desktop dimensions.
  const winState = app.window("main").state();
  expect(winState).not.toBeNull();
  expect(winState?.visible).toBe(true);
});

test("Desktop MediaDetail & navigation: full-bleed backdrop under transparent top bar, compact inline action bar, full-window player", async () => {
  const app = await openApp({
    ...DESKTOP,
    ...cmsWith("肖申克的救赎", "1994"),
  });

  await app.waitFor("label:肖申克的救赎");
  // Opening MediaDetail pushes inside the content pane — sidebar remains visible and single top-bar Back appears.
  await app.press("label:肖申克的救赎");
  await app.waitFor("role:button[播放]");
  await app.waitFor("role:button[收藏]");
  expect(app.count("role:button[返回]")).toBe(1);
  expect(app.shows("首页")).toBe(true);
  expect(app.shows("设置")).toBe(true);
  // Download button is hidden on desktop v1 even when playback sources are configured.
  expect(app.count("role:button[下载]")).toBe(0);

  // Full-bleed backdrop starts at y = 0 directly behind the transparent DesktopTitleBar (zero cut-off line).
  const backdropBox = app.layout("id:desktop-media-backdrop");
  expect(backdropBox).not.toBeNull();
  expect(backdropBox!.y).toBe(0);

  // Compact horizontal desktop action bar: standard-width Play button inline beside Favorite and Source.
  const playBox = app.layout("role:button[播放]");
  const favBox = app.layout("role:button[收藏]");
  const sourceBox = app.layout("role:button[更换播放源]");
  expect(playBox).not.toBeNull();
  expect(favBox).not.toBeNull();
  expect(sourceBox).not.toBeNull();
  expect(playBox!.width).toBeLessThan(260);
  expect(Math.abs(playBox!.y - favBox!.y)).toBeLessThanOrEqual(4);
  expect(favBox!.x).toBeGreaterThan(playBox!.x + playBox!.width - 1);
  expect(Math.abs(playBox!.y - sourceBox!.y)).toBeLessThanOrEqual(4);

  // Inline Favorite toggles directly in the hero action bar.
  await app.press("role:button[收藏]");
  await app.waitFor("role:button[取消收藏]");

  // Starting playback pushes Player onto rootStack, taking the full window (sidebar hidden underneath).
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  expect(app.shows("id:desktop-sidebar")).toBe(false);
  // Both Download and Cast buttons are hidden in desktop v1 player.
  expect(app.count("role:button[下载]")).toBe(0);
  expect(app.count("role:button[投屏]")).toBe(0);

  // Leaving Player returns directly to MediaDetail inside the sidebar workspace.
  await app.back();
  await app.waitFor("role:button[播放]");
  expect(app.shows("id:desktop-sidebar")).toBe(true);

  // Clicking the single top-bar Back button returns to Home and hides Back.
  await app.press("role:button[返回]");
  await app.waitFor("label:肖申克的救赎");
  expect(app.count("role:button[返回]")).toBe(0);
});

test("Desktop Settings hub & left-aligned headers: borderless two-column Settings with nested sub-routes and top-bar Back", async () => {
  const app = await openApp({ ...DESKTOP, storage: HISTORY, network: DOUBAN_NETWORK });

  await app.waitFor("label:搜索片名");
  const sidebarWidth = app.layout("id:desktop-sidebar")!.width;

  // Library root omits the redundant top-bar title while History renders its title on the top-bar left aligned to the 32pt content gutter.
  await app.press("片库");
  await app.waitFor("片库是空的");
  expect(app.count("role:button[返回]")).toBe(0);
  expect(app.count("id:desktop-titlebar-title")).toBe(0);

  await app.press("播放历史");
  await app.waitFor("测试影片");
  expect(app.count("role:button[返回]")).toBe(0);
  const historyHeader = app.layout("role:header[播放历史]");
  expect(historyHeader).not.toBeNull();
  expect(historyHeader!.x).toBe(sidebarWidth + 32);
  expect(historyHeader!.y).toBeLessThan(44);
  // History's Edit action sits cleanly in the top bar right.
  const editBtn = app.layout("role:button[编辑]");
  expect(editBtn).not.toBeNull();
  expect(editBtn!.y).toBeLessThan(44);

  // Pinned bottom Settings opens the borderless two-column Settings hub: "设置" in top bar left, category rail right below it,
  // and the active category header ("首页来源") at the top of the right pane aligned with the left category rail top.
  await app.press("设置");
  await app.waitFor("id:desktop-settings-nav");
  const settingsNavBox = app.layout("id:desktop-settings-nav");
  expect(settingsNavBox).not.toBeNull();
  expect(settingsNavBox!.x).toBe(sidebarWidth);
  expect(app.count("role:button[返回]")).toBe(0);
  await app.waitFor("首页来源");
  await app.waitFor("播放源");
  await app.waitFor("主题");
  await app.waitFor("插件");
  await app.waitFor("备份与同步");
  await app.waitFor("语言");
  await app.waitFor("关于");
  const settingsTitle = app.layout("role:header[设置]");
  const navGroupHeader = app.layout("role:header[功能]");
  const catalogsTitle = app.layout("role:header[首页来源]");
  expect(settingsTitle).not.toBeNull();
  expect(navGroupHeader).not.toBeNull();
  expect(catalogsTitle).not.toBeNull();
  expect(settingsTitle!.x).toBe(sidebarWidth + 32);
  expect(settingsTitle!.y).toBeLessThan(44);
  expect(catalogsTitle!.y).toBeGreaterThanOrEqual(44);
  expect(Math.abs(navGroupHeader!.y - catalogsTitle!.y)).toBeLessThanOrEqual(8);

  // Switching categories keeps the left Settings rail visible, aligned, and depth-1 Back hidden.
  await app.press("插件");
  await app.waitFor("role:button[添加插件]");
  expect(app.count("role:button[返回]")).toBe(0);
  const pluginsTitle = app.layout("role:header[插件]");
  expect(pluginsTitle).not.toBeNull();
  expect(Math.abs(catalogsTitle!.y - pluginsTitle!.y)).toBeLessThanOrEqual(1);
  // Pushed Settings sub-route shows single top-bar Back button while preserving both main sidebar and Settings rail.
  await app.press("role:button[添加插件]");
  await app.waitFor("下载并添加");
  expect(app.count("role:button[返回]")).toBe(1);
  expect(app.shows("id:desktop-settings-nav")).toBe(true);
  expect(app.shows("id:desktop-sidebar")).toBe(true);

  // Top-bar Back pops the Settings detail sub-route cleanly back to Plugins.
  await app.press("role:button[返回]");
  await app.waitFor("role:button[添加插件]");
  expect(app.count("role:button[返回]")).toBe(0);
});

test("Desktop integrated Search route: no Cancel button, preserves sidebar & results across MediaDetail, exits via Clear/Back/Escape", async () => {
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
  await app.waitFor("label:搜索到的片");
  // No mobile "Cancel" button; top-bar Back and inline Clear appear; sidebar stays visible and Home remains selected.
  expect(app.count("role:button[取消]")).toBe(0);
  expect(app.count("role:button[返回]")).toBe(1);
  expect(app.count("role:button[清除]")).toBe(1);
  expect(app.accessibility("role:tab[首页]")?.selected).toBe(true);

  // Opening a search result pushes MediaDetail over Search; going Back restores search results intact!
  await app.press("label:搜索到的片");
  await app.waitFor("role:button[添加播放源]");
  await app.press("role:button[返回]");
  await app.waitFor("label:搜索到的片");
  expect(app.value("label:搜索片名")).toBe("肖申克");

  // Pressing inline Clear exits Search and empties the field cleanly.
  await app.press("role:button[清除]");
  await app.waitFor("label:搜索到的片", { state: "gone" });
  expect(app.value("label:搜索片名")).toBe("");
  expect(app.count("role:button[返回]")).toBe(0);

  // Re-searching and pressing Escape exits Search cleanly too.
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("label:搜索到的片");
  await app.keyboard.press("Escape");
  await app.waitFor("label:搜索到的片", { state: "gone" });
  expect(app.value("label:搜索片名")).toBe("");
});

test("Desktop Search stack hygiene: detail pages hide the field, and Ctrl+F re-search from a pushed page deduplicates Search", async () => {
  const app = await openApp({
    ...DESKTOP,
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: (req) => {
        const isSecond = req.url.includes("%E9%9C%B8%E7%8E%8B") || req.url.includes("霸王");
        return {
          body: {
            total: 1,
            items: [
              {
                layout: "subject",
                target_type: "movie",
                target: isSecond
                  ? { id: "1291546", title: "二次搜索片", year: "1993", rating: { value: 9.6 } }
                  : { id: "1292052", title: "初次搜索片", year: "1994", rating: { value: 9.7 } },
              },
            ],
          },
        };
      },
    },
  });

  // 1. A result's MediaDetail shows no search field; Back restores the results with their query, Back again leaves Search.
  await app.waitFor("label:搜索片名");
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("label:初次搜索片");
  await app.press("label:初次搜索片");
  await app.waitFor("role:button[添加播放源]");
  expect(app.count("label:搜索片名")).toBe(0);

  await app.press("role:button[返回]");
  await app.waitFor("label:初次搜索片");
  expect(app.value("label:搜索片名")).toBe("肖申克");
  await app.press("role:button[返回]");
  await app.waitFor("label:肖申克的救赎");
  expect(app.shows("role:header[搜索]")).toBe(false);
  expect(app.value("label:搜索片名")).toBe("");
  expect(app.count("role:button[返回]")).toBe(0);

  // 2. Re-search from a pushed MediaDetail with Ctrl+F ([home, search, media] -> [home, media, search]).
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("label:初次搜索片");
  await app.press("label:初次搜索片");
  await app.waitFor("role:button[添加播放源]");

  await app.keyboard.press("Control+f");
  await app.waitFor("label:搜索片名");
  expect(app.value("label:搜索片名")).toBe("肖申克");
  await app.clear("label:搜索片名");
  await app.type("label:搜索片名", "霸王");
  await app.waitFor("label:二次搜索片");
  // First Back returns to MediaDetail; second Back returns directly to Home (no stale duplicate Search underneath).
  await app.press("role:button[返回]");
  await app.waitFor("role:button[添加播放源]");
  await app.press("role:button[返回]");
  await app.waitFor("label:肖申克的救赎");
  expect(app.shows("role:header[搜索]")).toBe(false);
  expect(app.count("role:button[返回]")).toBe(0);
});

test("Desktop minimum window size (920x600) keeps sidebar and content layout intact", async () => {
  const app = await openApp({ ...DESKTOP_MIN, network: DOUBAN_NETWORK });
  await app.waitFor("label:搜索片名");
  await app.waitFor("首页");
  await app.waitFor("片库");
  await app.waitFor("设置");
  const sidebarBox = app.layout("id:desktop-sidebar");
  const searchBox = app.layout("label:搜索片名");
  expect(sidebarBox).not.toBeNull();
  expect(searchBox).not.toBeNull();
  expect(sidebarBox!.width).toBeGreaterThanOrEqual(216);
  // Home omits the redundant top-bar title and anchors SearchField on the left (32pt content gutter) inside the 44pt top bar.
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  expect(searchBox!.x).toBe(sidebarBox!.width + 32);
  expect(searchBox!.y).toBeLessThan(44);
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

test("Desktop keyboard shortcuts: Ctrl+1..4/O switch browse panes, Ctrl+, opens Settings hub, Ctrl+[ pops Settings sub-pages", async () => {
  const app = await openApp({ ...DESKTOP, storage: HISTORY, network: DOUBAN_NETWORK });
  await app.waitFor("label:搜索片名");

  // Ctrl+2 -> Library, Ctrl+3 -> History, Ctrl+4 -> Favorites, Ctrl+O -> Open Link, Ctrl+, -> Settings hub.
  await app.keyboard.press("Control+2");
  await app.waitFor("片库是空的");

  await app.keyboard.press("Control+3");
  await app.waitFor("测试影片");

  await app.keyboard.press("Control+4");
  await app.waitFor("还没有收藏");

  await app.keyboard.press("Control+o");
  await app.waitFor("role:button[解析]");

  await app.keyboard.press("Control+,");
  await app.waitFor("id:desktop-settings-nav");
  await app.press("插件");
  await app.waitFor("role:button[添加插件]");
  await app.press("role:button[添加插件]");
  await app.waitFor("下载并添加");

  // Ctrl+[ pops back inside Settings detail pane while preserving Settings rail and main sidebar.
  await app.keyboard.press("Control+[");
  await app.waitFor("role:button[添加插件]");
  expect(app.shows("id:desktop-settings-nav")).toBe(true);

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

  await openMine(app, "首页来源");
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
  expect(app.shows("id:desktop-sidebar")).toBe(false);
  await app.back();
  await app.waitFor("label:搜索片名");

  // Drop a single-video .torrent file -> routes through TorrentOpen -> nav.replace(player) -> Back returns cleanly to DesktopShell.
  await app.dropFiles("label:搜索片名", ["file:///C:/Downloads/season.torrent"]);
  await app.waitUntil(() => inspectedPaths.length === 1);
  expect(inspectedPaths[0]).toBe("C:/Downloads/season.torrent");
  await app.waitFor("id:desktop-player-titlebar");
  await app.waitFor("DroppedPack");
  expect(app.shows("id:desktop-sidebar")).toBe(false);
  await app.back();
  await app.waitFor("label:搜索片名");
  expect(app.shows("id:desktop-sidebar")).toBe(true);
});

test("Desktop density, left-aligned Settings content, and anchored SelectRow: compact heights and SelectRow updates cleanly", async () => {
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

  await app.waitFor("首页");
  const sidebarItemBox = app.layout("首页");
  expect(sidebarItemBox).not.toBeNull();
  expect(sidebarItemBox!.height).toBeLessThanOrEqual(40);

  await openMine(app, "种子与 P2P");
  await app.waitFor("label:引擎模式");
  // Settings detail content aligns to the left of the right column (not centered inside a narrow 720px strip).
  const settingsNavBox = app.layout("id:desktop-settings-nav")!;
  const modeBox = app.layout("label:引擎模式")!;
  expect(modeBox.x).toBeLessThan(settingsNavBox.x + settingsNavBox.width + 48);

  await app.press("label:引擎模式");
  await app.waitFor("外部服务器");
  // Desktop SelectRow popover uses a compact 176pt width instead of stretching to the full 760pt row width.
  const optionBox = app.layout("外部服务器")!;
  expect(optionBox.width).toBeLessThanOrEqual(180);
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
  // Switch Home Catalog inside Settings -> Home source from Douban to the installed alternative catalog.
  await openMine(app, "首页来源");
  await app.waitFor("备用片库 >> nth=0");
  await app.press("备用片库 >> nth=0");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.catalog.v1"] ?? "{}").primary === "alt-catalog");

  // Search from Settings: the hub shows no field, so Ctrl+F opens the results route with the field focused,
  // and the query must hit alt-catalog, not stale Douban.
  expect(app.count("label:搜索片名")).toBe(0);
  await app.keyboard.press("Control+f");
  await app.waitFor("label:搜索片名");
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

test("Desktop sidebar root retention: Home -> Settings -> Library -> Home never remounts Home or flashes skeleton", async () => {
  let homeFetchCount = 0;
  const countingCatalog = makePlugin({
    id: "count-cat",
    name: "计数片库",
    provides: "catalog",
    body: [
      "export const catalog = {",
      '  async home() { await http.get("https://count.example/home"); return [{ id: "h", title: "热播榜", layout: "posters", list: "h" }]; },',
      '  list() { return { items: [{ id: "m1", kind: "movie", title: "零闪烁影片" }], hasMore: false }; },',
      "  detail() { return null; },",
      "  search() { return { items: [], hasMore: false }; },",
      "};",
    ],
    hosts: "count.example",
  });

  const app = await openApp({
    ...DESKTOP,
    storage: subscribed(countingCatalog, { "ntv.catalog.v1": JSON.stringify({ primary: "count-cat", pinned: [] }) }),
    network: {
      ...DOUBAN_NETWORK,
      "https://count.example/home": () => {
        homeFetchCount += 1;
        return { body: { ok: true } };
      },
    },
  });

  await app.waitFor("label:零闪烁影片");
  expect(homeFetchCount).toBe(1);
  expect(app.count("id:desktop-titlebar-title")).toBe(0);

  // Switch across Settings, Library, History, Favorites, Open Link and back to Home.
  await app.press("设置");
  await app.waitFor("id:desktop-settings-nav");
  expect(app.layout("role:header[设置]")!.y).toBeLessThan(44);

  await app.press("片库");
  await app.waitFor("片库是空的");
  expect(app.count("id:desktop-titlebar-title")).toBe(0);

  await app.press("打开链接");
  await app.waitFor("role:button[解析]");
  expect(app.layout("role:header[打开链接]")!.y).toBeLessThan(44);

  await app.press("首页");
  // Home stayed mounted: content is immediately present with zero extra home() fetch!
  expect(app.shows("label:零闪烁影片")).toBe(true);
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  expect(homeFetchCount).toBe(1);
});

test("Desktop top-bar title & trailing actions: omitted on Home/Library roots and overlay MediaDetail, shown on other roots and pushed sub-pages", async () => {
  const app = await openApp({
    ...DESKTOP,
    storage: {
      "ntv.instances.v1": JSON.stringify([
        { id: "nas", plugin: "webdav", name: "NAS", config: { URL: "https://nas.example" }, enabled: true },
      ]),
      "ntv.library.v1": JSON.stringify({
        roots: [{ instance: "nas", path: "/movies", name: "电影库", within: null, scrape: true }],
        scannedAt: Date.now(),
      }),
    },
    modules: {
      "ntv-native": {
        "LibraryFiles.load": () => null,
        "LibraryFiles.save": () => undefined,
      },
    },
    network: DOUBAN_NETWORK,
  });

  await app.waitFor("label:肖申克的救赎");
  const sidebarWidth = app.layout("id:desktop-sidebar")!.width;
  // Home root: omits redundant top-bar title and places SearchField on the left aligned to the 32pt content spine.
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  const searchBox = app.layout("label:搜索片名");
  expect(searchBox).not.toBeNull();
  expect(searchBox!.x).toBe(sidebarWidth + 32);
  expect(searchBox!.y).toBeLessThan(44);

  // Library root with roots: SearchField sits on the left (32pt gutter), folder action stays on the right inside the 44pt top bar.
  await app.press("片库");
  await app.waitFor("role:button[片库目录]");
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  const folderBtn = app.layout("role:button[片库目录]");
  const libSearch = app.layout("label:搜索片名");
  expect(folderBtn).not.toBeNull();
  expect(libSearch).not.toBeNull();
  expect(libSearch!.x).toBe(sidebarWidth + 32);
  expect(folderBtn!.y).toBeLessThan(44);
  expect(folderBtn!.x).toBeGreaterThan(libSearch!.x + libSearch!.width);

  // Non-browse sidebar roots (e.g. Favorites) still display their top-bar title on the left.
  await app.press("收藏");
  await app.waitFor("还没有收藏");
  const favTitle = app.layout("id:desktop-titlebar-title");
  expect(favTitle).not.toBeNull();
  expect(favTitle!.y).toBeLessThan(44);
  expect(app.shows("role:header[收藏]")).toBe(true);

  // Return to Library -> pushed LibraryFolders: [Back] + "片库目录" on top bar left, [+] on top bar right.
  await app.press("片库");
  await app.waitFor("role:button[片库目录]");
  await app.press("role:button[片库目录]");
  await app.waitFor("role:button[添加目录]");
  const backBtn = app.layout("id:desktop-titlebar-back");
  const foldersTitle = app.layout("role:header[片库目录]");
  const addFolderBtn = app.layout("role:button[添加目录]");
  expect(backBtn).not.toBeNull();
  expect(foldersTitle).not.toBeNull();
  expect(addFolderBtn).not.toBeNull();
  expect(foldersTitle!.y).toBeLessThan(44);
  expect(foldersTitle!.x).toBeGreaterThan(backBtn!.x + backBtn!.width - 1);
  expect(addFolderBtn!.y).toBeLessThan(44);

  // Return to Home -> open MediaDetail overlay: ONLY Back button in top bar, NO title over backdrop.
  await app.press("首页");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("id:desktop-media-backdrop");
  expect(app.count("id:desktop-titlebar-back")).toBe(1);
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  expect(app.count("id:desktop-titlebar-actions")).toBe(0);
});

test("Desktop icons: monochrome browse sidebar & Empty, semantic colored Settings rail badges and active IconTiles, phone unchanged", async () => {
  const desktop = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await desktop.waitFor("id:sidebar-icon-home");
  expect(desktop.shows("id:sidebar-icon-film")).toBe(true);
  expect(desktop.shows("id:sidebar-icon-gear")).toBe(true);
  // Main browse sidebar keeps calm monochrome icons (zero colored tiles).
  expect(desktop.count("id:sidebar-tile-home")).toBe(0);
  expect(desktop.count("id:sidebar-tile-gear")).toBe(0);

  await openMine(desktop, "插件");
  await desktop.waitFor("id:desktop-icon-tile >> nth=0");
  // Settings left category rail renders compact macOS-style semantic colored badges.
  expect(desktop.viewStyle("id:sidebar-tile-sparkles")?.backgroundColor).toBe("#bf5af2ff");
  expect(desktop.viewStyle("id:sidebar-tile-server")?.backgroundColor).toBe("#30d158ff");
  expect(desktop.viewStyle("id:sidebar-tile-grid")?.backgroundColor).toBe("#0a84ffff");
  // Active desktop IconTile (Douban primary catalog) uses semantic tile-blue; inactive/unconfigured (TMDB gray) stays quiet bg-secondary.
  expect(desktop.viewStyle("id:desktop-icon-tile >> nth=0")?.backgroundColor).toBe("#0a84ffff");
  expect(desktop.viewStyle("id:desktop-icon-tile >> nth=1")?.backgroundColor).toBe("#26272dff");

  await desktop.press("片库");
  await desktop.waitFor("片库是空的");
  expect(desktop.count("id:desktop-empty-icon")).toBe(0);

  // Phone still renders colored iOS IconTiles (no desktop-icon-tile).
  const phone = await openApp({ network: DOUBAN_NETWORK });
  await openMine(phone, "插件");
  await phone.waitFor("豆瓣");
  expect(phone.count("id:desktop-icon-tile")).toBe(0);
});

test("Desktop sliding selection pills (native Tabs SidebarRail + hugging SegmentedControl/CapabilityFilter) and reduced-motion snap", async () => {
  const desktop = await openApp({ ...DESKTOP, clock: {}, network: DOUBAN_NETWORK });
  await desktop.waitFor("id:desktop-sidebar-rail");
  expect(desktop.accessibility("role:tab[首页]")?.selected).toBe(true);

  // Switching across top items and pinned bottom Settings uses one native vertical `Tabs` rail (`View::follow`).
  await desktop.press("role:tab[片库]");
  await desktop.waitFor("片库是空的");
  expect(desktop.accessibility("role:tab[片库]")?.selected).toBe(true);

  await desktop.press("role:tab[设置]");
  await desktop.waitFor("id:desktop-settings-rail");
  expect(desktop.accessibility("role:tab[设置]")?.selected).toBe(true);
  expect(desktop.accessibility("role:tab[首页来源，豆瓣]")?.selected).toBe(true);

  // Settings rail shares its own native vertical `Tabs` indicator across both groups ("功能" and "其他");
  // CapabilityFilter & SegmentedControl hug their labels at 32pt height.
  await desktop.press("role:tab[插件，5 个]");
  await desktop.waitFor("role:tab[全部]");
  expect(desktop.accessibility("role:tab[插件，5 个]")?.selected).toBe(true);
  const allCapTab = desktop.layout("role:tab[全部]")!;
  expect(allCapTab.height).toBeGreaterThanOrEqual(30);

  await desktop.press("role:tab[备份与同步]");
  await desktop.waitFor("role:tab[本地备份]");
  expect(desktop.accessibility("role:tab[备份与同步]")?.selected).toBe(true);
  const localTab = desktop.layout("role:tab[本地备份]")!;
  const webdavTab = desktop.layout("role:tab[WebDAV 同步]")!;
  // Hugging SegmentedControl stays compact instead of stretching across the 760px column.
  expect(webdavTab.x + webdavTab.width - localTab.x).toBeLessThan(400);
  expect(localTab.height).toBeGreaterThanOrEqual(30);

  // With reduceMotion enabled, SidebarRail switches cleanly without animations.
  const reduced = await openApp({ ...DESKTOP, reducedMotion: true, network: DOUBAN_NETWORK });
  await reduced.waitFor("id:desktop-sidebar-rail");
  await reduced.press("role:tab[设置]");
  await reduced.waitFor("id:desktop-settings-rail");
  expect(reduced.accessibility("role:tab[设置]")?.selected).toBe(true);
  const aboutTab = `role:tab[关于，版本 ${appInfo().version}]`;
  await reduced.press(aboutTab);
  await reduced.waitFor("开源许可");
  expect(reduced.accessibility(aboutTab)?.selected).toBe(true);
});

test("Desktop mouse back button (onAuxClick) pops pushed detail routes cleanly", async () => {
  const app = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await app.waitFor("label:肖申克的救赎");

  await app.press("label:肖申克的救赎");
  await app.waitFor("id:desktop-titlebar-back");
  // Auxiliary mouse Back button navigates back through DesktopShell's paneStack.
  await app.press("id:desktop-titlebar", { button: "back" });
  await app.waitFor("id:desktop-titlebar-back", { state: "gone" });
  await app.waitFor("label:肖申克的救赎");
});
