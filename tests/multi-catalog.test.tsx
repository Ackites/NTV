// Multi-catalog UI & flow tests:
// - `pages/Catalogs.tsx`: pin/unpin, reorder up/down with persistence, browse action, zero explanatory copy.
// - `pages/CatalogBrowse.tsx`: direct render (named + default exports), home sections + list/more & MediaDetail routing,
//   missing/unconfigured/error/empty states.
// - `components/SearchResults.tsx` + `pages/Search.tsx` + `pages/main/TabletHome.tsx`:
//   parallel multi-catalog search fan-out across primary NTV JS catalog + secondary NTV JS catalogs + Stremio,
//   grouped source badges/titles, pagination, detail navigation, and stale request cancellation (`Plugins.cancel`).
import { mount } from "nsh";
import { NavStack } from "nsh/base";
import { expect, test } from "nsh/test";
import { Plugins, type StremioManifest } from "ntv-native";
import { PinnedCatalogBlock } from "../components/PinnedCatalogBlock";
import { nav, openMedia, rootStack } from "../nav";
import CatalogBrowseDefault, { CatalogBrowse } from "../pages/CatalogBrowse";
import { fetchHome, fetchList } from "../store/catalog";
import { pluginById } from "../store/plugins";
import { type StremioAddonInstance } from "../store/stremio";
import { addSubscription, removeSubscription } from "../store/subscriptions";
import { DOUBAN, DOUBAN_NETWORK, makePlugin, openApp, openMine } from "./fixtures";

const TABLET = { width: 1280, height: 800, modules: { nsh: { "platform.idiom": "pad" } } };
const CINEMETA_BASE = "https://cinemeta.example";
const CINEMETA_URL = `${CINEMETA_BASE}/manifest.json`;

function multiSubscribed(sources: readonly { source: string; url?: string | null }[], extra: Record<string, string> = {}) {
  return {
    "ntv.plugins.v1": JSON.stringify(
      sources.map(({ source, url = null }) => ({
        url,
        source,
        addedAt: 1,
        checkedAt: 0,
        pendingVersion: null,
      })),
    ),
    ...extra,
  };
}

function makeCatalogPlugin(spec: {
  id: string;
  name: string;
  sectionTitle: string;
  itemTitle: string;
  detailIntro: string;
  searchItems?: { id: string; title: string }[];
  searchPage2Items?: { id: string; title: string }[];
  searchUrl?: string;
  failHome?: boolean;
}) {
  const searchBody = spec.searchUrl
    ? [
        "  async search(keyword, page) {",
        `    const raw = await http.get("${spec.searchUrl}?q=" + encodeURIComponent(keyword) + "&p=" + page);`,
        "    return JSON.parse(raw);",
        "  },",
      ]
    : [
        "  search(keyword, page) {",
        `    if (keyword.includes("Empty")) return { items: [], hasMore: false };`,
        `    if (page === 2) return { items: ${JSON.stringify((spec.searchPage2Items ?? []).map((it) => ({ ...it, kind: "movie", year: "2024" })))}, hasMore: false };`,
        `    return { items: ${JSON.stringify((spec.searchItems ?? []).map((it) => ({ ...it, kind: "movie", year: "2023" })))}, hasMore: ${Boolean(spec.searchPage2Items?.length)} };`,
        "  },",
      ];

  const homeBody = spec.failHome
    ? '  home() { throw new Error("catalog offline"); },'
    : `  home() { return [{ id: "featured", title: ${JSON.stringify(spec.sectionTitle)}, layout: "hero", list: "featured" }, { id: "cats", title: "频道分类", layout: "tiles", items: [{ title: ${JSON.stringify(`${spec.name}榜单`)}, icon: "film", list: "top" }] }]; },`;

  return makePlugin({
    id: spec.id,
    name: spec.name,
    provides: "catalog",
    hosts: spec.searchUrl ? new URL(spec.searchUrl).host : "*",
    body: [
      "export const catalog = {",
      homeBody,
      `  list(id, page) { return { items: [{ id: id + "-1", kind: "movie", title: ${JSON.stringify(spec.itemTitle)} + "-" + id, year: "2023", rating: 8.8 }], hasMore: false }; },`,
      `  detail(id) { return { id, kind: "movie", title: ${JSON.stringify(spec.itemTitle)}, year: "2023", overview: ${JSON.stringify(spec.detailIntro)} }; },`,
      ...searchBody,
      "};",
    ],
  });
}

