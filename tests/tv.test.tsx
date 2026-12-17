// Android TV / Box 10-foot landscape UI, D-pad navigation, manual TV Mode switch,
// and TV remote-controlled fullscreen player flow tests.
import { expect, open, test } from "nsh/test";
import { parseTvMode, setTvModePref, TV_MODE_STORAGE_KEY } from "../store/tv-mode";
import { canCast } from "../store/capabilities";
import { canPullToRefresh, formFactor, gutter, isTv, posterColumns, wideLayout } from "../ui/layout";
import { cmsWith, DESKTOP, DOUBAN, DOUBAN_NETWORK, HISTORY, openApp, TV } from "./fixtures";

test("TV store & reactive layout helpers: parseTvMode, overscan 48pt gutter, 10-foot poster columns, disabled pull-to-refresh & cast", () => {
  expect(parseTvMode("auto")).toBe("auto");
  expect(parseTvMode("on")).toBe("on");
  expect(parseTvMode("off")).toBe("off");
  expect(parseTvMode("invalid")).toBeNull();
  expect(parseTvMode(null)).toBeNull();

  try {
    setTvModePref("on");
    expect(formFactor()).toBe("tv");
    expect(isTv()).toBe(true);
    expect(gutter()).toBe(48);
    expect(wideLayout()).toBe(true);
    expect(canPullToRefresh()).toBe(false);
    expect(canCast()).toBe(false);
    // 960pt logical TV width with 48pt overscan gutters -> 864pt inner -> floor(864 / 168) = 5 columns.
    expect(posterColumns(960)).toBe(5);
    // 752pt TV content pane (960 - 208 sidebar) -> 656pt inner -> floor(656 / 168) = 3 columns.
    expect(posterColumns(752)).toBe(3);

    setTvModePref("off");
    expect(isTv()).toBe(false);
    expect(formFactor()).toBe("phone");
    expect(gutter()).toBe(16);
    expect(canPullToRefresh()).toBe(true);
  } finally {
    setTvModePref("auto");
  }
});

test("TV auto-detection (idiom=tv): mounts TvShell 208pt left rail, 48pt overscan gutter, hides phone tabs, desktop chrome & scroll arrows", async () => {
  const app = await openApp({ ...TV, network: DOUBAN_NETWORK });

  await app.waitFor("id:tv-shell");
  await app.waitFor("label:肖申克的救赎");

  // Left navigation rail is 208pt wide; no phone bottom tab bar ("我的") and no desktop titlebar.
  const sidebar = app.layout("id:tv-sidebar");
  expect(sidebar).not.toBeNull();
  expect(sidebar!.width).toBe(208);
  expect(app.count("id:desktop-titlebar")).toBe(0);
  expect(app.count("role:tab[我的]")).toBe(0);

  // Rail destinations: Home, Search, Library, History, Favorites, Open Link, Downloads, Settings (8 tabs).
  expect(app.count("role:tab")).toBe(8);
  await app.waitFor("role:tab[首页]");
  await app.waitFor("role:tab[搜索]");
  await app.waitFor("role:tab[片库]");
  await app.waitFor("role:tab[播放历史]");
  await app.waitFor("role:tab[收藏]");
  await app.waitFor("role:tab[打开链接]");
  await app.waitFor("role:tab[下载]");
  await app.waitFor("role:tab[设置]");

  // Overscan-safe 48pt horizontal gutter on Home content pane (`208 + 48 = 256`).
  const firstHeading = app.layout("role:button[查看全部，豆瓣电影 Top250]");
  expect(firstHeading).not.toBeNull();
  expect(firstHeading!.x).toBe(208 + 48);

  // Desktop-only horizontal hover pager arrows are hidden on TV (D-pad scrolls horizontal rails natively).
  expect(app.count("role:button[向左滚动]")).toBe(0);
  expect(app.count("role:button[向右滚动]")).toBe(0);
});

