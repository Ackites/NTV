// The library's pure logic: aggregating the poster wall, scanning directories level by level and merging the films scanned into the index.
import { Catalog, Sources, type Episode, type SourceDetail, type SourceItem } from "ntv-native";
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { nav, type Route } from "../../nav";
import { clearHistory, recordHistory } from "../../store/history";
import { addInstance, allInstances, removeInstance } from "../../store/instances";
import { addRoot, isLibraryRootScrapeEnabled, libraryRoots, removeRoot, setLibraryRootScrape } from "../../store/library";
import { type LibraryEntry, type ScrapedMedia, updateLibraryEntries } from "../../store/library-index";
import {
  coverKeyForDirect,
  coverKeyForEntry,
  DIRECT_CATALOG,
  directMagnetId,
  directPageId,
  directTorrentId,
  directUrlId,
  isDirectCatalog,
  isNonCatalog,
  isNtvCoverUri,
  isSourceCatalog,
  isValidCoverKey,
  NTV_COVER_SCHEME,
  ntvCoverUri,
  parseDirectItemId,
  parseNtvCoverUri,
  SOURCE_CATALOG_PREFIX,
  sourceCatalogKey,
  sourceInstanceFromCatalog,
} from "../non-catalog";
import { openUnscrapedEntry, openUnscrapedTile, singlePlayableTarget } from "./open-unscraped";
import { scrapePending } from "./scan";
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
  expect(tiles.map((t) => [t.title, t.entries.length, t.pending, t.scraped, t.kind])).toEqual([
    ["还没刮的", 1, true, false, "other"],
    ["家庭录像 2020", 2, false, false, "other"],
    ["肖申克的救赎", 2, false, true, "movie"],
    ["庆余年 第 2 季", 1, false, true, "tv"],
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

test("buildWall: scrape=false roots emit kind='other', scraped=false, pending=false while preserving sidecar posters and manual matches", () => {
  setLocale("zh-CN");
  const manualMatch = { catalog: "douban", media: media("movie/7", "手动匹配片"), season: null };
  const cachedCoincidence = { catalog: "douban", media: media("movie/99", "误刮片"), season: null };
  let resolveCalls = 0;

  const tiles = buildWall(
    [
      entry("nas", "clip-1", "20260410", { root: "/home-videos", addedAt: 30, poster: "smb://nas/home-videos/20260410.jpg" }),
      entry("nas", "clip-2", "20260411", { root: "/home-videos", addedAt: 20, manual: manualMatch }),
      entry("nas", "mov-1", "肖申克的救赎", { root: "/movies", addedAt: 10 }),
    ],
    (e) => {
      resolveCalls += 1;
      if (e.manual) return e.manual;
      if (e.itemId === "clip-1") return cachedCoincidence;
      if (e.itemId === "mov-1") return { catalog: "douban", media: media("movie/1", "肖申克的救赎"), season: null };
      return undefined;
    },
    {
      roots: [
        { instance: "nas", path: "/home-videos", scrape: false },
        { instance: "nas", path: "/movies", scrape: true },
      ],
    },
  );

  // `clip-1` under a `scrape: false` root must skip `resolve` completely (not adopt cached coincidence!).
  expect(resolveCalls).toBe(2);
  expect(tiles.map((t) => [t.title, t.kind, t.scraped, t.pending, t.poster, t.posterCatalog])).toEqual([
    ["20260410", "other", false, false, "smb://nas/home-videos/20260410.jpg", null],
    ["手动匹配片", "movie", true, false, "https://img/movie/7.jpg", "douban"],
    ["肖申克的救赎", "movie", true, false, "https://img/movie/1.jpg", "douban"],
  ]);
});

test("lib/non-catalog: catalog classification, direct ID codec, deterministic safe cover keys, and ntv-cover:// validation", () => {
  expect(SOURCE_CATALOG_PREFIX).toBe("source:");
  expect(DIRECT_CATALOG).toBe("direct");
  expect(NTV_COVER_SCHEME).toBe("ntv-cover://");

  const srcCat = sourceCatalogKey("nas-01");
  expect(srcCat).toBe("source:nas-01");
  expect(isSourceCatalog(srcCat)).toBe(true);
  expect(isSourceCatalog("source:")).toBe(false);
  expect(isSourceCatalog("douban")).toBe(false);
  expect(sourceInstanceFromCatalog(srcCat)).toBe("nas-01");
  expect(sourceInstanceFromCatalog("source:")).toBeNull();
  expect(sourceInstanceFromCatalog("direct")).toBeNull();

  expect(isDirectCatalog("direct")).toBe(true);
  expect(isDirectCatalog("torrent")).toBe(false);
  expect(isNonCatalog(srcCat)).toBe(true);
  expect(isNonCatalog("direct")).toBe(true);
  expect(isNonCatalog("douban")).toBe(false);
  expect(isNonCatalog("stremio:abc")).toBe(false);

  const hashUpper = "08ADA5A7A6183AAE1E09D831DF6748D566095A10";
  expect(directUrlId("  https://cdn.example/video.m3u8  ")).toBe("url:https://cdn.example/video.m3u8");
  expect(directPageId("https://site.example/watch/123")).toBe("page:https://site.example/watch/123");
  expect(directMagnetId(`magnet:?xt=urn:btih:${hashUpper}`)).toBe(`magnet:magnet:?xt=urn:btih:${hashUpper}`);
  expect(directTorrentId(hashUpper)).toBe(`torrent:${hashUpper.toLowerCase()}`);

  expect(parseDirectItemId(directUrlId("https://cdn.example/v.mp4"))).toEqual({ kind: "url", value: "https://cdn.example/v.mp4" });
  expect(parseDirectItemId(directPageId("https://site.example/p"))).toEqual({ kind: "page", value: "https://site.example/p" });
  expect(parseDirectItemId(directMagnetId("magnet:?xt=urn:btih:abc"))).toEqual({ kind: "magnet", value: "magnet:?xt=urn:btih:abc" });
  expect(parseDirectItemId(`torrent:${hashUpper}`)).toEqual({ kind: "torrent", value: hashUpper.toLowerCase() });
  for (const invalid of ["", "url:", "page:   ", "magnet:", "torrent:", "unknown:123"]) {
    expect(parseDirectItemId(invalid)).toBeNull();
  }

  // Cover keys: deterministic, distinct across namespaces, and strictly match `[a-zA-Z0-9_-]{1,128}`.
  const k1 = coverKeyForEntry("nas/1", "../../中文 路径/2026.mp4?token=abc");
  const k1Again = coverKeyForEntry("nas/1", "../../中文 路径/2026.mp4?token=abc");
  const k2 = coverKeyForEntry("nas/1", "other.mp4");
  const kd = coverKeyForDirect(directUrlId("https://cdn.example/v.mp4"));
  expect(k1).toBe(k1Again);
  expect(k1).not.toBe(k2);
  expect(k1).not.toBe(kd);
  expect(/^[a-zA-Z0-9_-]{1,128}$/.test(k1)).toBe(true);
  expect(/^[a-zA-Z0-9_-]{1,128}$/.test(kd)).toBe(true);
  expect(isValidCoverKey(k1)).toBe(true);
  expect(isValidCoverKey("../bad")).toBe(false);
  expect(isValidCoverKey("")).toBe(false);
  expect(isValidCoverKey("a".repeat(129))).toBe(false);

  const uri = ntvCoverUri(k1);
  expect(uri).toBe(`ntv-cover://${k1}`);
  expect(parseNtvCoverUri(uri)).toBe(k1);
  expect(isNtvCoverUri(uri)).toBe(true);
  expect(parseNtvCoverUri("ntv-cover://../escape")).toBeNull();
  expect(parseNtvCoverUri("ntv-cover://")).toBeNull();
  expect(parseNtvCoverUri("https://example.com/a.jpg")).toBeNull();
  expect(() => ntvCoverUri("bad/key")).toThrow();
});

test("lib/library/open-unscraped: direct-plays single-line single-episode with resume, opens MediaDetail for multi-episode/multi-line/errors, and respects abort", async () => {
  clearHistory();
  const origDetail = Sources.detail;
  const origPush = nav.push;
  const pushed: Route[] = [];

  const inst = addInstance("webdav", "Home NAS", { url: "https://nas.example/dav/" });
  const sourcesMut = Sources as unknown as Record<string, unknown>;
  const navMut = nav as unknown as Record<string, unknown>;
  navMut.push = (route: Route) => {
    pushed.push(route);
  };

  const ep = (name: string, url: string, playable = true): Episode => ({
    name,
    url,
    playable,
    resolve: false,
    headers: {},
    connections: 1,
    subtitles: [],
  });
  const detailOf = (id: string, title: string, lines: SourceDetail["lines"], poster?: string | null): SourceDetail => ({
    item: { id, title, aliases: [], ids: {}, people: [], poster: poster ?? null } as unknown as SourceItem,
    lines,
  });

  try {
    // Pure singlePlayableTarget edge cases.
    expect(singlePlayableTarget(null)).toBeNull();
    expect(singlePlayableTarget(detailOf("1", "Empty", []))).toBeNull();
    expect(
      singlePlayableTarget(
        detailOf("1", "Unplayable + 1 playable", [
          { name: "Empty", playable: false, episodes: [ep("Bad", "https://not-playable.example/page", false)] },
          { name: "Direct", playable: true, episodes: [ep("Clip", "https://nas.example/clip.mp4", true)] },
        ]),
      ),
    ).toEqual({ line: 1, episode: 0 });
    expect(
      singlePlayableTarget(
        detailOf("1", "Two eps", [{ name: "Direct", playable: true, episodes: [ep("E1", "https://a/1.mp4"), ep("E2", "https://a/2.mp4")] }]),
      ),
    ).toBeNull();

    // 1. Single line + single episode -> direct launch into Player under `source:<instance>` with resume position!
    const singleEntry = entry(inst.id, "clip-1", "Trip 2026", { poster: "ntv-cover://clip_1", year: "2026" });
    recordHistory({
      media: {
        catalog: sourceCatalogKey(inst.id),
        id: "clip-1",
        title: "Trip 2026",
        poster: "ntv-cover://clip_1",
        backdrop: null,
        year: "2026",
        rating: null,
      },
      instance: inst.id,
      itemId: "clip-1",
      lineName: "Direct",
      episodeIndex: 0,
      episodeName: "Trip 2026",
      position: 145,
      duration: 600,
    });
    sourcesMut.detail = async () =>
      detailOf("clip-1", "Trip 2026", [{ name: "Direct", playable: true, episodes: [ep("Trip 2026", "https://nas.example/trip.mp4")] }]);

    const resSingle = await openUnscrapedEntry(singleEntry);
    expect(resSingle).toEqual({ action: "player" });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({
      name: "player",
      instance: inst.id,
      itemId: "clip-1",
      line: 0,
      episode: 0,
      start: 145,
      media: {
        catalog: `source:${inst.id}`,
        id: "clip-1",
        title: "Trip 2026",
        poster: "ntv-cover://clip_1",
      },
    });

    // 2. Multi-episode folder -> pushes non-catalog `media` route with `source:<instance>` and tile poster!
    pushed.length = 0;
    const multiEntry = entry(inst.id, "course-1", "Rust Course", { poster: "https://nas.example/course.jpg" });
    const multiTile = buildWall([multiEntry], () => undefined)[0];
    sourcesMut.detail = async () =>
      detailOf("course-1", "Rust Course", [
        { name: "Direct", playable: true, episodes: [ep("Lesson 1", "https://nas.example/1.mp4"), ep("Lesson 2", "https://nas.example/2.mp4")] },
      ]);
    const resMulti = await openUnscrapedTile(multiTile);
    expect(resMulti).toEqual({ action: "media" });
    expect(pushed).toEqual([
      {
        name: "media",
        catalog: `source:${inst.id}`,
        id: "course-1",
        title: "Rust Course",
        poster: "https://nas.example/course.jpg",
        backdrop: null,
        season: null,
      },
    ]);

    // 3. Multiple playable lines -> pushes `media` route!
    pushed.length = 0;
    sourcesMut.detail = async () =>
      detailOf("multi-line", "Concert", [
        { name: "4K", playable: true, episodes: [ep("Full", "https://nas.example/4k.mp4")] },
        { name: "1080p", playable: true, episodes: [ep("Full", "https://nas.example/1080p.mp4")] },
      ]);
    const resLines = await openUnscrapedEntry(entry(inst.id, "multi-line", "Concert"));
    expect(resLines).toEqual({ action: "media" });
    expect(pushed[0]?.name).toBe("media");

    // 4. Detail error falls back gracefully to `media` route.
    pushed.length = 0;
    sourcesMut.detail = async () => {
      throw new Error("network down");
    };
    const resErr = await openUnscrapedEntry(entry(inst.id, "broken", "Offline Clip"));
    expect(resErr.action).toBe("media");
    expect(pushed[0]).toMatchObject({ name: "media", catalog: `source:${inst.id}`, id: "broken", title: "Offline Clip" });

    // 5. AbortSignal cancels navigation cleanly.
    pushed.length = 0;
    const ac = new AbortController();
    sourcesMut.detail = async () => {
      ac.abort();
      return detailOf("clip-1", "Trip 2026", [{ name: "Direct", playable: true, episodes: [ep("Trip", "https://nas.example/trip.mp4")] }]);
    };
    const resAbort = await openUnscrapedEntry(singleEntry, { signal: ac.signal });
    expect(resAbort).toEqual({ action: "aborted" });
    expect(pushed).toHaveLength(0);
  } finally {
    sourcesMut.detail = origDetail;
    navMut.push = origPush;
    removeInstance(inst.id);
    clearHistory();
  }
});

test("store/library + lib/library/scan: setLibraryRootScrape toggles scrape flag and scrapePending skips scrape=false roots", async () => {
  const origSearch = Catalog.search;
  const searchedKeywords: string[] = [];
  const catalogMut = Catalog as unknown as Record<string, unknown>;
  catalogMut.search = async (_ref: unknown, keyword: string) => {
    searchedKeywords.push(keyword);
    return { items: [], hasMore: false };
  };

  const prevRoots = libraryRoots().slice();
  for (const r of prevRoots) removeRoot(r);

  try {
    addRoot({ instance: "nas-scrape", path: "/movies", name: "Movies" });
    addRoot({ instance: "nas-scrape", path: "/clips", name: "Clips", scrape: false });

    const moviesRoot = libraryRoots().find((r) => r.path === "/movies");
    const clipsRoot = libraryRoots().find((r) => r.path === "/clips");
    expect(moviesRoot?.scrape).toBe(true);
    expect(isLibraryRootScrapeEnabled(moviesRoot!)).toBe(true);
    expect(clipsRoot?.scrape).toBe(false);
    expect(isLibraryRootScrapeEnabled(clipsRoot!)).toBe(false);

    updateLibraryEntries(() => [
      entry("nas-scrape", "m1", "ScrapeMeUniqueTitle2026", { root: "/movies" }),
      entry("nas-scrape", "c1", "DoNotScrapeHomeClip2026", { root: "/clips" }),
    ]);

    scrapePending();
    await new Promise((r) => setTimeout(r, 30));
    expect(searchedKeywords).toContain("ScrapeMeUniqueTitle2026");
    expect(searchedKeywords).not.toContain("DoNotScrapeHomeClip2026");

    // Enabling scrape on `/clips` allows subsequent `scrapePending()` to pick it up.
    setLibraryRootScrape("nas-scrape", "/clips", true);
    expect(libraryRoots().find((r) => r.path === "/clips")?.scrape).toBe(true);
    scrapePending();
    await new Promise((r) => setTimeout(r, 30));
    expect(searchedKeywords).toContain("DoNotScrapeHomeClip2026");
  } finally {
    catalogMut.search = origSearch;
    for (const r of libraryRoots()) removeRoot(r);
    updateLibraryEntries(() => []);
    for (const r of prevRoots) addRoot(r);
  }
});