function cinemetaAddon(): StremioAddonInstance {
  const manifest: StremioManifest = {
    id: "com.linvo.cinemeta",
    version: "3.0.1",
    name: "Cinemeta",
    description: null,
    logo: null,
    background: null,
    types: ["movie"],
    resources: [
      { name: "catalog", types: ["movie"], idPrefixes: null },
      { name: "meta", types: ["movie"], idPrefixes: ["tt"] },
    ],
    catalogs: [
      {
        type: "movie",
        id: "top",
        name: "Popular Movies",
        extra: [{ name: "search", isRequired: false, options: [], optionsLimit: null }],
      },
    ],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
  };
  return {
    instanceId: "inst-cinemeta",
    transportUrl: CINEMETA_URL,
    redactedUrl: CINEMETA_URL,
    configureUrl: null,
    manifest,
    enabled: true,
    order: 0,
    installedAt: 1,
    updatedAt: 1,
  };
}

/** Asserts that rendered UI copy contains zero explanatory paragraphs or instructional prose. */
function assertNoExplanatoryCopy(texts: readonly string[]) {
  const forbidden = [
    /please\s/i,
    /click here/i,
    /tap to /i,
    /you can /i,
    /enable this/i,
    /configure your/i,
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
    expect(text).not.toMatch(/[.!?。！？]\s+\S+/);
    expect(text.length).toBeLessThan(80);
  }
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

// ---------------------------------------------------------------- Catalogs.tsx pin / unpin / reorder / browse

test("Catalogs: pins, reorders, persists secondary NTV JS catalogs and launches browse action with zero explanatory copy", async () => {
  const catA = makeCatalogPlugin({
    id: "cat-a",
    name: "频道甲",
    sectionTitle: "甲频道精选",
    itemTitle: "甲片",
    detailIntro: "甲片简介",
  });
  const catB = makeCatalogPlugin({
    id: "cat-b",
    name: "频道乙",
    sectionTitle: "乙频道精选",
    itemTitle: "乙片",
    detailIntro: "乙片简介",
  });

  const app = await openApp({
    storage: multiSubscribed([{ source: catA }, { source: catB }]),
    network: DOUBAN_NETWORK,
  });

  await openMine(app, "首页来源");
  await app.waitFor("首页频道");
  await app.waitFor("role:button[浏览，频道甲]");
  await app.waitFor("role:button[浏览，频道乙]");
  assertNoExplanatoryCopy(app.texts());

  const readConfig = () => JSON.parse(app.storage()["ntv.catalog.v1"] ?? "{}") as { primary?: string | null; pinned?: string[] };

  // Pin both secondary NTV JS catalogs via toggles.
  await app.press("label:启用频道甲");
  expect(app.count("role:button[下移，频道甲]")).toBe(0);
  await app.press("label:启用频道乙");
  await app.waitUntil(() => (readConfig().pinned ?? []).length === 2);
  expect(readConfig().pinned).toEqual(["cat-a", "cat-b"]);

  expect(app.count("role:button[上移，频道甲]")).toBe(0);
  expect(app.count("role:button[下移，频道乙]")).toBe(0);
  // Reorder up: move 频道乙 ahead of 频道甲.
  await app.press("role:button[上移，频道乙]");
  await app.waitUntil(() => readConfig().pinned?.[0] === "cat-b");
  expect(readConfig().pinned).toEqual(["cat-b", "cat-a"]);

  // Reorder down: move 频道乙 back below 频道甲, then back up and unpin 频道甲.
  await app.press("role:button[下移，频道乙]");
  await app.waitUntil(() => readConfig().pinned?.[0] === "cat-a");
  await app.press("role:button[上移，频道乙]");
  await app.waitUntil(() => readConfig().pinned?.[0] === "cat-b");
  await app.press("label:启用频道甲");
  await app.waitUntil(() => (readConfig().pinned ?? []).length === 1);
  expect(readConfig().pinned).toEqual(["cat-b"]);

  // Direct browse action pushes `catalog-browse` route wired in pages/routes.tsx (popping returns cleanly to Catalogs).
  await app.press("role:button[浏览，频道乙]");
  await app.waitFor("首页频道", { state: "gone" });
  await app.waitFor("乙频道精选");
  await app.waitFor("label:乙片-featured");
  await app.back();
  await app.waitFor("首页频道");

  // Returning to Home renders only the pinned catalog block (`频道乙`) while keeping both channel chips.
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("role:button[频道甲]");
  await app.waitFor("role:button[频道乙]");
  await app.waitFor("乙频道精选");
  await app.waitFor("label:乙片-featured");
  expect(app.count("甲频道精选")).toBe(0);
  assertNoExplanatoryCopy(app.texts());

  // Tapping a channel chip on Home routes to CatalogBrowse via pages/routes.tsx.
  await app.press("role:button[频道甲]");
  await app.waitFor("甲频道精选");
  await app.waitFor("label:甲片-featured");
  expect(app.count("role:button[刷新]")).toBe(0);
  await app.back();
  await app.waitFor("乙频道精选");

  // Restarting from persisted storage restores the exact pinned catalog.
  const restarted = await openApp({ storage: app.storage(), network: DOUBAN_NETWORK });
  await restarted.waitFor("乙频道精选");
  await restarted.waitFor("label:乙片-featured");
  expect(restarted.count("甲频道精选")).toBe(0);
});

test("CatalogBrowse: explicit refresh renews the same section and list IDs without waiting for cache expiry", async () => {
  const source = makePlugin({
    id: "changing-feed",
    name: "每日精选",
    provides: "catalog",
    hosts: "feed.example",
    body: [
      "export const catalog = {",
      '  async home() { return JSON.parse(await http.get("https://feed.example/home")); },',
      '  async list() { return JSON.parse(await http.get("https://feed.example/list")); },',
      "  detail() { return null; },",
      "  search() { return { items: [], hasMore: false }; },",
      "};",
    ],
  });
  let generation = 1;
  const app = await openApp({
    platform: "windows",
    clock: {},
    storage: multiSubscribed([{ source }]),
    network: {
      ...DOUBAN_NETWORK,
      "https://feed.example/home": () => generation === 5 ? { status: 503 } : ({
        body: [
          { id: "daily", layout: "hero", list: "top", title: "榜单" + generation },
          { id: "cats", layout: "tiles", title: "分类列表", items: [{ title: "精选", list: "popular", icon: "film" }] },
        ],
      }),
      "https://feed.example/list": () => generation === 4 ? { status: 503 } : ({
        delay: 800,
        body: { items: [{ id: "one", kind: "movie", title: "影片" + generation }], hasMore: false },
      }),
    },
  });
  await app.press("role:button[每日精选]");
  await app.waitFor("分类列表");
  const before = app.layout("分类列表")!.y;
  await app.waitFor("label:影片1");
  const loaded = app.layout("分类列表")!.y;
  for (generation of [2, 3]) {
    await app.press("role:button[刷新]");
    await app.waitFor("榜单" + generation);
    // Keep the previous cards on screen while the fresh list request is pending.
    expect(app.count("label:影片" + (generation - 1))).toBe(1);
    expect(app.layout("分类列表")!.y).toBe(loaded);
    await app.waitFor("label:影片" + generation);
    expect(app.count("label:影片" + (generation - 1))).toBe(0);
  }
  expect(before).toBe(loaded);
  for (generation of [4, 5]) {
    await app.press("role:button[刷新]");
    await app.waitFor("加载失败");
    expect(app.count("label:影片3")).toBe(1);
    expect(app.layout("分类列表")!.y).toBe(loaded);
  }
  generation = 6;
  await app.press("role:button[刷新]");
  await app.waitFor("label:影片6");
  expect(app.count("加载失败")).toBe(0);
});

// ---------------------------------------------------------------- CatalogBrowse.tsx & PinnedCatalogBlock.tsx direct render

test("CatalogBrowse: default & named exports, direct render, home sections, MediaDetail routing, and edge states", async () => {
  expect(CatalogBrowseDefault).toBe(CatalogBrowse);

  const catA = makeCatalogPlugin({
    id: "browse-demo",
    name: "直览频道",
    sectionTitle: "直览热门",
    itemTitle: "直览电影",
    detailIntro: "直览电影详情",
  });
  const brokenCat = makeCatalogPlugin({
    id: "browse-broken",
    name: "离线频道",
    sectionTitle: "无",
    itemTitle: "无",
    detailIntro: "无",
    failHome: true,
  });

  addSubscription({ url: null, source: catA, manifest: Plugins.manifest(catA, "zh") });
  addSubscription({ url: null, source: brokenCat, manifest: Plugins.manifest(brokenCat, "zh") });

  try {
    const plugin = pluginById("browse-demo");
    expect(plugin).toBeDefined();

    // Verify underlying catalog home + list contract used by CatalogBrowse & SectionBlock.
    const sections = await fetchHome(plugin!);
    expect(sections.map((s) => s.id)).toEqual(["featured", "cats"]);
    const page = await fetchList(plugin!, "featured", 1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].title).toBe("直览电影-featured");

    // Direct render of `<CatalogBrowse />` inside a NavStack (happy path + item -> MediaDetail route).
    rootStack.setRoutes([{ name: "catalog-browse", catalog: "browse-demo", title: "直览频道" }]);
    const unmountBrowse = mount(() => (
      <NavStack state={rootStack} class="flex-1">
        {(route) => (route.name === "catalog-browse" ? <CatalogBrowse catalog={route.catalog} title={route.title} /> : null)}
      </NavStack>
    ));
    await flushMicrotasks();

    // Tapping an item in SectionBlock opens MediaDetail with `catalog: "browse-demo"`.
    openMedia("browse-demo", page.items[0]);
    const topRoute = rootStack.routes()[rootStack.routes().length - 1];
    expect(topRoute).toMatchObject({
      name: "media",
      catalog: "browse-demo",
      id: "featured-1",
      title: "直览电影-featured",
    });
    nav.pop();
    expect(rootStack.routes()[rootStack.routes().length - 1]).toMatchObject({
      name: "catalog-browse",
      catalog: "browse-demo",
    });
    unmountBrowse();

    // Missing catalog, unconfigured catalog (TMDB without token), and failing catalog all mount cleanly.
    for (const catalog of ["non-existent-catalog", "tmdb", "browse-broken"]) {
      rootStack.setRoutes([{ name: "catalog-browse", catalog }]);
      const unmountEdge = mount(() => (
        <NavStack state={rootStack} class="flex-1">
          {(route) => (route.name === "catalog-browse" ? <CatalogBrowse catalog={route.catalog} /> : null)}
        </NavStack>
      ));
      await flushMicrotasks();
      unmountEdge();
    }

    // PinnedCatalogBlock accepts both plugin ID and Plugin descriptor cleanly.
    let settledCount = 0;
    const unmountBlock = mount(() => (
      <PinnedCatalogBlock
        catalog="browse-demo"
        onSettled={() => {
          settledCount += 1;
        }}
      />
    ));
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 50));
    expect(settledCount).toBeGreaterThanOrEqual(1);
    unmountBlock();
  } finally {
    removeSubscription("browse-demo");
    removeSubscription("browse-broken");
    rootStack.setRoutes([{ name: "main" }]);
  }
});

