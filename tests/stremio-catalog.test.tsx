// Headless UI & domain tests for composable Stremio Home rows, Discover (`type`/`catalog`/`genre`/`skip`),
// unified Search parallel fan-out (including `search`-required catalogs), Catalogs pin/reorder persistence,
// and strict zero-explanatory-copy UI compliance.
import { mount, View } from "nsh";
import { createNavStack, NavStack } from "nsh/base";
import { setLocale } from "nsh/i18n";
import { expect, open, test } from "nsh/test";
import { type Media, Plugins, type StremioManifest, type StremioMetaPreview } from "ntv-native";
import { StremioDiscoverFilters } from "../components/stremio/StremioDiscoverFilters";
import { t } from "../lib/i18n";
import {
  cancelStremioToken,
  discoverableStremioCatalogs,
  discoverableStremioTypes,
  formatStremioType,
  searchableStremioCatalogs,
  searchStremioCatalogs,
  type StremioCatalogExtra,
  stremioPreviewToMedia,
} from "../lib/stremio-catalog";
import { createStremioDiscoverState, StremioDiscover, type StremioDiscoverProps } from "../pages/StremioDiscover";
import { clearStremioAddons, installStremioAddon, type StremioAddonInstance, toggleStremioAddon } from "../store/stremio";
import { clearPinnedStremioCatalogs, pinnedCatalogKey, type PinnedStremioCatalog } from "../store/stremio-catalogs";
import { DOUBAN, DOUBAN_NETWORK, makePlugin, openApp, openMine, PLUGIN_URL, subscribed } from "./fixtures";

const CINEMETA_BASE = "https://cinemeta.example";
const CINEMETA_URL = `${CINEMETA_BASE}/manifest.json`;
const KITSU_BASE = "https://kitsu.example";
const KITSU_URL = `${KITSU_BASE}/manifest.json`;

function cinemetaManifest(overrides: Partial<StremioManifest> = {}): StremioManifest {
  return {
    id: "com.linvo.cinemeta",
    version: "3.0.1",
    name: "Cinemeta",
    description: null,
    logo: null,
    background: null,
    types: ["movie", "series"],
    resources: [
      { name: "catalog", types: ["movie", "series"], idPrefixes: null },
      { name: "meta", types: ["movie", "series"], idPrefixes: ["tt"] },
    ],
    catalogs: [
      {
        type: "movie",
        id: "top",
        name: "Popular Movies",
        extra: [
          { name: "search", isRequired: false, options: [], optionsLimit: null },
          { name: "genre", isRequired: false, options: ["Action", "Drama"], optionsLimit: 1 },
          { name: "skip", isRequired: false, options: [], optionsLimit: null },
        ],
      },
      {
        type: "series",
        id: "top",
        name: "Popular Series",
        extra: [
          { name: "genre", isRequired: false, options: ["Sci-Fi", "Comedy"], optionsLimit: 1 },
          { name: "skip", isRequired: false, options: [], optionsLimit: null },
        ],
      },
      {
        type: "movie",
        id: "search-only",
        name: "Cinema Search",
        extra: [{ name: "search", isRequired: true, options: [], optionsLimit: null }],
      },
    ],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
    ...overrides,
  };
}

function kitsuManifest(overrides: Partial<StremioManifest> = {}): StremioManifest {
  return {
    id: "com.kitsu.anime",
    version: "1.2.0",
    name: "Kitsu",
    description: null,
    logo: null,
    background: null,
    types: ["anime"],
    resources: [{ name: "catalog", types: ["anime"], idPrefixes: ["kitsu:"] }],
    catalogs: [
      {
        type: "anime",
        id: "trending",
        name: "Trending Anime",
        extra: [
          { name: "genre", isRequired: false, options: ["Shonen"], optionsLimit: 1 },
          { name: "skip", isRequired: false, options: [], optionsLimit: null },
        ],
      },
      {
        type: "anime",
        id: "anime-search",
        name: "Anime Search",
        extra: [{ name: "search", isRequired: true, options: [], optionsLimit: null }],
      },
    ],
    addonCatalogs: [],
    idPrefixes: ["kitsu:"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
    ...overrides,
  };
}

function makeAddonInstance(
  instanceId: string,
  transportUrl: string,
  manifest: StremioManifest,
  order = 0,
  enabled = true,
): StremioAddonInstance {
  return {
    instanceId,
    transportUrl,
    redactedUrl: transportUrl,
    configureUrl: null,
    manifest,
    enabled,
    order,
    installedAt: 1,
    updatedAt: 1,
  };
}

function makePinned(
  instanceId: string,
  type: string,
  catalogId: string,
  title: string,
  order: number,
  enabled = true,
): PinnedStremioCatalog {
  return {
    key: pinnedCatalogKey(instanceId, type, catalogId),
    instanceId,
    type,
    catalogId,
    title,
    enabled,
    order,
  };
}

function stremioStorage(
  addons: readonly StremioAddonInstance[],
  pinned?: readonly PinnedStremioCatalog[],
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "ntv.stremio-addons.v1": JSON.stringify(addons),
    ...(pinned ? { "ntv.stremio-home.v1": JSON.stringify(pinned) } : {}),
    ...extra,
  };
}

