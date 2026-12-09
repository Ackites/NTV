// Unit tests for fine-grained store/lib selectors and performance invariants (Wave 2B contracts).
import { effect } from "nsh";
import { expect, test } from "nsh/test";
import { Plugins, type SourceItem } from "ntv-native";
import { createMatcher, createReverseMatcher, topRankItems } from "../lib/match/score";
import { titleTarget } from "../lib/match/target";
import { resolverFor } from "../lib/playability";
import { clearFavorites, favoritesCount, isFavorite, toggleFavorite } from "./favorites";
import { clearHistory, hasHistory, historyCount, recordHistory } from "./history";
import { libraryEntries, recordScrape, rootEntryCount, scrapeOf, updateLibraryEntries } from "./library-index";
import { pluginById, pluginIdentity } from "./plugins";
import type { MediaSnapshot } from "./snapshot";
import { addSubscription, removeSubscription, replaceSource } from "./subscriptions";

const snap = (id: string, title = id): MediaSnapshot => ({
  catalog: "douban",
  id,
  title,
  poster: null,
  backdrop: null,
  year: "2020",
  rating: 8.5,
});

test("history & favorites fine-grained counts do not re-notify on unrelated updates", () => {
  clearHistory();
  clearFavorites();

  let hasRuns = 0;
  let countRuns = 0;
  effect(() => {
    hasHistory();
    hasRuns++;
  });
  effect(() => {
    historyCount();
    countRuns++;
  });

  // First record flips hasHistory false->true and historyCount 0->1
  recordHistory({
    media: snap("m1"),
    instance: "a",
    itemId: "1",
    lineName: "L",
    episodeIndex: 0,
    episodeName: "E1",
    position: 10,
    duration: 100,
  });
  expect(hasHistory()).toBe(true);
  expect(historyCount()).toBe(1);
  const hasAfterFirst = hasRuns;
  const countAfterFirst = countRuns;

  // Periodic progress tick on same show must NOT re-notify hasHistory or historyCount
  recordHistory({
    media: snap("m1"),
    instance: "a",
    itemId: "1",
    lineName: "L",
    episodeIndex: 0,
    episodeName: "E1",
    position: 25,
    duration: 100,
  });
  expect(hasRuns).toBe(hasAfterFirst);
  expect(countRuns).toBe(countAfterFirst);

  // Favorites count + O(1) lookup
  expect(favoritesCount()).toBe(0);
  toggleFavorite(snap("f1"));
  expect(favoritesCount()).toBe(1);
  expect(isFavorite({ catalog: "douban", id: "f1" })).toBe(true);
  clearHistory();
  clearFavorites();
});

test("library-index: libraryEntries, rootEntryCount and scrapeOf isolate scrape updates", () => {
  updateLibraryEntries(() => [
    { instance: "inst1", itemId: "1", title: "A", aliases: [], year: "2020", kind: "movie", remarks: null, poster: null, root: "/movies", addedAt: 1, manual: null },
    { instance: "inst1", itemId: "2", title: "B", aliases: [], year: "2021", kind: "movie", remarks: null, poster: null, root: "/movies", addedAt: 2, manual: null },
    { instance: "inst1", itemId: "3", title: "C", aliases: [], year: "2022", kind: "tv", remarks: null, poster: null, root: "/tv", addedAt: 3, manual: null },
  ]);

  let entryRuns = 0;
  let keyARuns = 0;
  let keyBRuns = 0;
  effect(() => {
    libraryEntries();
    rootEntryCount("inst1", "/movies");
    entryRuns++;
  });
  effect(() => {
    scrapeOf("douban|a|2020|movie");
    keyARuns++;
  });
  effect(() => {
    scrapeOf("douban|b|2021|movie");
    keyBRuns++;
  });

  expect(rootEntryCount("inst1", "/movies")).toBe(2);
  expect(rootEntryCount({ instance: "inst1", path: "/tv" })).toBe(1);
  expect(rootEntryCount("inst1|/movies")).toBe(2);

  const entriesBefore = entryRuns;
  const keyBBefore = keyBRuns;
  recordScrape("douban|a|2020|movie", { catalog: "douban", media: null, season: null, at: 10 });

  // Updating scrape key A wakes ONLY key A, never libraryEntries / rootEntryCount / key B
  expect(scrapeOf("douban|a|2020|movie")?.at).toBe(10);
  expect(keyARuns).toBeGreaterThan(1);
  expect(entryRuns).toBe(entriesBefore);
  expect(keyBRuns).toBe(keyBBefore);

  updateLibraryEntries(() => []);
});

