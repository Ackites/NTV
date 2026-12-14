// Regression tests for NTV's restrained monochrome UI hierarchy and semantic color tokens:
// - Standard top-bar buttons (back, add, edit) use neutral ghost styling (never highlight blue).
// - Body actions such as LibraryFolders "Rescan" use secondary capsules rather than bare blue text.
// - Positive status badges ("In use") use semantic success green; metadata/count badges stay neutral.
// - TorrentOpen keeps a single primary commit by demoting "Inspect" to secondary once a playable result renders.
// - Tablet Settings sidebar back button shares the neutral ghost style of standard Page headers.
import { expect, test } from "nsh/test";
import { DOUBAN_NETWORK, HISTORY, makePlugin, openApp, openMine, subscribed } from "./fixtures";

const TABLET = { width: 1280, height: 800, modules: { nsh: { "platform.idiom": "pad" } } };

const LIGHT_THEME = makePlugin({
  id: "test-light",
  name: "浅色测试",
  provides: "theme",
  body: 'export const theme = { get() { return { appearance: "light" }; } };',
});

test("顶栏按钮与正向状态徽章在深浅模式下保持中性前景与 success 绿色语义", async () => {
  const app = await openApp({
    storage: subscribed(LIGHT_THEME, HISTORY, "https://ext.example/light.js"),
    network: DOUBAN_NETWORK,
  });

  // Dark mode: top-bar Edit button is neutral foreground (#ffffff) on transparent ghost (never blue #4c8dff)
  await openMine(app, "播放历史");
  await app.waitFor("role:button[编辑]");
  expect(app.viewStyle("role:button[返回]")?.backgroundColor ?? null).toBeNull();
  expect(app.viewStyle("role:button[编辑]")?.backgroundColor ?? null).toBeNull();
  expect(app.spanStyle("text:编辑").color).toBe("#ffffffff");

  // Dark mode: Plugins page Add button is neutral ghost; "使用中" badge uses dark success green (#30d158)
  await app.back();
  await app.press("插件");
  await app.waitFor("role:button[添加插件]");
  expect(app.viewStyle("role:button[添加插件]")?.backgroundColor ?? null).toBeNull();
  expect(app.spanStyle("text:使用中").color).toBe("#30d158ff");

  // Apply light theme plugin and verify both neutral foreground (#000000) and light success green (#34c759)
  await app.back();
  await app.press("主题");
  await app.press("浅色测试");
  await app.back();
  await app.waitFor("浅色测试");

  await app.press("播放历史");
  await app.waitFor("role:button[编辑]");
  expect(app.viewStyle("role:button[返回]")?.backgroundColor ?? null).toBeNull();
  expect(app.spanStyle("text:编辑").color).toBe("#000000ff");

  await app.back();
  await app.press("插件");
  await app.waitFor("role:button[添加插件]");
  expect(app.spanStyle("text:使用中 >> nth=0").color).toBe("#34c759ff");
  expect(app.spanStyle("text:使用中 >> nth=1").color).toBe("#34c759ff");
});

