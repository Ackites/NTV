// Flow tests (phone form): scraping (filling in posters for a cloud drive type source that only has file names),
// the library poster/landscape wall, unscraped tap flows, HoldMenu cover management, visible-only lazy cover extraction,
// and per-root scrape toggles in LibraryFolders. The shared fake data and stand-ins are in fixtures.ts.
import { expect, test } from "nsh/test";
import { coverKeyForEntry } from "../lib/non-catalog";
import {
  DOUBAN,
  DOUBAN_NETWORK,
  fakeCovers,
  makePlugin,
  openApp,
  openShawshank,
  subscribed,
  TINY_JPEG_BASE64,
} from "./fixtures";

const NAMES_ONLY = makePlugin({
  id: "names",
  name: "文件盘",
  provides: "source",
  body: [
    "export const source = {",
    '  search(kw) { return { items: [{ id: "1", title: "肖申克的救赎", year: "1994", kind: "movie", remarks: "原画" }], hasMore: false }; },',
    '  detail(id) { return { id, title: "肖申克的救赎", lines: [{ name: "原画", episodes: [{ name: "正片", url: "https://cdn.example/1.mkv" }] }] }; },',
    "};",
  ],
});

const POSTER = "https://img3.doubanio.com/view/photo/m_ratio_poster/public/p9.jpg";

/** The stand-in for the library index file: reading gives nothing and writing is recorded. */
function libraryFiles() {
  const saved: string[] = [];
  return {
    saved,
    module: { "LibraryFiles.load": () => null, "LibraryFiles.save": (text: string) => void saved.push(text) },
  };
}

test("选择播放源：没有海报的片子按片名在首页来源里刮一张海报，刮过的不再刮", async () => {
  let searches = 0;
  const files = libraryFiles();
  const app = await openApp({
    storage: subscribed(NAMES_ONLY, { "ntv.instances.v1": JSON.stringify([{ id: "n", plugin: "names", name: "文件盘", config: {} }]) }, "https://ext.example/names.js"),
    modules: { "ntv-native": files.module },
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: () => {
        searches += 1;
        return {
          body: {
            total: 1,
            items: [{ layout: "subject", target_type: "movie", target: { id: "1292052", title: "肖申克的救赎", year: "1994", cover_url: POSTER, rating: { count: 10, value: 9.7 } } }],
          },
        };
      },
    },
  });
  await openShawshank(app);
  await app.press("role:button[更换播放源]");
  await app.waitFor("文件盘");
  await app.waitUntil(() => searches === 1);
  // The scrape result goes into the library index (merged into one write within a second)
  await app.waitUntil(() => files.saved.length > 0, { timeout: 5000 });
  const index = JSON.parse(files.saved[files.saved.length - 1]);
  const result = Object.values(index.scrapes)[0] as { catalog: string; media: { id: string; poster: string } };
  expect(result.catalog).toBe("douban");
  expect(result.media.id).toBe("movie/1292052");
  expect(result.media.poster).toContain("p9.jpg");
  // Coming back uses the recorded result without searching again
  await app.back();
  await app.press("role:button[更换播放源]");
  await app.waitFor("文件盘");
  expect(searches).toBe(1);
});

/** A Chinese name scribbled on a folder (which Douban cannot find) whose alternative title recognized by the plugin is the real one. */
const ALIASED = NAMES_ONLY.replace("// @id names", "// @id aliased").replace(
  '{ id: "1", title: "肖申克的救赎", year: "1994", kind: "movie", remarks: "原画" }',
  '{ id: "1", title: "刺激1995", aliases: ["肖申克的救赎"], year: "1994", kind: "movie", remarks: "原画" }',
);