/** Asserts that rendered UI texts contain zero explanatory paragraphs or instructional prose. */
function assertNoExplanatoryCopy(texts: readonly string[]) {
  const forbidden = [
    /please\s/i,
    /click here/i,
    /tap to /i,
    /you can /i,
    /enable this/i,
    /configure your/i,
    /add stremio addons to/i,
    /browse catalogs from/i,
    /请先/,
    /点击这里/,
    /你可以/,
    /开启后/,
    /配置后/,
    /支持将/,
  ];
  for (const text of texts) {
    for (const pattern of forbidden) {
      expect(text).not.toMatch(pattern);
    }
    // No multi-sentence paragraphs anywhere in UI chrome.
    expect(text).not.toMatch(/[.!?。！？]\s+\S+/);
    expect(text.length).toBeLessThan(80);
  }
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function makeMediaItem(id: string, title: string, kind: "movie" | "tv" = "movie"): Media {
  return {
    id,
    kind,
    title,
    originalTitle: null,
    year: "2020",
    rating: 8.5,
    poster: null,
    backdrop: null,
    logo: null,
    subtitle: null,
    overview: null,
  };
}

// ---------------------------------------------------------------- Domain helpers (`lib/stremio-catalog.ts`)

test("stremio-catalog helpers: stremioPreviewToMedia, discoverableStremioCatalogs, searchableStremioCatalogs", async () => {
  clearStremioAddons();
  clearPinnedStremioCatalogs();
  try {
    const preview: StremioMetaPreview = {
      id: "kitsu:42",
      type: "anime",
      kind: "tv",
      name: "Cowboy Bebop",
      poster: "https://img.example/bebop.jpg",
      posterShape: "poster",
      background: "https://img.example/bebop-bg.jpg",
      logo: "https://img.example/bebop-logo.png",
      description: "Space bounty hunters.",
      releaseInfo: "1998",
      year: "1998",
      rating: 8.9,
      genres: ["Sci-Fi"],
      media: {
        id: "anime/kitsu:42",
        kind: "tv",
        title: "Cowboy Bebop",
        originalTitle: null,
        year: "1998",
        rating: 8.9,
        poster: "https://img.example/bebop.jpg",
        backdrop: "https://img.example/bebop-bg.jpg",
        logo: "https://img.example/bebop-logo.png",
        subtitle: "1998",
        overview: "Space bounty hunters.",
      },
    };
    const mapped = stremioPreviewToMedia("inst-kitsu", preview);
    expect(mapped).toEqual({
      id: "anime/kitsu:42",
      kind: "tv",
      title: "Cowboy Bebop",
      originalTitle: null,
      year: "1998",
      rating: 8.9,
      poster: "https://img.example/bebop.jpg",
      backdrop: "https://img.example/bebop-bg.jpg",
      logo: "https://img.example/bebop-logo.png",
      subtitle: "1998",
      overview: "Space bounty hunters.",
    });

    setLocale("en-US");
    expect(formatStremioType("movie")).toBe("Movie");
    expect(formatStremioType("series")).toBe("Series");
    expect(formatStremioType("tv")).toBe("TV");
    expect(formatStremioType("anime")).toBe("Anime");

    setLocale("zh-CN");
    expect(formatStremioType("movie")).toBe("电影");
    expect(formatStremioType("series")).toBe("剧集");
    expect(formatStremioType("tv")).toBe("电视");
    expect(formatStremioType("anime")).toBe("动漫");
    setLocale("en-US");

    const cinemeta = await installStremioAddon(CINEMETA_URL, {
      manifestResult: {
        transportUrl: CINEMETA_URL,
        canonicalUrl: CINEMETA_URL,
        redactedUrl: CINEMETA_URL,
        configureUrl: null,
        manifest: cinemetaManifest(),
      },
    });
    const kitsu = await installStremioAddon(KITSU_URL, {
      manifestResult: {
        transportUrl: KITSU_URL,
        canonicalUrl: KITSU_URL,
        redactedUrl: KITSU_URL,
        configureUrl: null,
        manifest: kitsuManifest(),
      },
    });

    // Discoverable catalogs exclude `search`-required catalogs and expose addon types & genres.
    const discoverable = discoverableStremioCatalogs();
    expect(discoverable.map((c) => `${c.type}/${c.catalogId}`)).toEqual([
      "movie/top",
      "series/top",
      "anime/trending",
    ]);
    expect(discoverable[0].types).toEqual(["movie", "series"]);
    expect(discoverable[0].genres).toEqual(["Action", "Drama"]);
    expect(discoverableStremioTypes()).toEqual(["movie", "series", "anime"]);

    // Searchable catalogs include BOTH optional-search and `search`-required catalogs.
    const searchable = searchableStremioCatalogs();
    expect(searchable.map((s) => `${s.type}/${s.catalogId}`)).toEqual([
      "movie/top",
      "movie/search-only",
      "anime/anime-search",
    ]);

    // Disabling an addon immediately removes its catalogs from both discoverable and searchable lists.
    toggleStremioAddon(kitsu.instanceId, false);
    expect(discoverableStremioCatalogs().map((c) => `${c.type}/${c.catalogId}`)).toEqual(["movie/top", "series/top"]);
    expect(searchableStremioCatalogs().map((s) => `${s.type}/${s.catalogId}`)).toEqual([
      "movie/top",
      "movie/search-only",
    ]);
    expect(cinemeta.instanceId.length).toBeGreaterThan(0);
  } finally {
    clearPinnedStremioCatalogs();
    clearStremioAddons();
  }
});

// ---------------------------------------------------------------- Home (`pages/Home.tsx` + `StremioCatalogRow`)

test("Home: renders pinned Stremio rows after primary NTV catalog, Discover action, and zero explanatory copy", async () => {
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest());
  const pinned = [
    makePinned("inst-cinemeta", "movie", "top", "Popular Movies", 0, true),
    makePinned("inst-cinemeta", "series", "top", "Popular Series", 1, true),
  ];

  const app = await openApp({
    storage: stremioStorage([cinemeta], pinned),
    network: {
      ...DOUBAN_NETWORK,
      [`${CINEMETA_BASE}/catalog/movie/top.json`]: {
        body: {
          metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999", imdbRating: "8.7" }],
        },
      },
      [`${CINEMETA_BASE}/catalog/series/top.json`]: {
        body: {
          metas: [{ id: "tt0903747", type: "series", name: "Breaking Bad", year: "2008", imdbRating: "9.5" }],
        },
      },
    },
  });

  // Existing primary Douban sections remain intact.
  await app.waitFor("豆瓣电影 Top250");
  // Compact Discover action button is shown when discoverable Stremio catalogs exist.
  await app.waitFor("role:button[发现]");
  // Pinned Stremio rows render with localized disambiguated titles and fetched items (skip=0 omitted -> bare URL).
  await app.waitFor("Popular Movies · 电影");
  await app.waitFor("label:The Matrix");
  await app.waitFor("Popular Series · 剧集");
  await app.waitFor("label:Breaking Bad");

  const stremioUrls = app.requests().map((r) => r.url).filter((u) => u.startsWith(CINEMETA_BASE));
  expect(stremioUrls).toContain(`${CINEMETA_BASE}/catalog/movie/top.json`);
  expect(stremioUrls).toContain(`${CINEMETA_BASE}/catalog/series/top.json`);
  assertNoExplanatoryCopy(app.texts());

  // Tapping a Stremio poster pushes the media detail route carrying title and Stremio catalog item id.
  await app.press("label:The Matrix");
  await app.waitFor("The Matrix");
  await app.back();
  await app.waitFor("Popular Movies · 电影");
});

