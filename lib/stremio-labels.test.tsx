// Unit tests for localized Stremio type, catalogId, directory name, and catalog title disambiguation
// across English and Chinese locales, including real Cinemeta duplicate-title scenarios.
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import {
  formatStremioCatalogId,
  formatStremioCatalogTitle,
  formatStremioDirectoryName,
  formatStremioType,
  type StremioCatalogLabelEntry,
} from "./stremio-labels";

const CINEMETA_DUPLICATE_CATALOGS: StremioCatalogLabelEntry[] = [
  { instanceId: "cinemeta", addonName: "Cinemeta", type: "movie", catalogId: "top", title: "Popular" },
  { instanceId: "cinemeta", addonName: "Cinemeta", type: "series", catalogId: "top", title: "Popular" },
  { instanceId: "cinemeta", addonName: "Cinemeta", type: "movie", catalogId: "year", title: "Featured" },
  { instanceId: "cinemeta", addonName: "Cinemeta", type: "movie", catalogId: "imdbRating", title: "Featured" },
  { instanceId: "cinemeta", addonName: "Cinemeta", type: "series", catalogId: "year", title: "Featured" },
  { instanceId: "cinemeta", addonName: "Cinemeta", type: "series", catalogId: "imdbRating", title: "Featured" },
];

test("formatStremioType localizes known types in EN & ZH and humanizes custom types", () => {
  setLocale("en-US");
  expect(formatStremioType("all")).toBe("All");
  expect(formatStremioType("movie")).toBe("Movie");
  expect(formatStremioType("series")).toBe("Series");
  expect(formatStremioType("anime")).toBe("Anime");
  expect(formatStremioType("channel")).toBe("Channel");
  expect(formatStremioType("tv")).toBe("TV");
  expect(formatStremioType("Podcasts")).toBe("Podcasts");
  expect(formatStremioType("other")).toBe("Other");
  expect(formatStremioType("documentary")).toBe("Documentary");
  expect(formatStremioType("live-tv")).toBe("Live TV");
  expect(formatStremioType("music_video")).toBe("Music Video");
  expect(formatStremioType("")).toBe("");

  setLocale("zh-CN");
  expect(formatStremioType("all")).toBe("全部");
  expect(formatStremioType("movie")).toBe("电影");
  expect(formatStremioType("series")).toBe("剧集");
  expect(formatStremioType("anime")).toBe("动漫");
  expect(formatStremioType("channel")).toBe("频道");
  expect(formatStremioType("tv")).toBe("电视");
  expect(formatStremioType("Podcasts")).toBe("播客");
  expect(formatStremioType("other")).toBe("其他");
  expect(formatStremioType("纪录片")).toBe("纪录片");
});

test("formatStremioCatalogId and formatStremioDirectoryName localize known IDs and humanize custom IDs", () => {
  setLocale("en-US");
  expect(formatStremioCatalogId("top")).toBe("Top");
  expect(formatStremioCatalogId("year")).toBe("Year");
  expect(formatStremioCatalogId("imdbRating")).toBe("IMDb Rating");
  expect(formatStremioCatalogId("last-videos")).toBe("New");
  expect(formatStremioCatalogId("calendar-videos")).toBe("Calendar");
  expect(formatStremioCatalogId("box_office")).toBe("Box Office");
  expect(formatStremioCatalogId("tmdbPopular")).toBe("TMDB Popular");
  expect(formatStremioCatalogId("")).toBe("");

  expect(formatStremioDirectoryName("community", "Community")).toBe("Community");
  expect(formatStremioDirectoryName("official", "Official")).toBe("Official");
  expect(formatStremioDirectoryName("anime_hub", null)).toBe("Anime Hub");
  expect(formatStremioDirectoryName("community", "Custom Community")).toBe("Custom Community");

  setLocale("zh-CN");
  expect(formatStremioCatalogId("top")).toBe("热门");
  expect(formatStremioCatalogId("year")).toBe("年份");
  expect(formatStremioCatalogId("imdbRating")).toBe("IMDb 评分");
  expect(formatStremioCatalogId("last_videos")).toBe("最新");
  expect(formatStremioCatalogId("calendarVideos")).toBe("日历");

  expect(formatStremioDirectoryName("community", "Community")).toBe("社区");
  expect(formatStremioDirectoryName("official", "Official")).toBe("官方");
  expect(formatStremioDirectoryName("community", null)).toBe("社区");
  expect(formatStremioDirectoryName("custom", "动漫插件库")).toBe("动漫插件库");
});

