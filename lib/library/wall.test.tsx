// The library's pure logic: aggregating the poster wall, scanning directories level by level and merging the films scanned into the index.
import type { SourceItem } from "ntv-native";
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import type { LibraryEntry, ScrapedMedia } from "../../store/library-index";
import { buildWall, type Resolution } from "./wall";
import { MAX_DEPTH, merged, walk } from "./walk";

const entry = (instance: string, itemId: string, title: string, more: Partial<LibraryEntry> = {}): LibraryEntry => ({
  instance,
  itemId,
  title,
  aliases: [],
  year: null,
  kind: "movie",
  remarks: null,
  poster: null,
  root: "",
  addedAt: 0,
  manual: null,
  ...more,
});
const media = (id: string, title: string, more: Partial<ScrapedMedia> = {}): ScrapedMedia => ({
  id,
  kind: "movie",
  title,
  originalTitle: null,
  year: "1994",
  rating: 9.7,
  poster: `https://img/${id}.jpg`,
  backdrop: null,
  ...more,
});

test("海报墙：同一部影视的几个来源聚成一张，没刮到的按片名聚，按最近添加排", () => {
  setLocale("zh-CN");
  const shawshank = media("movie/1", "肖申克的救赎");
  const found: Record<string, Resolution> = {
    "a|f1": { catalog: "douban", media: shawshank, season: null },
    "b|x9": { catalog: "douban", media: shawshank, season: null },
    "a|f2": { catalog: "douban", media: null, season: null },
    "b|y2": { catalog: "douban", media: null, season: null },
    "a|s2": { catalog: "tmdb", media: media("tv/5", "庆余年", { kind: "tv" }), season: 2 },
  };
  const tiles = buildWall(
    [
      entry("a", "f1", "肖申克的救赎", { addedAt: 10 }),
      entry("b", "x9", "The Shawshank Redemption", { addedAt: 5 }),
      // Two nested directories both found the same film: counted once
      entry("a", "f1", "肖申克的救赎", { addedAt: 10, root: "d/sub" }),
      entry("a", "f2", "家庭录像 2020", { addedAt: 30, poster: "https://drive/thumb.jpg" }),
      entry("b", "y2", "家庭录像  2020", { addedAt: 20 }),
      entry("a", "s2", "庆余年 第二季", { kind: "tv", addedAt: 1 }),
      entry("a", "new", "还没刮的", { addedAt: 40 }),
    ],
    (e) => found[`${e.instance}|${e.itemId}`],
  );
  expect(tiles.map((t) => [t.title, t.entries.length, t.pending])).toEqual([
    ["还没刮的", 1, true],
    ["家庭录像 2020", 2, false],
    ["肖申克的救赎", 2, false],
    ["庆余年 第 2 季", 1, false],
  ]);
  const movie = tiles[2];
  expect(movie.addedAt).toBe(5);
  expect([movie.poster, movie.posterCatalog]).toEqual(["https://img/movie/1.jpg", "douban"]);
  // Not scraped: the source's own poster is used, without a Referer
  expect([tiles[1].poster, tiles[1].posterCatalog, tiles[1].match]).toEqual(["https://drive/thumb.jpg", null, null]);
  expect(tiles[3].match?.season).toBe(2);
});

const item = (id: string, title = id): SourceItem => ({ id, title, aliases: [], ids: {}, people: [] }) as unknown as SourceItem;

test("扫描：一层层往下列，同一个目录只列一次；子目录列不出时跳过并标为没列全，根目录列不出时报错", async () => {
  setLocale("zh-CN");
  const tree: Record<string, { folders: { path: string }[]; items: SourceItem[] } | "fail"> = {
    "": { folders: [{ path: "a" }, { path: "b" }], items: [item("root-movie")] },
    a: { folders: [{ path: "a/x" }, { path: "b" }], items: [item("m1")] },
    b: "fail",
    "a/x": { folders: [], items: [item("m2"), item("m1")] },
  };
  const listed: string[] = [];
  const browse = async (path: string) => {
    listed.push(path);
    const node = tree[path];
    if (node === "fail") throw new Error("网络错误");
    return node ?? null;
  };
  const r = await walk(browse, "");
  expect(r.items.map((i) => i.id)).toEqual(["root-movie", "m1", "m2"]);
  expect(r.complete).toBe(false);
  expect(listed).toEqual(["", "a", "b", "a/x"]);
  await expect(walk(browse, "b")).rejects.toThrow("网络错误");
  const ok = await walk(browse, "a/x");
  expect(ok.complete).toBe(true);
});

test("扫描：遇到别的片库目录时跳过（由它自己扫）、记在 skipped 里，不算没列全", async () => {
  setLocale("zh-CN");
  const tree: Record<string, { folders: { path: string }[]; items: SourceItem[] }> = {
    "": { folders: [{ path: "child" }, { path: "a" }], items: [] },
    child: { folders: [], items: [item("in-child")] },
    a: { folders: [{ path: "child" }], items: [item("in-a")] },
  };
  const listed: string[] = [];
  const r = await walk(async (path) => (listed.push(path), tree[path]), "", new Set(["child"]));
  expect(r.items.map((i) => i.id)).toEqual(["in-a"]);
  expect([r.skipped, r.complete]).toEqual([["child"], true]);
  expect(listed).toEqual(["", "a"]);
});

test("扫描：超过最多层数时停下、标为没列全", async () => {
  setLocale("zh-CN");
  const deep = async (path: string) => ({ folders: [{ path: `${path}/d` }], items: [item(path || "top")] });
  const r = await walk(deep, "");
  expect(r.items.length).toBe(MAX_DEPTH + 1);
  expect(r.complete).toBe(false);
});

test("并进索引：保留第一次扫到的时间与手动选的匹配；列全时以这次为准，没列全时这次没见到的保留；别的目录不动", () => {
  setLocale("zh-CN");
  const manual = { catalog: "douban", media: media("movie/1", "肖申克的救赎"), season: null };
  const before = [
    entry("a", "keep", "老片", { root: "r", addedAt: 1, manual }),
    entry("a", "gone", "删掉的", { root: "r", addedAt: 2 }),
    entry("a", "other", "别的目录", { root: "r2", addedAt: 3 }),
    entry("b", "keep", "别的播放源", { root: "r", addedAt: 4 }),
  ];
  const scanned = [item("keep", "老片"), item("fresh", "新片")];
  const full = merged(before, { instance: "a", path: "r" }, scanned, true, 100);
  expect(full.map((e) => [e.instance, e.itemId, e.addedAt])).toEqual([
    ["a", "other", 3],
    ["b", "keep", 4],
    ["a", "keep", 1],
    ["a", "fresh", 100],
  ]);
  expect(full.find((e) => e.itemId === "keep" && e.instance === "a")?.manual).toEqual(manual);
  const partial = merged(before, { instance: "a", path: "r" }, scanned, false, 100);
  expect(partial.map((e) => e.itemId)).toContain("gone");
});