test("Home: renders pinned Stremio rows cleanly without TMDB token and when primary NTV catalog fails", async () => {
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest());
  const pinned = [makePinned("inst-cinemeta", "movie", "top", "Popular Movies", 0, true)];

  // 1) User selected TMDB with NO TMDB token configured (and no Douban network stubbed).
  const noTokenApp = await openApp({
    storage: stremioStorage([cinemeta], pinned, {
      "ntv.catalog.v1": JSON.stringify({ primary: "tmdb" }),
    }),
    network: {
      [`${CINEMETA_BASE}/catalog/movie/top.json`]: {
        body: {
          metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }],
        },
      },
    },
  });
  await noTokenApp.waitFor("Popular Movies · 电影");
  await noTokenApp.waitFor("label:The Matrix");
  await noTokenApp.waitFor("role:button[发现]");

  // 2) Primary NTV catalog's home() fails completely -> full-screen error suppressed; Stremio rows act as Home content.
  const brokenCatalog = makePlugin({
    id: "broken-home",
    name: "离线来源",
    provides: "catalog",
    body: [
      "export const catalog = {",
      '  home() { throw new Error("primary offline"); },',
      "  list() { return { items: [], hasMore: false }; },",
      "  detail() { return null; },",
      "  search() { return { items: [], hasMore: false }; },",
      "};",
    ],
  });
  const stremioOnlyApp = await openApp({
    storage: subscribed(
      brokenCatalog,
      stremioStorage([cinemeta], pinned, { "ntv.catalog.v1": JSON.stringify({ primary: "broken-home" }) }),
    ),
    network: {
      [PLUGIN_URL]: { body: brokenCatalog },
      [`${CINEMETA_BASE}/catalog/movie/top.json`]: {
        body: {
          metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }],
        },
      },
    },
  });
  await stremioOnlyApp.waitFor("Popular Movies · 电影");
  await stremioOnlyApp.waitFor("label:The Matrix");
  expect(stremioOnlyApp.count("加载失败")).toBe(0);
  assertNoExplanatoryCopy(stremioOnlyApp.texts());
});

test("Home: unconfigured primary with 0 active Stremio rows or orphaned pinned entry shows missing-token error and settles onReady", async () => {
  const tokenPrimarySource = makePlugin({
    id: "tmdb-token-only",
    name: "TMDB",
    provides: "catalog",
    meta: ["// @setting TMDB_TOKEN secret API 读访问令牌"],
    body: [
      "export const catalog = {",
      '  home() { if (!config.TMDB_TOKEN) throw new Error("missing TMDB_TOKEN"); return []; },',
      "  list() { return { items: [], hasMore: false }; },",
      "  detail() { return null; },",
      "  search() { return { items: [], hasMore: false }; },",
      "};",
    ],
  });
  const unconfiguredPrimary = {
    "ntv-native": {
      "Plugins.builtins": [{ manifest: Plugins.manifest(tokenPrimarySource, "zh"), source: tokenPrimarySource }],
    },
  };

  // 1) Unconfigured primary (no token) + 0 Stremio rows pinned -> shows missing-token error + Retry/Plugins actions (not blank).
  const noRowsApp = await openApp({
    modules: unconfiguredPrimary,
  });
  await noRowsApp.waitFor("加载失败");
  await noRowsApp.waitFor("role:button[重试]");
  await noRowsApp.waitFor("role:button[插件]");
  expect(noRowsApp.texts().some((line) => line.includes("missing TMDB_TOKEN"))).toBe(true);
  await noRowsApp.press("role:button[插件]");
  await noRowsApp.waitFor("TMDB");

  // 2) Unconfigured primary (no token) + ONLY an orphaned pinned entry (deleted addon) and a disabled addon's pinned entry ->
  // both are ignored so primary still runs, onReady fires cleanly, and missing-token error + Plugins action appear.
  const disabledAddon = makeAddonInstance("inst-disabled", CINEMETA_URL, cinemetaManifest(), 0, false);
  const orphanedPinned = [
    makePinned("inst-deleted", "movie", "top", "Ghost Catalog", 0, true),
    makePinned("inst-disabled", "series", "top", "Disabled Catalog", 1, true),
  ];
  const orphanApp = await openApp({
    modules: unconfiguredPrimary,
    storage: stremioStorage([disabledAddon], orphanedPinned),
  });
  await orphanApp.waitFor("加载失败");
  await orphanApp.waitFor("role:button[重试]");
  await orphanApp.waitFor("role:button[插件]");
  expect(orphanApp.texts().some((line) => line.includes("missing TMDB_TOKEN"))).toBe(true);
  expect(orphanApp.count("Ghost Catalog")).toBe(0);
  expect(orphanApp.count("Disabled Catalog")).toBe(0);

  // 3) Unconfigured primary (no token) + active enabled pinned Stremio row -> suppresses unconfigured primary cleanly.
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest());
  const activePinned = [makePinned("inst-cinemeta", "movie", "top", "Popular Movies", 0, true)];
  const activeStremioApp = await openApp({
    modules: unconfiguredPrimary,
    storage: stremioStorage([cinemeta], activePinned),
    network: {
      [`${CINEMETA_BASE}/catalog/movie/top.json`]: {
        body: {
          metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }],
        },
      },
    },
  });
  await activeStremioApp.waitFor("Popular Movies · 电影");
  await activeStremioApp.waitFor("label:The Matrix");
  expect(activeStremioApp.count("加载失败")).toBe(0);
  expect(activeStremioApp.texts().some((line) => line.includes("missing TMDB_TOKEN"))).toBe(false);
});

// ---------------------------------------------------------------- Discover (`pages/StremioDiscover.tsx` + `StremioDiscoverFilters`)

