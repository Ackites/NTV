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
    module: { "LibraryFiles.load": () => null, "LibraryFiles.save": (text: string) => void saved.push(text) },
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