test("match: topRankItems preserves exact top-K order & createReverseMatcher agrees with createMatcher", () => {
  const target = { ...titleTarget("肖申克的救赎"), year: "1994", kind: "movie" as const };
  const matcher = createMatcher(target);
  const items: SourceItem[] = [
    { id: "weak1", title: "肖申克的救赎", year: "1995", kind: "movie", aliases: [], ids: {}, people: [] },
    { id: "strong1", title: "肖申克的救赎", year: "1994", kind: "movie", aliases: [], ids: {}, people: [] },
    { id: "strong2", title: "肖申克的救赎", year: "1994", kind: "movie", aliases: [], ids: {}, people: [] },
    { id: "weak2", title: "肖申克的救赎(国语)", year: "1994", kind: "movie", aliases: [], ids: {}, people: [] },
    { id: "miss", title: "别的片", year: "1994", kind: "movie", aliases: [], ids: {}, people: [] },
  ];
  expect(topRankItems(items, matcher, 3).map((r) => r.item.id)).toEqual(["strong1", "strong2", "weak1"]);

  const reverse = createReverseMatcher({ title: "庆余年 第二季", aliases: ["Joy of Life"], year: "2024", kind: "tv", season: 2 });
  const match = reverse({ id: "tv/1", kind: "tv", title: "庆余年", originalTitle: "Joy of Life", year: "2024", rating: 8.0 });
  expect(match?.tier).toBe("strong");
});

test("playability: resolverFor handles userinfo and port URLs without host cache collision", () => {
  const source = [
    "// ==NTVPlugin==",
    "// @id test-resolver-userinfo",
    "// @name Test Resolver",
    "// @version 1",
    "// @api 2",
    "// @provides resolver",
    "// @match video.example",
    "// ==/NTVPlugin==",
    "export const resolver = { resolve() { return null; } };",
  ].join("\n");
  const manifest = Plugins.manifest(source, "en");
  addSubscription({ url: null, source, manifest });
  try {
    // Userinfo URLs sharing "user:pass@" must extract the real host rather than stopping at ":"
    expect(resolverFor("https://user:pass@evil.example/play")).toBeNull();
    expect(resolverFor("https://user:pass@video.example/play")?.manifest.id).toBe("test-resolver-userinfo");
    expect(resolverFor("https://video.example:8443/play")?.manifest.id).toBe("test-resolver-userinfo");
    expect(resolverFor("https://video.example/play")?.manifest.id).toBe("test-resolver-userinfo");
    expect(resolverFor("https://evil.example/play")).toBeNull();
  } finally {
    removeSubscription("test-resolver-userinfo");
  }
});

test("plugins: pluginIdentity changes on same-version pasted source edits", () => {
  const mkSource = (tag: string) =>
    [
      "// ==NTVPlugin==",
      "// @id test-pasted-identity",
      "// @name Test Pasted",
      "// @version 1",
      "// @api 2",
      "// @provides source",
      "// ==/NTVPlugin==",
      `export const source = { search() { return { items: [], hasMore: false, tag: "${tag}" }; }, detail() { return null; } };`,
    ].join("\n");
  const sourceA = mkSource("A");
  const sourceB = mkSource("B");
  addSubscription({ url: null, source: sourceA, manifest: Plugins.manifest(sourceA, "en") });
  try {
    const p1 = pluginById("test-pasted-identity");
    expect(p1).toBeDefined();
    const id1 = pluginIdentity(p1!);
    expect(pluginIdentity(p1!)).toBe(id1);

    replaceSource("test-pasted-identity", sourceB);
    const p2 = pluginById("test-pasted-identity");
    expect(p2).toBeDefined();
    expect(p2!.manifest.version).toBe(p1!.manifest.version);
    expect(pluginIdentity(p2!)).not.toBe(id1);
  } finally {
    removeSubscription("test-pasted-identity");
  }
});