test("Discover: type/catalog/genre filtering, skip=items.length pagination, loop guard, error/retry, and zero explanatory copy", async () => {
  clearStremioAddons();
  clearPinnedStremioCatalogs();
  try {
    const cinemeta = await installStremioAddon(CINEMETA_URL, {
      manifestResult: {
        transportUrl: CINEMETA_URL,
        canonicalUrl: CINEMETA_URL,
        redactedUrl: CINEMETA_URL,
        configureUrl: null,
        manifest: cinemetaManifest({
          catalogs: [
            ...cinemetaManifest().catalogs,
            {
              type: "movie",
              id: "by-genre",
              name: "Curated Genre",
              extra: [{ name: "genre", isRequired: true, options: ["Noir", "Thriller"], optionsLimit: 1 }],
            },
          ],
        }),
      },
    });
    const kitsu = await installStremioAddon(KITSU_URL, {
      manifestResult: {
        transportUrl: KITSU_URL,
        canonicalUrl: KITSU_URL,
        redactedUrl: KITSU_URL,
        configureUrl: null,
        manifest: kitsuManifest(),
      },
    });

    const calls: Array<{ type: string; catalogId: string; extra?: StremioCatalogExtra; token?: string }> = [];
    let sciFiAttempts = 0;

    const fakeFetch = async (
      _addon: StremioAddonInstance,
      type: string,
      catalogId: string,
      extra?: StremioCatalogExtra,
      token?: string,
    ) => {
      calls.push({ type, catalogId, extra: extra ? { ...extra } : undefined, token });
      if (type === "movie" && catalogId === "top") {
        if (extra?.genre === "Action") {
          return { items: [makeMediaItem("movie/tt1392190", "Mad Max")], hasMore: false };
        }
        if (extra?.skip === 2) {
          return { items: [makeMediaItem("movie/tt0816692", "Interstellar")], hasMore: true };
        }
        if (extra?.skip === 3) {
          // Simulates an addon that repeats page 1 on overflow skip -> duplicate guard must stop pagination.
          return { items: [makeMediaItem("movie/tt0133093", "The Matrix")], hasMore: true };
        }
        return {
          items: [makeMediaItem("movie/tt0133093", "The Matrix"), makeMediaItem("movie/tt1375666", "Inception")],
          hasMore: true,
        };
      }
      if (type === "movie" && catalogId === "by-genre") {
        return { items: [makeMediaItem("movie/tt0033870", `Noir-${extra?.genre ?? "none"}`)], hasMore: false };
      }
      if (type === "series" && catalogId === "top") {
        if (extra?.genre === "Sci-Fi") {
          sciFiAttempts += 1;
          if (sciFiAttempts === 1) throw new Error("server error");
          return { items: [makeMediaItem("series/tt5753856", "Dark", "tv")], hasMore: false };
        }
        return { items: [makeMediaItem("series/tt0903747", "Breaking Bad", "tv")], hasMore: false };
      }
      if (type === "anime" && catalogId === "trending") {
        return { items: [makeMediaItem("anime/kitsu:1", "Cowboy Bebop", "tv")], hasMore: false };
      }
      return { items: [], hasMore: false };
    };

    let state!: ReturnType<typeof createStremioDiscoverState>;
    const unmountState = mount(() => {
      state = createStremioDiscoverState({}, fakeFetch);
      return (
        <View class="flex-1">
          <StremioDiscoverFilters
            types={state.types()}
            selectedType={state.selectedType()}
            catalogs={state.catalogs()}
            selectedCatalogKey={state.selectedCatalog()?.key ?? null}
            genres={state.genres()}
            genreRequired={state.selectedCatalog()?.genreRequired}
            selectedGenre={state.selectedGenre()}
            onSelectType={state.selectType}
            onSelectCatalog={state.selectCatalog}
            onSelectGenre={state.selectGenre}
          />
        </View>
      );
    });

    await flushMicrotasks();

    // Initial selection: Movie -> Popular Movies -> All genres; search-required catalogs excluded.
    expect(state.types()).toEqual(["movie", "series", "anime"]);
    expect(state.selectedType()).toBe("movie");
    expect(state.catalogs().map((c) => c.catalogId)).toEqual(["top", "by-genre"]);
    expect(state.selectedCatalog()?.catalogId).toBe("top");
    expect(state.genres()).toEqual(["Action", "Drama"]);
    expect(state.selectedGenre()).toBeNull();
    expect(state.feed.items().map((m) => m.title)).toEqual(["The Matrix", "Inception"]);
    expect(state.feed.hasMore()).toBe(true);
    expect(calls[0]).toMatchObject({ type: "movie", catalogId: "top", extra: {} });

    // Offset pagination: loadMore passes `skip = items.length` (2) and appends page 2.
    state.feed.loadMore();
    await flushMicrotasks();
    expect(calls[calls.length - 1]).toMatchObject({ type: "movie", catalogId: "top", extra: { skip: 2 } });
    expect(state.feed.items().map((m) => m.title)).toEqual(["The Matrix", "Inception", "Interstellar"]);
    expect(state.feed.hasMore()).toBe(true);

    // Next loadMore passes `skip = 3`; duplicate-only page trips the loop guard and sets hasMore=false.
    state.feed.loadMore();
    await flushMicrotasks();
    expect(calls[calls.length - 1]).toMatchObject({ type: "movie", catalogId: "top", extra: { skip: 3 } });
    expect(state.feed.items().map((m) => m.title)).toEqual(["The Matrix", "Inception", "Interstellar"]);
    expect(state.feed.hasMore()).toBe(false);

    // Genre filter: selecting Action fetches `genre=Action` and replaces the grid.
    state.selectGenre("Action");
    await flushMicrotasks();
    expect(state.selectedGenre()).toBe("Action");
    expect(calls[calls.length - 1]).toMatchObject({ type: "movie", catalogId: "top", extra: { genre: "Action" } });
    expect(state.feed.items().map((m) => m.title)).toEqual(["Mad Max"]);

    // Resetting genre to All (null) fetches unfiltered catalog.
    state.selectGenre(null);
    await flushMicrotasks();
    expect(state.selectedGenre()).toBeNull();
    expect(state.feed.items().map((m) => m.title)).toEqual(["The Matrix", "Inception"]);

    // Switching to a genre-required catalog auto-selects its first genre ("Noir").
    state.selectCatalog(pinnedCatalogKey(cinemeta.instanceId, "movie", "by-genre"));
    await flushMicrotasks();
    expect(state.selectedCatalog()?.genreRequired).toBe(true);
    expect(state.selectedGenre()).toBe("Noir");
    expect(state.feed.items().map((m) => m.title)).toEqual(["Noir-Noir"]);

    // Switching type chip to Series updates catalog & genre lists and resets genre.
    state.selectType("series");
    await flushMicrotasks();
    expect(state.selectedType()).toBe("series");
    expect(state.selectedCatalog()?.catalogId).toBe("top");
    expect(state.genres()).toEqual(["Sci-Fi", "Comedy"]);
    expect(state.selectedGenre()).toBeNull();
    expect(state.feed.items().map((m) => m.title)).toEqual(["Breaking Bad"]);

    // Error + Retry flow on failing genre request.
    state.selectGenre("Sci-Fi");
    await flushMicrotasks();
    expect(state.feed.error()).not.toBeNull();
    expect(state.feed.items()).toEqual([]);
    state.feed.retry();
    await flushMicrotasks();
    expect(state.feed.error()).toBeNull();
    expect(state.feed.items().map((m) => m.title)).toEqual(["Dark"]);
    expect(sciFiAttempts).toBe(2);

    // Switching type to Anime selects Kitsu's catalog cleanly.
    state.selectType("anime");
    await flushMicrotasks();
    expect(state.selectedCatalog()?.instanceId).toBe(kitsu.instanceId);
    expect(state.feed.items().map((m) => m.title)).toEqual(["Cowboy Bebop"]);

    unmountState();

    // Verify full `StremioDiscover` page mounts cleanly inside `NavStack` (empty and populated) without errors.
    clearStremioAddons();
    const stack = createNavStack<StremioDiscoverProps>([{ title: "Discover" }]);
    const unmountPage = mount(() => (
      <NavStack state={stack} class="flex-1">
        {(route) => <StremioDiscover {...route} />}
      </NavStack>
    ));
    unmountPage();

    // Zero explanatory copy audit on all Discover & Filter UI labels.
    assertNoExplanatoryCopy([
      t("stremio.discover"),
      t("stremio.allGenres"),
      t("stremio.loadMore"),
      t("stremio.retry"),
      t("stremio.noItems"),
      t("stremio.noCatalogs"),
      t("stremio.addons"),
      t("stremio.more"),
    ]);
  } finally {
    clearPinnedStremioCatalogs();
    clearStremioAddons();
  }
});

