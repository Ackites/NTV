// Flow tests (phone form): scraping (filling in posters for a cloud drive type source that only has file names) and the library. The shared fake data and stand-ins are in fixtures.ts.
import { expect, open, test } from "nsh/test";
import { APP, DOUBAN, DOUBAN_NETWORK, subscribed } from "./fixtures";

/** A source with file names only (no posters) returning a film of the same title whatever is searched. */
const NAMES_ONLY = [
  "// ==NTVPlugin==",
  "// @id names",
  "// @name 文件盘",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// ==/NTVPlugin==",
  "export const source = {",
  '  search(kw) { return { items: [{ id: "1", title: "肖申克的救赎", year: "1994", kind: "movie", remarks: "原画" }], hasMore: false }; },',
  '  detail(id) { return { id, title: "肖申克的救赎", lines: [{ name: "原画", episodes: [{ name: "正片", url: "https://cdn.example/1.mkv" }] }] }; },',
  "};",
].join("\n");

const POSTER = "https://img3.doubanio.com/view/photo/m_ratio_poster/public/p9.jpg";

/** The stand-in for the library index file: reading gives nothing and writing is recorded. */
function libraryFiles() {
  const saved: string[] = [];
  return {
    saved,
    module: { "LibraryFiles.load": () => null, "LibraryFiles.save": (_dir: string | null, text: string) => void saved.push(text) },
  };
}

test("选择播放源：没有海报的片子按片名在首页来源里刮一张海报，刮过的不再刮", async () => {
  let searches = 0;
  const files = libraryFiles();
  const app = await open(APP, {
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
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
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
  const app = await open(APP, {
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
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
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

/** Cloud drives supporting a library (two instances, A and B): the root holds "电影" and "纪录片", with A's film directory holding one more unscraped home video. */
const DRIVE = [
  "// ==NTVPlugin==",
  "// @id lib",
  "// @name 片库网盘",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// @field site text 站点",
  "// ==/NTVPlugin==",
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
].join("\n");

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
async function addMovies(app: Awaited<ReturnType<typeof open>>, source: string) {
  await app.waitFor(source);
  await app.press(source);
  await app.waitFor("电影");
  await app.press("电影");
  await app.waitFor("影片");
  await app.press("role:button[添加这个目录]");
}

test("片库：选目录、扫描、刮削成海报墙；几个来源的同一部片选从哪个播；没刮到的手动选影视", async () => {
  const files = libraryFiles();
  const app = await open(APP, {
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
  await app.press("role:button[添加目录]");
  await app.waitFor("网盘乙");
  await addMovies(app, "网盘甲");
  // Back in the library: the scraped film has a poster and the unscraped one a text poster
  await app.waitFor("label:肖申克的救赎");
  await app.waitFor("label:家庭录像");

  await app.press("role:button[片库目录]");
  await app.waitFor("2 部");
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

  // The unscraped one has its media picked by hand and then gathers with the Shawshank Redemption
  await app.back();
  await app.press("label:家庭录像");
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
  const app = await open(APP, {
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