test("刮削：片名搜不到时用插件认出的又名搜（英文名、文件夹名）", async () => {
  const keywords: string[] = [];
  const files = libraryFiles();
  const app = await openApp({
    storage: subscribed(ALIASED, { "ntv.instances.v1": JSON.stringify([{ id: "n", plugin: "aliased", name: "文件盘", config: {} }]) }, "https://ext.example/aliased.js"),
    modules: { "ntv-native": files.module },
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: (request: { url: string }) => {
        const q = new URL(request.url).searchParams.get("q") ?? "";
        keywords.push(q);
        return {
          body: q.includes("肖申克")
            ? { total: 1, items: [{ layout: "subject", target_type: "movie", target: { id: "1292052", title: "肖申克的救赎", year: "1994", cover_url: POSTER, rating: { count: 10, value: 9.7 } } }] }
            : { total: 0, items: [] },
        };
      },
    },
  });
  await openShawshank(app);
  await app.press("role:button[更换播放源]");
  await app.waitFor("刺激1995");
  // The title is searched first and the alternative title then finds it, recording the scrape (whose poster replaces the old one)
  await app.waitUntil(() => keywords.includes("肖申克的救赎"));
  expect(keywords.indexOf("刺激1995")).toBeLessThan(keywords.indexOf("肖申克的救赎"));
  await app.waitUntil(() => files.saved.length > 0, { timeout: 5000 });
  const index = JSON.parse(files.saved[files.saved.length - 1]);
  const result = Object.values(index.scrapes)[0] as { media: { id: string; poster: string } };
  expect(result.media.id).toBe("movie/1292052");
  expect(result.media.poster).toContain("p9.jpg");
});

const DRIVE = makePlugin({
  id: "lib",
  name: "片库网盘",
  provides: "source",
  meta: ["// @field site text 站点"],
  body: [
    "const MOVIES = { a: [['f1', '肖申克的救赎', '1994'], ['h1', '家庭录像', '2020']], b: [['x9', '肖申克的救赎', '1994']] };",
    "export const source = {",
    "  search() { return { items: [], hasMore: false }; },",
    "  detail(id) { return { id, title: id, lines: [{ name: '原画', episodes: [{ name: '正片', url: 'https://cdn.example/' + config.site + '/' + id + '.mkv' }] }] }; },",
    "  browse(path) {",
    "    if (path === '') return { folders: [{ path: 'movies', name: '电影' }, { path: 'docs', name: '纪录片' }] };",
    "    if (path === 'docs') return { items: [{ id: 'd1', title: '地球脉动', year: '2006', kind: 'tv' }] };",
    "    if (path === 'movies') return { items: MOVIES[config.site].map(([id, title, year]) => ({ id, title, year, kind: 'movie', remarks: '原画' })) };",
    "    return null;",
    "  },",
    "};",
  ],
});

/** Douban search: only "肖申克" is found. */
const DOUBAN_SEARCH = {
  [`${DOUBAN}/search/*`]: (request: { url: string }) => ({
    body: decodeURIComponent(request.url).includes("肖申克")
      ? {
          total: 1,
          items: [{ layout: "subject", target_type: "movie", target: { id: "1292052", title: "肖申克的救赎", year: "1994", cover_url: POSTER, rating: { count: 10, value: 9.7 } } }],
        }
      : { total: 0, items: [] },
  }),
};

/** Picks one source's "电影" directory in the library and adds it. */
async function addMovies(app: Awaited<ReturnType<typeof openApp>>, source: string) {
  await app.waitFor(source);
  await app.press(source);
  await app.waitFor("电影");
  await app.press("电影");
  await app.waitFor("影片");
  await app.press("role:button[添加这个目录]");
}