test("formatStremioCatalogTitle disambiguates Cinemeta Popular & Featured catalogs in both EN and ZH", () => {
  setLocale("zh-CN");
  const zhTitles = CINEMETA_DUPLICATE_CATALOGS.map((entry) =>
    formatStremioCatalogTitle(entry, CINEMETA_DUPLICATE_CATALOGS),
  );
  expect(zhTitles).toEqual([
    "Popular · 电影",
    "Popular · 剧集",
    "Featured · 电影 · 年份",
    "Featured · 电影 · IMDb 评分",
    "Featured · 剧集 · 年份",
    "Featured · 剧集 · IMDb 评分",
  ]);
  expect(new Set(zhTitles).size).toBe(zhTitles.length);

  // Discover mode (`includeType: false`) omits type while keeping year vs imdbRating distinct.
  const movieOnly = CINEMETA_DUPLICATE_CATALOGS.filter((c) => c.type === "movie");
  const zhDiscover = movieOnly.map((entry) =>
    formatStremioCatalogTitle(entry, movieOnly, { includeType: false }),
  );
  expect(zhDiscover).toEqual(["Popular", "Featured · 年份", "Featured · IMDb 评分"]);

  // Live switch to English immediately re-localizes every label.
  setLocale("en-US");
  const enTitles = CINEMETA_DUPLICATE_CATALOGS.map((entry) =>
    formatStremioCatalogTitle(entry, CINEMETA_DUPLICATE_CATALOGS),
  );
  expect(enTitles).toEqual([
    "Popular · Movie",
    "Popular · Series",
    "Featured · Movie · Year",
    "Featured · Movie · IMDb Rating",
    "Featured · Series · Year",
    "Featured · Series · IMDb Rating",
  ]);
  const enDiscover = movieOnly.map((entry) =>
    formatStremioCatalogTitle(entry, movieOnly, { includeType: false }),
  );
  expect(enDiscover).toEqual(["Popular", "Featured · Year", "Featured · IMDb Rating"]);
});

test("formatStremioCatalogTitle handles cross-addon collisions, includeAddonName, self-dedup, and base===type", () => {
  setLocale("zh-CN");
  const crossAddon: StremioCatalogLabelEntry[] = [
    { instanceId: "inst-cinemeta", addonName: "Cinemeta", type: "movie", catalogId: "top", title: "Popular" },
    { instanceId: "inst-tmdb", addonName: "TMDB Addon", type: "movie", catalogId: "top", title: "Popular" },
  ];
  expect(formatStremioCatalogTitle(crossAddon[0], crossAddon)).toBe("Popular · 电影 · Cinemeta");
  expect(formatStremioCatalogTitle(crossAddon[1], crossAddon)).toBe("Popular · 电影 · TMDB Addon");
  expect(formatStremioCatalogTitle(crossAddon[0], crossAddon, { includeType: false })).toBe("Popular · Cinemeta");
  expect(formatStremioCatalogTitle(crossAddon[1], crossAddon, { includeType: false })).toBe("Popular · TMDB Addon");

  // Search mode (`includeAddonName: true`) prefixes addonName unless title already equals addonName.
  expect(
    formatStremioCatalogTitle(crossAddon[0], crossAddon, { includeType: true, includeAddonName: true }),
  ).toBe("Cinemeta · Popular · 电影");
  const sameAsAddon: StremioCatalogLabelEntry = {
    instanceId: "inst-cinemeta",
    addonName: "Cinemeta",
    type: "movie",
    catalogId: "top",
    title: "Cinemeta",
  };
  expect(
    formatStremioCatalogTitle(sameAsAddon, [sameAsAddon], { includeType: true, includeAddonName: true }),
  ).toBe("Cinemeta · 电影");

  // Duplicate copies of the exact same entry in `siblings` never trigger self-collision.
  const single: StremioCatalogLabelEntry = {
    instanceId: "inst-a",
    addonName: "Addon A",
    type: "movie",
    catalogId: "imdbRating",
    title: "Featured",
  };
  expect(formatStremioCatalogTitle(single, [single, { ...single }])).toBe("Featured · 电影");

  // Base title equal to localized type does not repeat the type word.
  const zhSameType: StremioCatalogLabelEntry = {
    instanceId: "inst-a",
    addonName: "Addon A",
    type: "movie",
    catalogId: "all",
    title: "电影",
  };
  expect(formatStremioCatalogTitle(zhSameType, [zhSameType])).toBe("电影");

  // Empty title falls back to catalogId cleanly.
  const untitled: StremioCatalogLabelEntry = {
    instanceId: "inst-a",
    addonName: "Addon A",
    type: "series",
    catalogId: "top",
    title: "",
  };
  expect(formatStremioCatalogTitle(untitled, [untitled])).toBe("top · 剧集");
});