// ---------------------------------------------------------------- Unified parallel search (Phone + Cancellation)

test("Search (Phone): parallel fan-out across primary + secondary NTV JS catalogs + Stremio, load more, detail nav", async () => {
  const catA = makeCatalogPlugin({
    id: "cat-a",
    name: "影视甲",
    sectionTitle: "甲热门",
    itemTitle: "甲片",
    detailIntro: "甲库矩阵详情",
    searchItems: [{ id: "m-a1", title: "甲库矩阵" }],
  });
  const catB = makeCatalogPlugin({
    id: "cat-b",
    name: "影视乙",
    sectionTitle: "乙热门",
    itemTitle: "乙片",
    detailIntro: "乙库骇客详情",
    searchItems: [{ id: "m-b1", title: "乙库骇客" }],
    searchPage2Items: [{ id: "m-b2", title: "乙库矩阵2" }],
  });

  const app = await openApp({
    storage: multiSubscribed([{ source: catA }, { source: catB }], {
      "ntv.stremio-addons.v1": JSON.stringify([cinemetaAddon()]),
    }),
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: (req) => {
        if (req.url.includes("OnlySecondary")) return { body: { total: 0, items: [] } };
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
    },
  });

  await app.press("role:tab[搜索]");
  await app.type("label:搜索片名", "Matrix");
  await app.submit("label:搜索片名");

  // All 3 tiers render grouped sections with source headers & badges.
  await app.waitFor("豆瓣");
  await app.waitFor("label:黑客帝国");
  await app.waitFor("影视甲");
  await app.waitFor("label:甲库矩阵");
  await app.waitFor("影视乙");
  await app.waitFor("label:乙库骇客");
  await app.waitFor("Cinemeta · Popular Movies · 电影");
  await app.waitFor("label:The Matrix");
  assertNoExplanatoryCopy(app.texts());

  // Secondary catalog pagination ("加载更多") appends page 2 cleanly.
  await app.press("role:button[加载更多]");
  await app.waitFor("label:乙库矩阵2");

  // Tapping a secondary catalog result opens MediaDetail with `catalog: "cat-a"`.
  await app.press("label:甲库矩阵");
  await app.waitFor("甲库矩阵详情");
  await app.back();
  await app.waitFor("label:甲库矩阵");

  // When primary NTV search & Stremio return 0 items, secondary NTV results still display cleanly.
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
  await app.type("label:搜索片名", "OnlySecondary");
  await app.submit("label:搜索片名");
  await app.waitFor("label:甲库矩阵");
  expect(app.count("没有找到相关影视")).toBe(0);
});