test("片库：选目录、扫描、刮削成海报墙；几个来源的同一部片选从哪个播；没刮到的手动选影视", async () => {
  const files = libraryFiles();
  const app = await openApp({
    storage: subscribed(
      DRIVE,
      {
        "ntv.instances.v1": JSON.stringify([
          { id: "a", plugin: "lib", name: "网盘甲", config: { site: "a" } },
          { id: "b", plugin: "lib", name: "网盘乙", config: { site: "b" } },
        ]),
      },
      "https://ext.example/lib.js",
    ),
    modules: { "ntv-native": files.module },
    network: { ...DOUBAN_NETWORK, ...DOUBAN_SEARCH },
  });
  await app.press("role:tab[片库]");
  expect(app.count("role:tab[电影]")).toBe(0);
  expect(app.count("role:button[片库目录]")).toBe(0);
  expect(app.count("role:button[添加目录]")).toBe(1);
  await app.press("role:button[添加目录]");
  await app.waitFor("网盘乙");
  await addMovies(app, "网盘甲");
  // Back in the library: the scraped film has a poster and the unscraped one a text poster
  await app.waitFor("label:肖申克的救赎");
  await app.waitFor("label:家庭录像");

  await app.press("role:button[片库目录]");
  await app.waitFor("2 部");
  await app.press("role:button[重新扫描]");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.library.v1"] ?? "{}").scannedAt > 0);
  await app.press("role:button[添加目录]");
  await addMovies(app, "网盘乙");
  await app.waitFor("网盘乙");
  await app.back();
  // The Shawshank Redemption on both sources gathers into one poster
  await app.waitFor("2 个来源");
  await app.press("label:肖申克的救赎");
  await app.waitFor("选择播放源");
  await app.press("网盘乙");
  // Entering the Douban detail with the picked source
  await app.waitFor("label:更换播放源，当前：网盘乙 · 原画");
  const bindings = JSON.parse(app.storage()["ntv.bindings.v2"] ?? "{}");
  expect(bindings["douban|movie/1292052"]).toEqual({ instance: "b", itemId: "x9", title: "肖申克的救赎" });

  // Tapping an unscraped single-video tile plays directly in Player (no longer forced into manual match)
  await app.back();
  await app.press("label:家庭录像");
  await app.waitFor("网盘甲 · 正片");
  await app.back();
  await app.waitFor("label:家庭录像");

  // Manual match stays in HoldMenu: pick Shawshank by hand and watch it gather into 3 sources
  await app.longPress("label:家庭录像");
  await app.press("更正匹配");
  await app.waitFor("选择影片");
  await app.press("role:button[清除]");
  await app.type("label:搜索影片", "肖申克");
  await app.submit("label:搜索影片");
  await app.press("label:肖申克的救赎");
  await app.waitFor("3 个来源");
  // The manual pick is written into the library index
  await app.waitUntil(() => files.saved.some((t) => JSON.parse(t).entries.some((e: { itemId: string; manual: unknown }) => e.itemId === "h1" && e.manual)), { timeout: 5000 });
});

test("片库：嵌套的目录——上面的目录已添加时下面的显示“已包含”；后加的上层目录跳过已添加的子目录；删掉子目录时影片交给上层目录", async () => {
  const files = libraryFiles();
  const app = await openApp({
    storage: subscribed(
      DRIVE,
      { "ntv.instances.v1": JSON.stringify([{ id: "a", plugin: "lib", name: "网盘甲", config: { site: "a" } }]) },
      "https://ext.example/lib.js",
    ),
    modules: { "ntv-native": files.module },
    network: { ...DOUBAN_NETWORK, ...DOUBAN_SEARCH },
  });
  await app.press("role:tab[片库]");
  await app.press("role:button[添加目录]");
  // The "电影" subdirectory is added first
  await addMovies(app, "网盘甲");
  await app.waitFor("label:肖申克的救赎");

  // The root is added after: scanning skips the added "电影" and finds only the documentary
  await app.press("role:button[片库目录]");
  await app.waitFor("2 部");
  await app.press("role:button[添加目录]");
  await app.waitFor("网盘甲");
  await app.press("网盘甲");
  await app.waitFor("纪录片");
  await app.press("role:button[添加这个目录]");
  await app.waitFor("1 部");
  await app.waitFor("2 部");
  const roots = () => (JSON.parse(app.storage()["ntv.library.v1"] ?? "{}").roots ?? []) as { path: string; within: string | null }[];
  await app.waitUntil(() => roots().some((r) => r.path === "movies" && r.within === ""), { timeout: 5000 });

  // With the root added, "纪录片" reads "已包含" and cannot be tapped
  await app.press("role:button[添加目录]");
  await app.waitFor("网盘甲");
  await app.press("网盘甲");
  await app.waitFor("纪录片");
  await app.press("纪录片");
  await app.waitFor("role:button[已包含]");
  await app.back();
  await app.back();
  await app.back();

  // Deleting "电影" hands its films to the root, which rescans to 3 films
  app.onDialog((d) => (d.title === "从片库移除“电影”？" ? "移除" : null));
  await app.press("role:button[移除电影]");
  await app.waitFor("3 部");
  expect(roots().map((r) => r.path)).toEqual([""]);
  const index = () => JSON.parse(files.saved[files.saved.length - 1] ?? "{}");
  await app.waitUntil(() => (index().entries ?? []).filter((e: { root: string }) => e.root === "").length === 3, { timeout: 5000 });
});