test("Discover UI: interactive type/catalog/genre chip switching, skip pagination, retry, media nav, and zero explanatory copy", async () => {
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest(), 0);
  const kitsu = makeAddonInstance("inst-kitsu", KITSU_URL, kitsuManifest(), 1);
  let skipAttempts = 0;
  let sciFiAttempts = 0;

  const app = await open("./stremio-catalog-harness.tsx", {
    locale: "en-US",
    storage: stremioStorage([cinemeta, kitsu]),
    network: {
      [`${CINEMETA_BASE}/catalog/movie/top.json`]: {
        body: {
          metas: [
            { id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" },
            { id: "tt1375666", type: "movie", name: "Inception", year: "2010" },
          ],
        },
      },
      [`${CINEMETA_BASE}/catalog/movie/top/skip=2.json`]: () => {
        skipAttempts += 1;
        if (skipAttempts === 1) return { status: 500, body: "page 2 error" };
        return {
          body: {
            hasMore: false,
            metas: [{ id: "tt0816692", type: "movie", name: "Interstellar", year: "2014" }],
          },
        };
      },
      [`${CINEMETA_BASE}/catalog/movie/top/genre=Action.json`]: {
        body: {
          hasMore: false,
          metas: [{ id: "tt1392190", type: "movie", name: "Mad Max", year: "2015" }],
        },
      },
      [`${CINEMETA_BASE}/catalog/series/top.json`]: {
        body: {
          hasMore: false,
          metas: [{ id: "tt0903747", type: "series", name: "Breaking Bad", year: "2008" }],
        },
      },
      [`${CINEMETA_BASE}/catalog/series/top/genre=Sci-Fi.json`]: () => {
        sciFiAttempts += 1;
        if (sciFiAttempts === 1) return { status: 500, body: "server error" };
        return {
          body: {
            hasMore: false,
            metas: [{ id: "tt5753856", type: "series", name: "Dark", year: "2017" }],
          },
        };
      },
      [`${KITSU_BASE}/catalog/anime/trending.json`]: {
        body: {
          hasMore: false,
          metas: [{ id: "kitsu:1", type: "anime", name: "Cowboy Bebop", year: "1998" }],
        },
      },
    },
  });

  // Initial Discover UI renders Movie -> Popular Movies -> All genres (search-required excluded).
  // PosterGrid infinite scroll automatically requests `skip=2`; first attempt fails -> footer Retry shows while page 1 stays intact.
  await app.waitFor("label:The Matrix");
  await app.waitFor("label:Inception");
  expect(app.count("Cinema Search")).toBe(0);
  expect(app.count("Anime Search")).toBe(0);
  await app.waitFor("role:button[Retry]");
  assertNoExplanatoryCopy(app.texts());

  // Pressing footer Retry re-requests offset `skip=2` (items.length) and appends Interstellar.
  await app.press("role:button[Retry]");
  await app.waitFor("label:Interstellar");
  await app.waitFor("role:button[Retry]", { state: "gone" });
  expect(skipAttempts).toBe(2);
  expect(app.requests().map((r) => r.url)).toContain(`${CINEMETA_BASE}/catalog/movie/top/skip=2.json`);

  // Genre chip switches to Action and resets back on All.
  await app.press("role:button[Action]");
  await app.waitFor("label:Mad Max");
  expect(app.count("label:Interstellar")).toBe(0);
  await app.press("role:button[All]");
  await app.waitFor("label:The Matrix");

  // Type chip switches to Series, first-page error state renders Retry and recovers on tap.
  await app.press("role:button[Series]");
  await app.waitFor("label:Breaking Bad");
  await app.press("role:button[Sci-Fi]");
  await app.waitFor("Failed to load");
  await app.press("role:button[Retry]");
  await app.waitFor("label:Dark");
  expect(sciFiAttempts).toBe(2);

  // Type chip switches to Anime and poster tap opens `{ name: "media", catalog: "stremio:inst-kitsu", id: "anime/kitsu:1" }`.
  await app.press("role:button[Anime]");
  await app.waitFor("label:Cowboy Bebop");
  assertNoExplanatoryCopy(app.texts());
  await app.press("label:Cowboy Bebop");
  await app.waitFor("text:stremio:inst-kitsu");
  await app.waitFor("text:anime/kitsu:1");
});