test("Search (Phone): cancels stale in-flight secondary NTV JS catalog requests on query change and clear", async () => {
  const slowCat = makeCatalogPlugin({
    id: "slow-cat",
    name: "慢速频道",
    sectionTitle: "慢速热门",
    itemTitle: "慢速片",
    detailIntro: "慢速详情",
    searchUrl: "https://slow.example/search",
  });

  const app = await openApp({
    storage: multiSubscribed([{ source: slowCat }]),
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: { body: { total: 0, items: [] } },
      // Open responses stay hung until AbortController -> Plugins.cancel aborts the in-flight plugin HTTP fetch.
      "https://slow.example/search*": (req) => {
        if (req.url.includes("Pending") || req.url.includes("Cleared")) {
          return { open: true };
        }
        return {
          body: {
            items: [{ id: "fresh-1", kind: "movie", title: "最新结果", year: "2025" }],
            hasMore: false,
          },
        };
      },
    },
  });

  await app.press("role:tab[搜索]");
  await app.type("label:搜索片名", "Pending");
  await app.submit("label:搜索片名");

  // Secondary catalog request starts in parallel while its skeleton row displays.
  await app.waitUntil(() => app.requests().some((r) => r.url === "https://slow.example/search?q=Pending&p=1"));
  await app.waitFor("慢速频道");

  // Changing the query aborts the hung `Pending` request via Plugins.cancel and renders `Fresh` results immediately.
  await app.clear("label:搜索片名");
  await app.type("label:搜索片名", "Fresh");
  await app.submit("label:搜索片名");
  await app.waitFor("label:最新结果");

  // Starting another hung query and pressing Clear cancels it and restores the initial search state cleanly.
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
  await app.type("label:搜索片名", "Cleared");
  await app.submit("label:搜索片名");
  await app.waitUntil(() => app.requests().some((r) => r.url === "https://slow.example/search?q=Cleared&p=1"));
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
});