/** Source containing a scraped movie, a single-file unscraped video, and a multi-file unscraped folder. */
const MIXED_DRIVE = makePlugin({
  id: "mixed-lib",
  name: "混合盘",
  provides: "source",
  body: [
    "export const source = {",
    "  search() { return { items: [], hasMore: false }; },",
    "  detail(id) {",
    "    if (id === 'multi1') {",
    "      return {",
    "        id, title: '旅行合集',",
    "        lines: [{ name: '原画', episodes: [",
    "          { name: '第一天', url: 'https://cdn.example/trip/day1.mkv' },",
    "          { name: '第二天', url: 'https://cdn.example/trip/day2.mkv' },",
    "        ] }],",
    "      };",
    "    }",
    "    return {",
    "      id, title: id === 'solo1' ? '家庭单集' : '肖申克的救赎',",
    "      lines: [{ name: '原画', episodes: [{ name: '正片', url: 'https://cdn.example/' + id + '.mkv' }] }],",
    "    };",
    "  },",
    "  browse(path) {",
    "    if (path === 'mix') {",
    "      return { items: [",
    "        { id: 'mov1', title: '肖申克的救赎', year: '1994', kind: 'movie', remarks: '原画' },",
    "        { id: 'solo1', title: '家庭单集', year: '2024', remarks: '4K' },",
    "        { id: 'multi1', title: '旅行合集', year: '2023', remarks: '2集' },",
    "      ] };",
    "    }",
    "    return { folders: [{ path: 'mix', name: '混合目录' }] };",
    "  },",
    "};",
  ],
});

function preloadedMixedIndex() {
  const now = Date.now();
  return JSON.stringify({
    version: 1,
    entries: [
      { instance: "m", itemId: "mov1", title: "肖申克的救赎", aliases: [], year: "1994", kind: "movie", remarks: "原画", poster: null, root: "mix", addedAt: now - 3000, manual: null },
      { instance: "m", itemId: "solo1", title: "家庭单集", aliases: [], year: "2024", kind: null, remarks: "4K", poster: null, root: "mix", addedAt: now - 2000, manual: null },
      { instance: "m", itemId: "multi1", title: "旅行合集", aliases: [], year: "2023", kind: null, remarks: "2集", poster: null, root: "mix", addedAt: now - 1000, manual: null },
    ],
    scrapes: {
      "douban|肖申克的救赎|1994|movie": {
        catalog: "douban",
        media: { id: "movie/1292052", kind: "movie", title: "肖申克的救赎", originalTitle: null, poster: POSTER, backdrop: null, year: "1994", rating: 9.7 },
        season: null,
        at: now,
      },
      "douban|家庭单集|2024|": { catalog: "douban", media: null, season: null, at: now },
      "douban|旅行合集|2023|": { catalog: "douban", media: null, season: null, at: now },
    },
  });
}