test("片库目录：顶栏操作为中性无底色，底部重新扫描在深浅模式下均为 secondary 胶囊按钮", async () => {
  const app = await openApp({
    storage: subscribed(
      LIGHT_THEME,
      {
        "ntv.instances.v1": JSON.stringify([{ id: "nas", plugin: "webdav", name: "NAS", config: { URL: "https://nas.example" }, enabled: true }]),
        "ntv.library.v1": JSON.stringify({
          roots: [{ instance: "nas", path: "/movies", name: "电影", within: null, scrape: true }],
          scannedAt: Date.now(),
        }),
      },
      "https://ext.example/light.js",
    ),
    modules: {
      "ntv-native": {
        "LibraryFiles.load": () => null,
        "LibraryFiles.save": () => undefined,
      },
    },
    network: DOUBAN_NETWORK,
  });

  await app.press("role:tab[片库]");
  await app.waitFor("role:button[片库目录]");
  expect(app.viewStyle("role:button[片库目录]")?.backgroundColor ?? null).toBeNull();

  await app.press("role:button[片库目录]");
  await app.waitFor("role:button[重新扫描]");
  expect(app.viewStyle("role:button[返回]")?.backgroundColor ?? null).toBeNull();
  expect(app.viewStyle("role:button[添加目录]")?.backgroundColor ?? null).toBeNull();

  // Dark mode: Rescan is a secondary capsule (#26272d) with white foreground text (not bare blue text)
  expect(app.viewStyle("role:button[重新扫描]")?.backgroundColor).toBe("#26272dff");
  expect(app.spanStyle("text:重新扫描").color).toBe("#ffffffff");

  // Switch to light theme and re-enter Library folders to verify light secondary capsule (#e5e5ea) + black text
  await app.back();
  await openMine(app, "主题");
  await app.press("浅色测试");
  await app.back();
  await app.waitFor("浅色测试");
  await app.press("role:tab[片库]");
  await app.press("role:button[片库目录]");
  await app.waitFor("role:button[重新扫描]");
  expect(app.viewStyle("role:button[重新扫描]")?.backgroundColor).toBe("#e5e5eaff");
  expect(app.spanStyle("text:重新扫描").color).toBe("#000000ff");
});

test("打开链接页：解析出可播放直链后降级解析按钮为 secondary，全屏仅保留单一 primary 播放提交", async () => {
  const app = await openApp({
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
        "Torrent.cancel": () => undefined,
      },
    },
  });

  await openMine(app, "打开链接");
  await app.waitFor("role:button[解析]");

  // Before inspection: Inspect is the sole primary commit (#ebebf0 in dark)
  expect(app.viewStyle("role:button[解析]")?.backgroundColor).toBe("#ebebf0ff");

  await app.type("label:打开链接", "https://cdn.example.com/demo/sample.mp4");
  await app.press("role:button[解析]");
  await app.waitFor("role:button[播放]");

  // After inspection: Play takes primary (#ebebf0), Inspect demotes to secondary (#26272d), and link badge is neutral
  expect(app.viewStyle("role:button[播放]")?.backgroundColor).toBe("#ebebf0ff");
  expect(app.viewStyle("role:button[解析]")?.backgroundColor).toBe("#26272dff");
  expect(app.spanStyle("text:直链").color).toBe("#8e8e93ff");
});

test("平板设置侧栏返回键与标准页顶栏保持一致的中性 ghost 风格", async () => {
  const app = await openApp({
    ...TABLET,
    network: DOUBAN_NETWORK,
  });

  await app.waitFor("role:button[我的]");
  await app.press("role:button[我的]");
  await app.waitFor("role:button[返回]");
  expect(app.viewStyle("role:button[返回]")?.backgroundColor ?? null).toBeNull();
});