test("Discover UI: empty state without catalogs shows Stremio Addons action with zero explanatory copy", async () => {
  const app = await open("./stremio-catalog-harness.tsx", { locale: "en-US" });
  await app.waitFor("No catalogs");
  assertNoExplanatoryCopy(app.texts());
  await app.press("role:button[Stremio Addons]");
  await app.waitFor("stremio-addons");
});

test("Home: Stremio catalog row surfaces inline retry on error and recovers cleanly", async () => {
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest());
  const pinned = [makePinned("inst-cinemeta", "movie", "top", "Popular Movies", 0, true)];
  let attempts = 0;

  const app = await openApp({
    storage: stremioStorage([cinemeta], pinned),
    network: {
      ...DOUBAN_NETWORK,
      [`${CINEMETA_BASE}/catalog/movie/top.json`]: () => {
        attempts += 1;
        if (attempts === 1) return { status: 500, body: "upstream error" };
        return {
          body: {
            metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }],
          },
        };
      },
    },
  });

  await app.waitFor("Popular Movies · 电影");
  await app.waitFor("这一排加载失败");
  await app.press("role:button[重试]");
  await app.waitFor("label:The Matrix");
  expect(attempts).toBe(2);
  assertNoExplanatoryCopy(app.texts());
});

// ---------------------------------------------------------------- Search (`pages/Search.tsx`)

test("Search: parallel fan-out across optional & search-required Stremio catalogs alongside NTV search", async () => {
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest(), 0);
  const kitsu = makeAddonInstance("inst-kitsu", KITSU_URL, kitsuManifest(), 1);

  const app = await openApp({
    storage: stremioStorage([cinemeta, kitsu]),
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: (req) => {
        if (req.url.includes("Cowboy")) return { body: { total: 0, items: [] } };
        return {
          body: {
            total: 1,
            items: [
              {
                layout: "subject",
                target_type: "movie",
                target: { id: "1291843", title: "黑客帝国", year: "1999", rating: { value: 9.1 } },
              },
            ],
          },
        };
      },
      [`${CINEMETA_BASE}/catalog/movie/top/search=*`]: (req) => ({
        body: {
          metas: req.url.includes("Matrix")
            ? [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }]
            : [],
        },
      }),
      [`${CINEMETA_BASE}/catalog/movie/search-only/search=*`]: (req) => ({
        body: {
          metas: req.url.includes("Matrix")
            ? [{ id: "tt0234215", type: "movie", name: "The Matrix Reloaded", year: "2003" }]
            : [],
        },
      }),
      [`${KITSU_BASE}/catalog/anime/anime-search/search=*`]: (req) => ({
        body: {
          metas: req.url.includes("Matrix")
            ? [{ id: "kitsu:99", type: "anime", name: "The Animatrix", year: "2003" }]
            : req.url.includes("Cowboy")
              ? [{ id: "kitsu:1", type: "anime", name: "Cowboy Bebop", year: "1998" }]
              : [],
        },
      }),
    },
  });

  await app.press("role:tab[搜索]");
  await app.type("label:搜索片名", "Matrix");
  await app.submit("label:搜索片名");

  // Primary NTV search + ALL search-capable Stremio catalogs (incl. `search`-required) render grouped sections.
  await app.waitFor("label:黑客帝国");
  await app.waitFor("Cinemeta · Popular Movies · 电影");
  await app.waitFor("label:The Matrix");
  await app.waitFor("Cinemeta · Cinema Search · 电影");
  await app.waitFor("label:The Matrix Reloaded");
  await app.waitFor("Kitsu · Anime Search · 动漫");
  await app.waitFor("label:The Animatrix");

  const urls = app.requests().map((r) => r.url);
  expect(urls).toContain(`${CINEMETA_BASE}/catalog/movie/top/search=Matrix.json`);
  expect(urls).toContain(`${CINEMETA_BASE}/catalog/movie/search-only/search=Matrix.json`);
  expect(urls).toContain(`${KITSU_BASE}/catalog/anime/anime-search/search=Matrix.json`);
  assertNoExplanatoryCopy(app.texts());

  // When primary NTV search returns 0 items, Stremio-only results still render cleanly.
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
  await app.type("label:搜索片名", "Cowboy");
  await app.submit("label:搜索片名");
  await app.waitFor("label:Cowboy Bebop");
  expect(app.count("没有找到相关影视")).toBe(0);
});