test("片库：其他筛选与16:9横卡、单文件直进播放、多文件进详情、长按自定义/恢复封面、目录刮削开关", async () => {
  const covers = fakeCovers();
  let saveShouldFail = false;
  const origSaveCustom = covers.module["Covers.saveCustom"];
  covers.module["Covers.saveCustom"] = (key: string, b64: string) =>
    saveShouldFail ? { ok: false, bytes: 0 } : origSaveCustom(key, b64);

  const indexText = preloadedMixedIndex();
  const files = {
    saved: [] as string[],
    module: { "LibraryFiles.load": () => indexText, "LibraryFiles.save": (text: string) => void files.saved.push(text) },
  };
  const storage = subscribed(
    MIXED_DRIVE,
    {
      "ntv.instances.v1": JSON.stringify([{ id: "m", plugin: "mixed-lib", name: "混合盘", config: {} }]),
      "ntv.library.v1": JSON.stringify({
        roots: [{ instance: "m", path: "mix", name: "混合目录", within: null, scrape: true }],
        scannedAt: Date.now(),
      }),
    },
    "https://ext.example/mixed.js",
  );

  const app = await openApp({
    storage,
    modules: { "ntv-native": files.module, "ntv-player": covers.module },
    network: { ...DOUBAN_NETWORK, ...DOUBAN_SEARCH },
  });

  await app.press("role:tab[片库]");
  await app.waitFor("label:肖申克的救赎");
  await app.waitFor("label:家庭单集");
  await app.waitFor("label:旅行合集");
  await app.waitFor("role:tab[其他]");
  expect(app.count("role:button[重新扫描]")).toBe(0);
  await app.setViewport(320, 640);
  const last = app.layout("role:tab[其他]")!;
  const folders = app.layout("role:button[片库目录]")!;
  expect(last.width).toBeGreaterThanOrEqual(48);
  expect(last.x + last.width).toBeLessThanOrEqual(folders.x);
  expect(folders.x + folders.width).toBeLessThanOrEqual(320);

  // Mixed scraped + unscraped under "全部" stays in 2:3 portrait layout (height > width).
  const portraitBox = app.layout("label:家庭单集");
  expect(portraitBox).not.toBeNull();
  expect(portraitBox!.height).toBeGreaterThan(portraitBox!.width);

  // Visible unscraped tiles trigger lazy video cover extraction; scraped movie with catalog poster does NOT.
  const soloKey = coverKeyForEntry("m", "solo1");
  const multiKey = coverKeyForEntry("m", "multi1");
  const movKey = coverKeyForEntry("m", "mov1");
  await app.waitUntil(() => covers.extracted.some((r) => r.key === soloKey));
  await app.waitUntil(() => covers.extracted.some((r) => r.key === multiKey));
  expect(covers.extracted.some((r) => r.key === movKey)).toBe(false);

  // Switch to "其他" filter: hides scraped movie and switches to 16:9 horizontal cards (width > height).
  await app.press("role:tab[其他]");
  expect(app.accessibility("role:tab[其他]")?.selected).toBe(true);
  expect(app.accessibility("role:tab[全部]")?.selected).toBe(false);
  await app.waitUntil(() => app.count("label:肖申克的救赎") === 0);
  await app.waitFor("label:家庭单集");
  await app.waitFor("label:旅行合集");
  const landscapeBox = app.layout("label:家庭单集");
  expect(landscapeBox).not.toBeNull();
  expect(landscapeBox!.width).toBeGreaterThan(landscapeBox!.height);

  // Tap unscraped single-video tile -> navigates straight to Player.
  await app.press("label:家庭单集");
  await app.waitFor("混合盘 · 正片");
  await app.back();
  await app.waitFor("label:旅行合集");

  // Tap unscraped multi-file folder -> opens non-catalog MediaDetail (not Player).
  await app.press("label:旅行合集");
  await app.waitFor("旅行合集");
  expect(app.count("role:button[播放设置]")).toBe(0);
  await app.back();
  await app.waitFor("label:家庭单集");

  // HoldMenu -> Open details on single-video tile opens MediaDetail instead of auto-playing.
  await app.longPress("label:家庭单集");
  await app.waitFor("详情");
  await app.waitFor("自定义封面");
  expect(app.count("恢复默认封面")).toBe(0);
  await app.press("详情");
  await app.waitFor("家庭单集");
  expect(app.count("role:button[播放设置]")).toBe(0);
  await app.back();
  await app.waitFor("label:家庭单集");

  // HoldMenu -> Custom cover: picks image via Picker.pickFiles, saves via saveCustomCover, shows updated toast.
  const jpegBytes = new Uint8Array(Buffer.from(TINY_JPEG_BASE64, "base64"));
  app.onPick(() => [{ name: "cover.jpg", type: "image/jpeg", data: jpegBytes }]);
  await app.longPress("label:家庭单集");
  await app.press("自定义封面");
  await app.waitUntil(() => covers.saved.some((s) => s.key === soloKey));
  expect(covers.saved.find((s) => s.key === soloKey)?.imageBase64).toBe(TINY_JPEG_BASE64);
  expect(app.picks()[0].filters).toEqual([{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp"] }]);
  await app.waitFor("封面已更新");

  // Now Reset cover appears in HoldMenu and clears custom override cleanly.
  await app.longPress("label:家庭单集");
  await app.waitFor("恢复默认封面");
  await app.press("恢复默认封面");
  await app.waitUntil(() => covers.removed.includes(soloKey));
  await app.waitFor("封面已更新");

  // After reset, Reset cover disappears again; failing save surfaces cover_failed toast.
  saveShouldFail = true;
  app.onPick(() => [{ name: "bad.jpg", type: "image/jpeg", data: jpegBytes }]);
  await app.longPress("label:家庭单集");
  expect(app.count("恢复默认封面")).toBe(0);
  await app.press("自定义封面");
  await app.waitFor("封面设置失败：失败");
  saveShouldFail = false;

  // LibraryFolders: per-root scrape Toggle updates store/library.ts and switches all entries to unscraped 16:9 under "全部".
  await app.press("role:button[片库目录]");
  await app.waitFor("混合目录");
  await app.waitFor("影视刮削");
  const scrapeSwitch = "role:switch[影视刮削 · 混合目录]";
  expect(app.accessibility(scrapeSwitch)?.checked).toBe("true");
  // Zero explanatory copy on LibraryFolders.
  for (const line of app.texts()) {
    expect(line).not.toMatch(/[。！？]|说明|提示|用于/);
  }
  await app.press(scrapeSwitch);
  await app.waitUntil(() => {
    const saved = JSON.parse(app.storage()["ntv.library.v1"] ?? "{}");
    return saved.roots?.[0]?.scrape === false;
  });
  expect(app.accessibility(scrapeSwitch)?.checked).toBe("false");

  // Returning to Library under "全部": all tiles are now unscraped so the wall auto-switches to 16:9 landscape!
  await app.back();
  await app.press("role:tab[全部]");
  await app.waitFor("label:肖申克的救赎");
  const allUnscrapedBox = app.layout("label:肖申克的救赎");
  expect(allUnscrapedBox).not.toBeNull();
  expect(allUnscrapedBox!.width).toBeGreaterThan(allUnscrapedBox!.height);

  // Re-enable scraping on the root -> persists scrape: true and restores portrait poster wall.
  await app.press("role:button[片库目录]");
  await app.press(scrapeSwitch);
  await app.waitUntil(() => {
    const saved = JSON.parse(app.storage()["ntv.library.v1"] ?? "{}");
    return saved.roots?.[0]?.scrape === true;
  });
  await app.back();
  await app.waitFor("label:肖申克的救赎");
  const restoredPortraitBox = app.layout("label:肖申克的救赎");
  expect(restoredPortraitBox).not.toBeNull();
  expect(restoredPortraitBox!.height).toBeGreaterThan(restoredPortraitBox!.width);
});

test("片库：大量未刮削条目仅对当前可见单元格触发封面提取（不提前扫描屏外条目）", async () => {
  const covers = fakeCovers();
  const now = Date.now();
  const entries = Array.from({ length: 48 }, (_, i) => ({
    instance: "bulk",
    itemId: `clip-${i}`,
    title: `录像 ${String(i + 1).padStart(2, "0")}`,
    aliases: [],
    year: "2025",
    kind: null,
    remarks: null,
    poster: null,
    root: "clips",
    addedAt: now - i * 1000,
    manual: null,
  }));
  const bulkPlugin = makePlugin({
    id: "bulk-src",
    name: "大盘",
    provides: "source",
    body: [
      "export const source = {",
      "  search() { return { items: [], hasMore: false }; },",
      "  detail(id) { return { id, title: id, lines: [{ name: '原画', episodes: [{ name: '正片', url: 'https://cdn.example/' + id + '.mkv' }] }] }; },",
      "};",
    ],
  });
  const indexJson = JSON.stringify({ version: 1, entries, scrapes: {} });
  const files = {
    module: { "LibraryFiles.load": () => indexJson, "LibraryFiles.save": () => {} },
  };
  const app = await openApp({
    storage: subscribed(
      bulkPlugin,
      {
        "ntv.instances.v1": JSON.stringify([{ id: "bulk", plugin: "bulk-src", name: "大盘", config: {} }]),
        "ntv.library.v1": JSON.stringify({
          roots: [{ instance: "bulk", path: "clips", name: "录像", within: null, scrape: false }],
          scannedAt: now,
        }),
      },
      "https://ext.example/bulk.js",
    ),
    modules: { "ntv-native": files.module, "ntv-player": covers.module },
    network: DOUBAN_NETWORK,
  });

  await app.press("role:tab[片库]");
  await app.waitFor("label:录像 01");
  await app.waitUntil(() => covers.extracted.length > 0);
  await app.wait(250);
  // Virtualized list extracts only visible/overscan items, never eagerly scanning all 48 entries.
  expect(covers.extracted.length).toBeGreaterThan(0);
  expect(covers.extracted.length).toBeLessThan(entries.length);
  expect(covers.extracted.some((r) => r.key === coverKeyForEntry("bulk", "clip-47"))).toBe(false);
});