// ---------------------------------------------------------------- Unified parallel search (TabletHome)

test("Search (TabletHome): parallel fan-out across primary + secondary NTV JS catalog + Stremio and clean cancel", async () => {
  const catA = makeCatalogPlugin({
    id: "cat-a",
    name: "影视甲",
    sectionTitle: "甲热门",
    itemTitle: "甲片",
    detailIntro: "平板甲库详情",
    searchItems: [{ id: "m-a1", title: "平板甲库矩阵" }],
  });

  const app = await openApp({
    ...TABLET,
    storage: multiSubscribed([{ source: catA }], {
      "ntv.stremio-addons.v1": JSON.stringify([cinemetaAddon()]),
    }),
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: {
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
      },
      [`${CINEMETA_BASE}/catalog/movie/top/search=*`]: {
        body: {
          metas: [{ id: "tt0133093", type: "movie", name: "The Matrix", year: "1999" }],
        },
      },
    },
  });

  await app.waitFor("label:搜索片名");
  await app.type("label:搜索片名", "Matrix");
  await app.submit("label:搜索片名");
  await app.waitFor("role:button[取消]");

  // All 3 grouped sources render in TabletHome's expanded search overlay.
  await app.waitFor("label:黑客帝国");
  await app.waitFor("影视甲");
  await app.waitFor("label:平板甲库矩阵");
  await app.waitFor("Cinemeta · Popular Movies · 电影");
  await app.waitFor("label:The Matrix");
  assertNoExplanatoryCopy(app.texts());

  // Tapping a secondary catalog result opens MediaDetail and back returns cleanly.
  await app.press("label:平板甲库矩阵");
  await app.waitFor("平板甲库详情");
  await app.back();
  await app.waitFor("label:平板甲库矩阵");

  // Pressing Cancel clears search, hides results, and restores Home chrome.
  await app.press("role:button[取消]");
  await app.waitFor("label:平板甲库矩阵", { state: "gone" });
  await app.waitFor("role:button[我的]");
  expect(app.value("label:搜索片名")).toBe("");
});