test("Search: cancels in-flight Stremio catalog searches on query change and clear without stale results", async () => {
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest(), 0);
  const preAborted = new AbortController();
  preAborted.abort();
  expect(await searchStremioCatalogs("Matrix", preAborted.signal)).toEqual([]);
  cancelStremioToken("noop-token");

  const app = await openApp({
    storage: stremioStorage([cinemeta]),
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: { body: { total: 0, items: [] } },
      // Open responses stay hung until Rust `Stremio.cancel` aborts the in-flight HTTP fetches.
      [`${CINEMETA_BASE}/catalog/movie/top/search=Pending.json`]: { open: true },
      [`${CINEMETA_BASE}/catalog/movie/search-only/search=Pending.json`]: { open: true },
      [`${CINEMETA_BASE}/catalog/movie/top/search=Fresh.json`]: {
        body: { metas: [{ id: "tt0133093", type: "movie", name: "Fresh Matrix", year: "1999" }] },
      },
      [`${CINEMETA_BASE}/catalog/movie/search-only/search=Fresh.json`]: {
        body: { metas: [] },
      },
      [`${CINEMETA_BASE}/catalog/movie/top/search=Cleared.json`]: { open: true },
      [`${CINEMETA_BASE}/catalog/movie/search-only/search=Cleared.json`]: { open: true },
    },
  });

  await app.press("role:tab[搜索]");
  await app.type("label:搜索片名", "Pending");
  await app.submit("label:搜索片名");
  // Both searchable catalogs (`movie/top` + `movie/search-only`) start in parallel while Stremio skeleton shows.
  await app.waitUntil(() => {
    const urls = app.requests().map((r) => r.url);
    return (
      urls.includes(`${CINEMETA_BASE}/catalog/movie/top/search=Pending.json`) &&
      urls.includes(`${CINEMETA_BASE}/catalog/movie/search-only/search=Pending.json`)
    );
  });
  await app.waitFor("Stremio");

  // Changing the query cancels the hung `Pending` requests and renders `Fresh` results immediately.
  await app.clear("label:搜索片名");
  await app.type("label:搜索片名", "Fresh");
  await app.submit("label:搜索片名");
  await app.waitFor("label:Fresh Matrix");

  // Starting another hung query and pressing Clear cancels in-flight requests and returns cleanly to empty prompt.
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
  await app.type("label:搜索片名", "Cleared");
  await app.submit("label:搜索片名");
  await app.waitUntil(() =>
    app.requests().some((r) => r.url === `${CINEMETA_BASE}/catalog/movie/search-only/search=Cleared.json`),
  );
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
});

// ---------------------------------------------------------------- Catalogs (`pages/Catalogs.tsx`)

test("Catalogs: preserves primary NTV source, pins and reorders Stremio catalogs with persistence, zero explanatory copy", async () => {
  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, cinemetaManifest());
  const network = {
    ...DOUBAN_NETWORK,
    [`${CINEMETA_BASE}/catalog/movie/top.json`]: {
      body: { metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }] },
    },
    [`${CINEMETA_BASE}/catalog/series/top.json`]: {
      body: { metas: [{ id: "tt0903747", type: "series", name: "Breaking Bad", year: "2008" }] },
    },
  };

  const app = await openApp({
    storage: stremioStorage([cinemeta]),
    network,
  });

  await openMine(app, "首页来源");
  // Existing NTV primary catalog selection stays intact.
  await app.waitFor("豆瓣");
  await app.waitFor("TMDB");
  // Stremio Catalogs section lists browsable catalogs only (`Cinema Search` search-required excluded) + quick links.
  await app.waitFor("首页目录");
  await app.waitFor("Popular Movies · 电影");
  await app.waitFor("Popular Series · 剧集");
  expect(app.count("Cinema Search")).toBe(0);
  await app.waitFor("发现");
  await app.waitFor("Stremio 插件");
  assertNoExplanatoryCopy(app.texts());

  // Pin both catalogs via switches.
  await app.press("label:启用Popular Movies · 电影");
  await app.press("label:启用Popular Series · 剧集");
  const readPinned = () => JSON.parse(app.storage()["ntv.stremio-home.v1"] ?? "[]") as PinnedStremioCatalog[];
  await app.waitUntil(() => readPinned().length === 2);
  expect(readPinned().map((c) => ({ id: `${c.type}/${c.catalogId}`, enabled: c.enabled, order: c.order }))).toEqual([
    { id: "movie/top", enabled: true, order: 0 },
    { id: "series/top", enabled: true, order: 1 },
  ]);

  // Reorder up: move Popular Series ahead of Popular Movies and verify persistence.
  await app.press("role:button[上移，Popular Series · 剧集]");
  await app.waitUntil(() => readPinned()[0]?.type === "series");
  expect(readPinned().map((c) => ({ id: `${c.type}/${c.catalogId}`, order: c.order }))).toEqual([
    { id: "series/top", order: 0 },
    { id: "movie/top", order: 1 },
  ]);

  // Reorder down: move Popular Series back below Popular Movies, then move back up and disable Popular Movies.
  await app.press("role:button[下移，Popular Series · 剧集]");
  await app.waitUntil(() => readPinned()[0]?.type === "movie");
  await app.press("role:button[上移，Popular Series · 剧集]");
  await app.waitUntil(() => readPinned()[0]?.type === "series");
  await app.press("label:启用Popular Movies · 电影");
  await app.waitUntil(() => readPinned().find((c) => c.type === "movie")?.enabled === false);

  // Returning to Home shows only the enabled pinned Stremio row (`Popular Series · 剧集`).
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("Popular Series · 剧集");
  await app.waitFor("label:Breaking Bad");
  expect(app.count("Popular Movies · 电影")).toBe(0);

  // Reloading from persisted storage preserves the exact pinned/enabled state and order.
  const restarted = await openApp({ storage: app.storage(), network });
  await restarted.waitFor("Popular Series · 剧集");
  await restarted.waitFor("label:Breaking Bad");
  expect(restarted.count("Popular Movies · 电影")).toBe(0);
});

// ---------------------------------------------------------------- Real-world Cinemeta duplicate-title disambiguation