test("片库目录重新扫描：快扫不闪目录行加载态，慢扫在计数徽章原位叠加不引起布局抖动", async () => {
  const BROWSE_SOURCE = makePlugin({
    id: "browse-delay",
    name: "延迟盘",
    provides: "source",
    hosts: "browse.example",
    body: [
      "export const source = {",
      '  async browse() { await http.get("https://browse.example/list", undefined, { cache: 0 }); return { folders: [], items: [] }; },',
      '  search() { return { items: [], hasMore: false }; },',
      "};",
    ],
  });
  let browseDelay = 80;
  let browseCalls = 0;
  const app = await openApp({
    clock: {},
    storage: subscribed(
      BROWSE_SOURCE,
      {
        "ntv.instances.v1": JSON.stringify([{ id: "nas", plugin: "browse-delay", name: "延迟盘", config: {}, enabled: true }]),
        "ntv.library.v1": JSON.stringify({
          roots: [{ instance: "nas", path: "/movies", name: "电影", within: null, scrape: true }],
          scannedAt: Date.now(),
        }),
      },
      "https://ext.example/browse-delay.js",
    ),
    modules: {
      "ntv-native": {
        "LibraryFiles.load": () => null,
        "LibraryFiles.save": () => undefined,
      },
    },
    network: {
      ...DOUBAN_NETWORK,
      "https://browse.example/list": () => ({ body: String(++browseCalls), delay: browseDelay }),
    },
  });

  await app.press("role:tab[片库]");
  await app.press("role:button[片库目录]");
  await app.waitFor("role:button[重新扫描]");
  const trashIdleX = app.layout("role:button[移除电影]")!.x;

  // Fast scan (80ms < 300ms): row spinner never flashes and trailing trash button never moves
  browseDelay = 80;
  await app.press("role:button[重新扫描]");
  await app.wait(60);
  expect(app.count("label:加载中")).toBe(0);
  await app.waitUntil(() => browseCalls === 1 && !app.accessibility("role:button[重新扫描]")?.busy);
  expect(app.count("label:加载中")).toBe(0);
  expect(app.layout("role:button[移除电影]")!.x).toBe(trashIdleX);

  // Slow scan (1200ms > 300ms): per-row spinner overlays within the badge's footprint without shifting neighbors
  browseDelay = 1200;
  await app.press("role:button[重新扫描]");
  await app.wait(350);
  await app.waitUntil(() => app.count("label:加载中") >= 2);
  expect(app.layout("role:button[移除电影]")!.x).toBe(trashIdleX);
  await app.waitUntil(() => browseCalls === 2 && !app.accessibility("role:button[重新扫描]")?.busy);
  await app.wait(450);
  expect(app.count("label:加载中")).toBe(0);
  expect(app.layout("role:button[移除电影]")!.x).toBe(trashIdleX);
});

test("影视详情显示「简介」板块标题与可访问展开按钮，首页可导航板块撑满宽度，种子设置不重复分组标题", async () => {
  const longIntro = "一场关于希望、坚持与自由的漫长故事。".repeat(8);
  const app = await openApp({
    width: 390,
    network: {
      ...DOUBAN_NETWORK,
      "https://m.douban.com/rexxar/api/v2/movie/1292052": {
        body: {
          id: "1292052",
          title: "肖申克的救赎",
          year: "1994",
          intro: longIntro,
          genres: ["剧情", "犯罪"],
          countries: ["美国"],
          durations: ["142分钟"],
          rating: { value: 9.7 },
          pic: { large: "https://img3.doubanio.com/view/photo/m_ratio_poster/public/p1.jpg" },
        },
      },
    },
    modules: {
      "ntv-torrent": {
        "Torrent.configure": () => undefined,
      },
    },
  });

  // Home navigable SectionHeader spans full inner width (390 - 2*16 = 358) so the chevron aligns to the right edge
  await app.waitFor("role:button[查看全部，豆瓣电影 Top250]");
  const headerBox = app.layout("role:button[查看全部，豆瓣电影 Top250]")!;
  expect(headerBox.x).toBe(16);
  expect(headerBox.width).toBe(358);

  // Detail page (portrait): shows "简介" section header and accessible expand/collapse toggle
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("role:header[简介]");
  await app.waitFor("role:button[更多]");
  await app.press("role:button[更多]");
  await app.waitFor("role:button[收起]");

  // TorrentSettings: no duplicate "引擎模式" section heading above the SelectRow
  await app.back();
  await openMine(app, "种子与 P2P");
  await app.waitFor("DHT");
  expect(app.texts().filter((txt) => txt === "引擎模式").length).toBe(1);

  // Mine list: "关于" sits at the very end below "打开链接", "备份与同步" and "语言"
  await app.back();
  const mineTexts = app.texts();
  expect(mineTexts.indexOf("关于")).toBeGreaterThan(mineTexts.indexOf("打开链接"));
  expect(mineTexts.indexOf("关于")).toBeGreaterThan(mineTexts.indexOf("语言"));
});