test("TV navigation: rail switching preserves Home state, Search & two-column Settings work, and Back returns non-Home roots to Home", async () => {
  let homeFetches = 0;
  const app = await openApp({
    ...TV,
    storage: HISTORY,
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/subject_collection/*`]: (request: { url: string }) => {
        if (request.url.includes("movie_top250")) homeFetches += 1;
        return DOUBAN_NETWORK[`${DOUBAN}/subject_collection/*`](request);
      },
      [`${DOUBAN}/search/*`]: {
        body: {
          total: 1,
          items: [
            {
              layout: "subject",
              target_type: "movie",
              target: { id: "1292052", title: "电视搜到的片", year: "1994", rating: { value: 9.7 } },
            },
          ],
        },
      },
    },
  });

  await app.waitFor("label:肖申克的救赎");
  const initialFetches = homeFetches;
  expect(initialFetches).toBeGreaterThanOrEqual(1);

  // Switch to Search root and run a search; Back from Search root returns to Home.
  await app.press("role:tab[搜索]");
  await app.waitFor("label:搜索片名");
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("label:电视搜到的片");
  await app.back();
  await app.waitFor("label:肖申克的救赎");
  expect(app.accessibility("role:tab[首页]")?.selected).toBe(true);

  // Switch to Library -> Back returns to Home.
  await app.press("role:tab[片库]");
  await app.waitFor("片库是空的");
  expect(app.count("role:button[返回]")).toBe(0);
  await app.back();
  await app.waitFor("label:肖申克的救赎");

  // Switch to History -> Favorites -> Settings (two-column TV Settings).
  await app.press("role:tab[播放历史]");
  await app.waitFor("测试影片");
  await app.press("role:tab[收藏]");
  await app.waitFor("还没有收藏");
  await app.press("role:tab[设置]");
  await app.waitFor("id:tv-settings-root");
  await app.waitFor("id:tv-settings-nav");
  expect(app.count("role:button[返回]")).toBe(0);

  // Push a Settings sub-route (Plugins -> Add plugin): Back pops sub-route first, then Back returns from Settings to Home.
  await app.press("插件");
  await app.waitFor("role:button[添加插件]");
  await app.press("role:button[添加插件]");
  await app.waitFor("下载并添加");
  expect(app.count("role:button[返回]")).toBe(1);

  await app.back();
  await app.waitFor("role:button[添加插件]");
  expect(app.shows("id:tv-settings-nav")).toBe(true);

  await app.back();
  await app.waitFor("label:肖申克的救赎");
  expect(app.accessibility("role:tab[首页]")?.selected).toBe(true);
  // Retained Home tab never refetched across rail switches.
  expect(homeFetches).toBe(initialFetches);
});

test("TV MediaDetail: 10-foot landscape hero with poster card, backdrop, and inline Play/Favorite/Source bar", async () => {
  const app = await openApp({
    ...TV,
    ...cmsWith("肖申克的救赎", "1994"),
  });

  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("id:tv-media-backdrop");
  await app.waitFor("id:tv-media-poster");
  await app.waitFor("role:button[播放]");
  await app.waitFor("role:button[收藏]");
  await app.waitFor("role:button[更换播放源]");

  // Poster sits beside the horizontal Play/Favorite/Source action bar inside the landscape hero.
  const posterBox = app.layout("id:tv-media-poster")!;
  const playBox = app.layout("role:button[播放]")!;
  const favBox = app.layout("role:button[收藏]")!;
  expect(playBox.x).toBeGreaterThan(posterBox.x + posterBox.width);
  expect(Math.abs(playBox.y - favBox.y)).toBeLessThanOrEqual(4);
  expect(favBox.x).toBeGreaterThan(playBox.x + playBox.width - 1);

  // Favorite toggles inline in the hero.
  await app.press("role:button[收藏]");
  await app.waitFor("role:button[取消收藏]");

  // Back returns cleanly to TV Home with sidebar intact.
  await app.back();
  await app.waitFor("label:肖申克的救赎");
  expect(app.shows("id:tv-sidebar")).toBe(true);
});

test("Manual TV Mode toggle: switches live on phone, persists under ntv.tv-mode.v1, boots directly into TV mode, and hides on desktop", async () => {
  // 1. Phone starts in phone layout with bottom tabs, then toggles TV Mode -> On live inside Themes.
  const phone = await openApp({ width: 960, height: 540, network: DOUBAN_NETWORK });
  await phone.waitFor("role:tab[我的]");
  expect(phone.shows("id:tv-shell")).toBe(false);

  await phone.press("role:tab[我的]");
  await phone.waitFor("主题");
  await phone.press("主题");
  await phone.waitFor("电视模式");
  await phone.waitFor("自动");
  await phone.waitFor("开启");
  await phone.waitFor("关闭");
  // Selected TV Mode row uses colored IconTile + trailing checkmark only (no selected row fill, matching theme rows above).
  expect(phone.viewStyle("role:button[自动]")?.backgroundColor).toBe(phone.viewStyle("role:button[开启]")?.backgroundColor);

  // Switching to On immediately remounts into TvShell without restart and persists under ntv.tv-mode.v1.
  await phone.press("开启");
  await phone.waitFor("id:tv-shell");
  expect(phone.shows("id:tv-sidebar")).toBe(true);
  expect(phone.count("role:tab[我的]")).toBe(0);
  await phone.waitUntil(() => JSON.parse(phone.storage()[TV_MODE_STORAGE_KEY] ?? "null") === "on");

  // Switching back to Off from TV Settings -> Themes immediately restores phone bottom tabs.
  await phone.press("role:tab[设置]");
  await phone.waitFor("id:tv-settings-nav");
  await phone.press("主题");
  await phone.waitFor("电视模式");
  await phone.press("关闭");
  await phone.waitFor("role:tab[我的]");
  expect(phone.shows("id:tv-shell")).toBe(false);
  await phone.waitUntil(() => JSON.parse(phone.storage()[TV_MODE_STORAGE_KEY] ?? "null") === "off");

  // 2. Cold launch on a non-TV Android box with persisted "on" boots directly into TvShell.
  const box = await openApp({
    width: 960,
    height: 540,
    storage: { [TV_MODE_STORAGE_KEY]: JSON.stringify("on") },
    network: DOUBAN_NETWORK,
  });
  await box.waitFor("id:tv-shell");
  expect(box.shows("id:tv-sidebar")).toBe(true);
  expect(box.count("role:tab[我的]")).toBe(0);

  // 3. Desktop shows built-in accent color in Themes, while hiding mobile-only Glass Style and Android TV Mode sections.
  const desktop = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await desktop.waitFor("设置");
  await desktop.press("设置");
  await desktop.waitFor("id:desktop-settings-nav");
  await desktop.press("主题");
  await desktop.waitFor("强调色");
  await desktop.waitFor("默认蓝");
  expect(desktop.count("玻璃质感")).toBe(0);
  expect(desktop.count("电视模式")).toBe(0);
});

test("TV Player end-to-end: launches fullscreen, hides lock/fullscreen/cast/volume, 5s auto-hide, Up/Down/Enter remote wake, right drawers & Back", async () => {
  const app = await openApp({
    ...TV,
    ...cmsWith("肖申克的救赎", "1994"),
    clock: {},
  });

  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("role:button[播放]");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");

  // Fullscreen immediately: TV sidebar hidden underneath; no touch lock, fullscreen toggle, Cast, inline volume, or desktop titlebar.
  expect(app.shows("id:tv-sidebar")).toBe(false);
  expect(app.shows("id:tv-player-controls")).toBe(true);
  expect(app.count("id:desktop-player-titlebar")).toBe(0);
  expect(app.count("role:button[锁屏]")).toBe(0);
  expect(app.count("role:button[全屏]")).toBe(0);
  expect(app.count("role:button[退出全屏]")).toBe(0);
  expect(app.count("role:button[投屏]")).toBe(0);
  expect(app.count("role:button[静音]")).toBe(0);
  expect(app.count("label:音量")).toBe(0);

  // Top bar & bottom transport buttons are present.
  expect(app.shows("role:button[返回]")).toBe(true);
  expect(app.shows("role:button[选集]")).toBe(true);
  expect(app.shows("role:button[播放设置]")).toBe(true);
  expect(app.shows("role:button[暂停]")).toBe(true);
  expect(app.shows("role:button[下一集]")).toBe(true);

  // Extended 5000ms auto-hide: still visible at 3500ms, hides cleanly after 5000ms.
  await app.wait(3500);
  expect(app.shows("role:button[暂停]")).toBe(true);
  await app.wait(1700);
  await app.waitUntil(() => !app.shows("role:button[暂停]"));

  // Hidden-controls D-pad Up reveals controls.
  await app.keyboard.press("ArrowUp");
  await app.waitFor("role:button[暂停]");

  // Auto-hide again, then hidden-controls D-pad Down reveals controls.
  await app.wait(5200);
  await app.waitUntil(() => !app.shows("role:button[暂停]"));
  await app.keyboard.press("ArrowDown");
  await app.waitFor("role:button[暂停]");

  // Auto-hide again, then Enter toggles pause AND reveals controls (stays visible past 5.5s while paused).
  await app.wait(5200);
  await app.waitUntil(() => !app.shows("role:button[暂停]"));
  await app.keyboard.press("Enter");
  await app.waitFor("role:button[播放]");
  await app.wait(5500);
  expect(app.shows("role:button[播放]")).toBe(true);

  // Opening Settings mounts a crisp right-side drawer; Back closes the panel while staying inside Player.
  await app.press("role:button[播放设置]");
  await app.waitFor("id:desktop-right-panel-card");
  await app.waitFor("倍速");
  await app.back();
  await app.waitFor("id:desktop-right-panel-card", { state: "gone" });
  expect(app.shows("甲站 · 第01集")).toBe(true);

  // Opening Episodes mounts a right-side drawer; Back closes it while staying in Player.
  await app.press("role:button[选集]");
  await app.waitFor("第02集");
  await app.back();
  await app.waitUntil(() => app.count("id:desktop-right-panel-card") === 0);
  expect(app.shows("甲站 · 第01集")).toBe(true);

  // Back with no panel open leaves Player straight back to TV MediaDetail.
  await app.back();
  await app.waitFor("id:tv-media-backdrop");
  expect(app.shows("id:tv-sidebar")).toBe(true);
});

test("TV Player D-pad Left/Right quick-seek HUD when controls hidden vs native focus handoff when controls visible", async () => {
  const app = await open("./tv-player-harness.tsx", {
    ...TV,
    locale: "zh-CN",
    clock: {},
    host: { params: { duration: 1200, time: 100 } },
  });

  await app.waitFor("text:time:100");
  await app.waitFor("text:controls:true");

  // While controls are VISIBLE, ArrowLeft/ArrowRight are NOT intercepted by hidden-mode quick-seek.
  await app.keyboard.press("ArrowRight");
  await app.wait(100);
  expect(app.shows("text:time:100")).toBe(true);
  expect(app.count("id:player-seek-hud")).toBe(0);

  // Wait 5s for TV controls to auto-hide.
  await app.wait(5200);
  await app.waitFor("text:controls:false");

  // While controls are HIDDEN, ArrowRight seeks +10s and shows GestureHud WITHOUT revealing full controls.
  await app.keyboard.press("ArrowRight");
  await app.waitFor("id:player-seek-hud");
  await app.waitFor("text:time:110");
  expect(app.shows("text:01:50 / 20:00")).toBe(true);
  expect(app.shows("text:+00:10")).toBe(true);
  expect(app.shows("text:controls:false")).toBe(true);

  // Rapid second ArrowRight accumulates seek delta (+20s) while keeping controls hidden.
  await app.wait(150);
  await app.keyboard.press("ArrowRight");
  await app.waitFor("text:time:120");
  expect(app.shows("text:02:00 / 20:00")).toBe(true);
  expect(app.shows("text:+00:20")).toBe(true);
  expect(app.shows("text:controls:false")).toBe(true);

  // ArrowLeft seeks back -10s (to 110s, +00:10) while keeping controls hidden.
  await app.wait(150);
  await app.keyboard.press("ArrowLeft");
  await app.waitFor("text:time:110");
  expect(app.shows("text:+00:10")).toBe(true);
  expect(app.shows("text:controls:false")).toBe(true);

  // Seek HUD auto-hides cleanly after linger timeout without revealing controls.
  await app.wait(700);
  await app.waitFor("id:player-seek-hud", { state: "gone" });
  expect(app.shows("text:controls:false")).toBe(true);

  // ArrowDown reveals controls and unbinds hidden-mode seek again.
  await app.keyboard.press("ArrowDown");
  await app.waitFor("text:controls:true");
  await app.keyboard.press("ArrowRight");
  await app.wait(100);
  expect(app.shows("text:time:110")).toBe(true);
  expect(app.count("id:player-seek-hud")).toBe(0);

  // Auto-hide again, then Enter pauses playback and reveals controls.
  await app.wait(5200);
  await app.waitFor("text:controls:false");
  await app.keyboard.press("Enter");
  await app.waitFor("text:paused:true");
  await app.waitFor("text:controls:true");
});