test("Cinemeta UX: Home, Discover, Search, and Catalogs disambiguate duplicate Popular & Featured catalogs with localized types", async () => {
  const realCinemetaManifest: StremioManifest = {
    id: "com.linvo.cinemeta",
    version: "3.0.14",
    name: "Cinemeta",
    description: null,
    logo: null,
    background: null,
    types: ["movie", "series"],
    resources: [
      { name: "catalog", types: ["movie", "series"], idPrefixes: null },
      { name: "meta", types: ["movie", "series"], idPrefixes: ["tt"] },
    ],
    catalogs: [
      {
        type: "movie",
        id: "top",
        name: "Popular",
        extra: [
          { name: "search", isRequired: false, options: [], optionsLimit: null },
          { name: "genre", isRequired: false, options: ["Action"], optionsLimit: 1 },
        ],
      },
      {
        type: "series",
        id: "top",
        name: "Popular",
        extra: [
          { name: "search", isRequired: false, options: [], optionsLimit: null },
          { name: "genre", isRequired: false, options: ["Drama"], optionsLimit: 1 },
        ],
      },
      { type: "movie", id: "year", name: "Featured", extra: [] },
      { type: "movie", id: "imdbRating", name: "Featured", extra: [] },
      { type: "series", id: "year", name: "Featured", extra: [] },
      { type: "series", id: "imdbRating", name: "Featured", extra: [] },
    ],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
  };

  const cinemeta = makeAddonInstance("inst-cinemeta", CINEMETA_URL, realCinemetaManifest);
  const pinned = [
    makePinned("inst-cinemeta", "movie", "top", "Popular", 0, true),
    makePinned("inst-cinemeta", "series", "top", "Popular", 1, true),
    makePinned("inst-cinemeta", "movie", "year", "Featured", 2, true),
    makePinned("inst-cinemeta", "movie", "imdbRating", "Featured", 3, true),
  ];

  const network = {
    ...DOUBAN_NETWORK,
    [`${DOUBAN}/search/*`]: { body: { total: 0, items: [] } },
    [`${CINEMETA_BASE}/catalog/movie/top.json`]: {
      body: { metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }] },
    },
    [`${CINEMETA_BASE}/catalog/series/top.json`]: {
      body: { metas: [{ id: "tt0903747", type: "series", name: "Breaking Bad", year: "2008" }] },
    },
    [`${CINEMETA_BASE}/catalog/movie/year.json`]: {
      body: { metas: [{ id: "tt15398776", type: "movie", name: "Oppenheimer", year: "2023" }] },
    },
    [`${CINEMETA_BASE}/catalog/movie/imdbRating.json`]: {
      body: { metas: [{ id: "tt0111161", type: "movie", name: "The Shawshank Redemption", year: "1994" }] },
    },
    [`${CINEMETA_BASE}/catalog/series/year.json`]: {
      body: { metas: [{ id: "tt11198330", type: "series", name: "House of the Dragon", year: "2022" }] },
    },
    [`${CINEMETA_BASE}/catalog/series/imdbRating.json`]: {
      body: { metas: [{ id: "tt5491994", type: "series", name: "Planet Earth II", year: "2016" }] },
    },
    [`${CINEMETA_BASE}/catalog/movie/top/search=*`]: {
      body: { metas: [{ id: "tt0133093", type: "movie", name: "Matrix Movie", year: "1999" }] },
    },
    [`${CINEMETA_BASE}/catalog/series/top/search=*`]: {
      body: { metas: [{ id: "tt0903747", type: "series", name: "Matrix Series", year: "2008" }] },
    },
  };

  // 1) Home rows: zero duplicate titles, localized types + year vs IMDb Rating disambiguation.
  const app = await openApp({ storage: stremioStorage([cinemeta], pinned), network });
  for (const rowTitle of [
    "Popular · 电影",
    "Popular · 剧集",
    "Featured · 电影 · 年份",
    "Featured · 电影 · IMDb 评分",
  ]) {
    await app.waitFor(rowTitle);
    expect(app.count(`text:${rowTitle}`)).toBe(1);
  }
  expect(app.count("text:Popular")).toBe(0);
  expect(app.count("text:Featured")).toBe(0);
  assertNoExplanatoryCopy(app.texts());

  // 2) Search: distinct localized movie vs series sections for Cinemeta's two "Popular" search catalogs.
  await app.press("role:tab[搜索]");
  await app.type("label:搜索片名", "Matrix");
  await app.submit("label:搜索片名");
  await app.waitFor("Cinemeta · Popular · 电影");
  await app.waitFor("Cinemeta · Popular · 剧集");
  expect(app.count("text:Cinemeta · Popular · 电影")).toBe(1);
  expect(app.count("text:Cinemeta · Popular · 剧集")).toBe(1);
  assertNoExplanatoryCopy(app.texts());

  // 3) Catalogs management: all 6 Cinemeta browsable catalogs have unique localized titles & clean addon subtitle.
  await openMine(app, "首页来源");
  for (const title of [
    "Popular · 电影",
    "Popular · 剧集",
    "Featured · 电影 · 年份",
    "Featured · 电影 · IMDb 评分",
    "Featured · 剧集 · 年份",
    "Featured · 剧集 · IMDb 评分",
  ]) {
    await app.waitFor(title);
    expect(app.count(`text:${title}`)).toBe(1);
  }
  expect(app.count("text:Cinemeta · 电影")).toBe(0);
  assertNoExplanatoryCopy(app.texts());

  // 4) Discover (ZH): localized Type chips (电影/剧集) & distinct Catalog chips (Popular, Featured · 年份, Featured · IMDb 评分).
  await app.press("发现");
  await app.waitFor("label:The Matrix");
  expect(app.count("role:button[电影]")).toBe(1);
  expect(app.count("role:button[剧集]")).toBe(1);
  expect(app.count("role:button[Popular]")).toBe(1);
  expect(app.count("role:button[Featured · 年份]")).toBe(1);
  expect(app.count("role:button[Featured · IMDb 评分]")).toBe(1);
  expect(app.count("role:button[Featured · Cinemeta]")).toBe(0);
  assertNoExplanatoryCopy(app.texts());

  // Switching between Featured · 年份 and Featured · IMDb 评分 loads their distinct catalogs.
  await app.press("role:button[Featured · 年份]");
  await app.waitFor("label:Oppenheimer");
  await app.press("role:button[Featured · IMDb 评分]");
  await app.waitFor("label:The Shawshank Redemption");

  // 5) Discover (EN): localized English Type & Catalog chips with zero duplicates.
  const enDiscover = await open("./stremio-catalog-harness.tsx", {
    locale: "en-US",
    storage: stremioStorage([cinemeta]),
    network,
  });
  await enDiscover.waitFor("label:The Matrix");
  expect(enDiscover.count("role:button[Movie]")).toBe(1);
  expect(enDiscover.count("role:button[Series]")).toBe(1);
  expect(enDiscover.count("role:button[Popular]")).toBe(1);
  expect(enDiscover.count("role:button[Featured · Year]")).toBe(1);
  expect(enDiscover.count("role:button[Featured · IMDb Rating]")).toBe(1);
  expect(enDiscover.count("role:button[Featured · Cinemeta]")).toBe(0);
  assertNoExplanatoryCopy(enDiscover.texts());
});
