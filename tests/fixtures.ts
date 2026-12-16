// Shared fake data, plugin builders and navigation helpers for flow and perf tests.
import { open, type OpenOptions } from "nsh/test";
import type { PageMeta } from "ntv-native";
import type { CoverExtractResult, CoverFetchResult, CoverHas, CoverRequest, CoverSaveResult } from "ntv-player";

export const APP = "../App.tsx";

/** Shared tablet form-factor viewport and idiom override for headless tests. */
export const TABLET: OpenOptions = {
  width: 1280,
  height: 800,
  modules: { nsh: { "platform.idiom": "pad" } },
};

/** Shared 10-foot Android TV viewport (1080p @ 2x logical 960x540) and idiom override for headless tests. */
export const TV: OpenOptions = {
  width: 960,
  height: 540,
  modules: { nsh: { "platform.idiom": "tv" } },
};

/** Shared Windows desktop viewport fixture (default window size). */
export const DESKTOP: OpenOptions = {
  platform: "windows",
  width: 1280,
  height: 800,
};

/** Shared Windows desktop fixture at the configured minimum window size. */
export const DESKTOP_MIN: OpenOptions = {
  platform: "windows",
  width: 920,
  height: 600,
};

export const openApp = (options: OpenOptions = {}) => {
  const covers = fakeCovers();
  const pageMeta = fakePageMeta();
  const isDesktopTarget =
    options.platform === "windows" || options.platform === "macos" || options.platform === "linux";
  // On desktop hosts `ntv-player` compiles `Downloads.available()` / `Cast.available()` as false;
  // phone and tablet headless tests emulate Android availability unless explicitly overridden.
  const mobileCapabilities: Record<string, boolean> = isDesktopTarget
    ? {}
    : { "Downloads.available": true, "Cast.available": true };
  return open(APP, {
    locale: "zh-CN",
    ...options,
    modules: {
      ...options.modules,
      "ntv-player": {
        ...mobileCapabilities,
        ...covers.module,
        ...(options.modules?.["ntv-player"] ?? {}),
      },
      "ntv-native": {
        ...pageMeta.module,
        ...(options.modules?.["ntv-native"] ?? {}),
      },
    },
  });
};
export type TestApp = Awaited<ReturnType<typeof openApp>>;

/** A media snapshot (matching store/snapshot.ts). */
export const snap = (id: string, title: string) => ({ catalog: "douban", id, title, poster: null, backdrop: null, year: "1994", rating: 9.7 });

/** Builds one playback history entry (matching store/history.ts). */
export const historyEntry = (more: Record<string, unknown> = {}) => ({
  media: snap("movie/1", "测试影片"),
  instance: "a",
  itemId: "1",
  lineName: "m3u8",
  episodeIndex: 1,
  episodeName: "第02集",
  position: 754,
  duration: 2700,
  updatedAt: 1,
  ...more,
});

export const historyStorage = (...entries: Record<string, unknown>[]) => ({
  "ntv.history.v3": JSON.stringify(entries),
});

export const HISTORY = historyStorage(historyEntry());

/** Builds an NTV v2 plugin script from manifest fields and body lines. */
export function makePlugin(spec: {
  id: string;
  name: string;
  provides: string;
  version?: number;
  hosts?: string;
  meta?: string[];
  body: string | string[];
}): string {
  const header = [
    "// ==NTVPlugin==",
    `// @id ${spec.id}`,
    `// @name ${spec.name}`,
    `// @version ${spec.version ?? 1}`,
    "// @api 2",
    `// @provides ${spec.provides}`,
    ...(spec.hosts ? [`// @hosts ${spec.hosts}`] : []),
    ...(spec.meta ?? []),
    "// ==/NTVPlugin==",
  ];
  return [...header, ...(Array.isArray(spec.body) ? spec.body : [spec.body])].join("\n");
}

/** Opens Shawshank's detail page from the Douban home page. */
export async function openShawshank(app: TestApp) {
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
}

/** Opens Shawshank's detail page, presses Play, and optionally waits for the player header text. */
export async function playShawshank(app: TestApp, waitFor: string | null = "甲站 · 第01集") {
  await openShawshank(app);
  await app.press("role:button[播放]");
  if (waitFor) await app.waitFor(waitFor);
}

/**
 * Opens a section under "我的" / "Mine":
 * - Phone: taps the Mine tab first, then selects `item`.
 * - Desktop: browse roots (History, Favorites, Open Link) live in the main sidebar; Settings categories
 *   open via the pinned bottom Settings button first when not already visible.
 */
export async function openMine(app: TestApp, item?: string) {
  if (app.shows("role:tab[我的]")) {
    await app.press("role:tab[我的]");
  } else if (app.shows("role:tab[Mine]")) {
    await app.press("role:tab[Mine]");
  } else if (item && !app.shows(item) && !app.shows("id:desktop-settings-nav")) {
    if (app.shows("设置")) {
      await app.press("设置");
    } else if (app.shows("Settings")) {
      await app.press("Settings");
    }
    await app.waitFor("id:desktop-settings-nav");
  }
  if (!item) return;
  try {
    await app.press(item);
  } catch (err: unknown) {
    if (typeof err === "object" && err !== null && (err as { code?: string }).code === "ERR_NSH_TEST_COVERED") {
      await app.scroll(item, 300);
      await app.press(item);
      return;
    }
    throw err;
  }
}

/** Opens Mine -> Plugins -> Add plugin. */
export async function openAddPlugin(app: TestApp) {
  await openMine(app, "插件");
  await app.press("role:button[添加插件]");
}

/** A minimal fake of the Douban API: Shawshank for Top250, other rankings named after listId; credits/stills/images omitted. */
export const DOUBAN = "https://m.douban.com/rexxar/api/v2";

export const shawshank = (more: Record<string, unknown> = {}) => ({
  id: "1292052",
  title: "肖申克的救赎",
  original_title: "The Shawshank Redemption",
  year: "1994",
  intro: "一场谋杀案使银行家安迪蒙冤入狱。",
  genres: ["剧情", "犯罪"],
  countries: ["美国"],
  durations: ["142分钟"],
  rating: { count: 10, value: 9.7 },
  ...more,
});

export const DOUBAN_NETWORK = {
  [`${DOUBAN}/subject_collection/*`]: (request: { url: string }) => {
    const listId = request.url.split("/subject_collection/")[1].split("/")[0];
    const top = listId === "movie_top250";
    return {
      body: {
        total: 1,
        subject_collection_items: [
          {
            id: top ? "1292052" : listId,
            type: "movie",
            title: top ? "肖申克的救赎" : `片-${listId}`,
            card_subtitle: "1994 / 美国 / 剧情",
            rating: { count: 10, value: 9.7 },
            pic: { large: "https://img3.doubanio.com/view/photo/m_ratio_poster/public/p1.jpg" },
          },
        ],
      },
    };
  },
  [`${DOUBAN}/movie/recommend*`]: (request: { url: string }) => {
    const tags = new URL(request.url).searchParams.get("tags") ?? "movie";
    return {
      body: {
        total: 1,
        items: [
          {
            id: `rec-movie-${tags}`,
            type: "movie",
            title: `片-${tags}`,
            card_subtitle: "2024 / 美国 / 动作",
            rating: { count: 100, value: 8.5 },
            pic: { large: "https://img3.doubanio.com/view/photo/m_ratio_poster/public/p1.jpg" },
          },
        ],
      },
    };
  },
  [`${DOUBAN}/tv/recommend*`]: (request: { url: string }) => {
    const tags = new URL(request.url).searchParams.get("tags") ?? "tv";
    return {
      body: {
        total: 1,
        items: [
          {
            id: `rec-tv-${tags}`,
            type: "tv",
            title: `剧-${tags}`,
            card_subtitle: "2024 / 中国大陆 / 剧情",
            rating: { count: 100, value: 8.5 },
            pic: { large: "https://img3.doubanio.com/view/photo/m_ratio_poster/public/p1.jpg" },
          },
        ],
      },
    };
  },
  [`${DOUBAN}/movie/1292052`]: { body: shawshank() },
  [`${DOUBAN}/movie/1292052/recommendations`]: {
    body: [
      { id: "1292064", type: "movie", title: "楚门的世界", rating: { count: 10, value: 9.4 } },
      { id: "1292052", type: "movie", title: "肖申克的救赎" },
    ],
  },
};

/** One film of an Apple CMS resource site (search and detail sharing one response). */
export function cmsBody(name: string, year: string, from = "线路A", url = "第01集$https://a.example/1.m3u8#第02集$https://a.example/2.m3u8") {
  return {
    code: 1,
    msg: "数据列表",
    page: 1,
    pagecount: 1,
    limit: 20,
    total: 1,
    list: [{ vod_id: 7, vod_name: name, vod_year: year, vod_pic: "", vod_remarks: "HD", type_id: 6, vod_play_from: from, vod_play_url: url }],
  };
}

export const SITE_A = "https://a.example/api.php/provide/vod/";
export const SITE_B = "https://b.example/api.php/provide/vod/";

/** Presets Apple CMS playback source instances (matching store/instances.ts). */
export const cmsInstances = (...sites: [id: string, name: string, api: string][]) => ({
  "ntv.instances.v1": JSON.stringify(sites.map(([id, name, api]) => ({ id, plugin: "maccms", name, config: { api } }))),
});

/** Site A only with Douban API faked. */
export function cmsWith(name: string, year: string, from?: string, url?: string) {
  return {
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: { body: cmsBody(name, year, from, url) } },
  };
}

export const PLUGIN_URL = "https://ext.example/demo.js";

export function demoPlugin(version: number, hosts = "api.demo.example", id = "demo") {
  return makePlugin({
    id,
    name: "示例来源",
    version,
    provides: "catalog",
    hosts,
    meta: ["// @description 测试用插件"],
    body: [
      "export const catalog = {",
      '  home() { return [{ id: "hot", title: "示例热门", layout: "hero", list: "hot" }, { id: "cats", title: "分类", layout: "tiles", items: [{ title: "示例分类", icon: "不认识", list: "cat" }] }]; },',
      '  list(id, page) { return { items: [{ id: id + "1", kind: "movie", title: "示例的片" + id }], hasMore: false }; },',
      "  detail(id) { return null; },",
      "  search(keyword, page) { return { items: [], hasMore: false }; },",
      "};",
    ],
  });
}

/** Presets one subscribed plugin entry (matching store/subscriptions.ts). */
export const subscribed = (source: string, extra: Record<string, string> = {}, url: string | null = PLUGIN_URL) => ({
  "ntv.plugins.v1": JSON.stringify([{ url, source, addedAt: 1, checkedAt: 0, pendingVersion: null }]),
  ...extra,
});

/** Presets one pasted local plugin (no URL, so never checked for updates). */
export const pasted = (source: string) => subscribed(source, {}, null);

/** Catalog plugin whose detail exercises facts, built-in overview, on-demand posters, failing section and text. */
export function sectionsPlugin() {
  return demoPlugin(1)
    .replace(
      '  list(id, page) { return { items: [{ id: id + "1", kind: "movie", title: "示例的片" + id }], hasMore: false }; },',
      '  list(id, page) { if (id === "boom") throw new Error("坏了"); return { items: [{ id: id + "1", kind: "movie", title: "示例的片" + id }], hasMore: false }; },',
    )
    .replace(
      "  detail(id) { return null; },",
      [
        '  detail(id) { return { id, kind: "movie", title: "示例的片" + id, overview: "示例简介", sections: [',
        '    { id: "facts", title: "资料", layout: "facts", items: [{ label: "年份", value: 1994 }] },',
        '    { id: "overview" },',
        '    { id: "series", title: "同系列", layout: "posters", list: "cat" },',
        '    { id: "broken", title: "坏的区块", layout: "posters", list: "boom" },',
        '    { id: "notes", title: "幕后", layout: "text", text: "幕后的一段话" },',
        "  ] }; },",
      ].join("\n"),
    );
}

export function seasonsPlugin() {
  return demoPlugin(1)
    .replace(
      '  list(id, page) { return { items: [{ id: id + "1", kind: "movie", title: "示例的片" + id }], hasMore: false }; },',
      '  list(id, page) { return { items: [{ id: "show", kind: "tv", title: "示例剧" }], hasMore: false }; },',
    )
    .replace(
      "  detail(id) { return null; },",
      [
        '  detail(id) { return { id, kind: "tv", title: "示例剧", year: 2011, ids: { tmdb: 9 }, seasons: [',
        '    { number: 1, title: "第 1 季", year: 2011 }, { number: 2, title: "第 2 季", year: 2012 },',
        "  ] }; },",
      ].join("\n"),
    );
}

export const DRIVE_URL = "https://ext.example/drive.js";

export const DRIVE_PLUGIN = makePlugin({
  id: "drive",
  name: "示例网盘",
  provides: "source",
  hosts: "*",
  meta: [
    "// @description 测试用播放源插件",
    "// @setting TOKEN secret 访问令牌",
    "// @field site url 站点地址",
    "// @field original bool 原画优先",
    "// @field region select 地区",
    "// @option region cn 国内",
    "// @option region hk 香港",
  ],
  body: [
    'export function validate() { if (config.TOKEN !== "t") throw new Error("令牌不对"); }',
    "export const source = {",
    '  validate() { return { site: config.site.replace(/[/]+$/, "") }; },',
    '  search(keyword) { return { items: [{ id: "f1", title: keyword, year: "1994", remarks: "网盘" }], hasMore: false }; },',
    '  detail(id) { const name = (config.original ? "原画" : "流畅") + "-" + config.region; return { id, title: "肖申克的救赎", lines: [{ name, episodes: [{ name: "上", url: config.site + "/a.mp4" }, { name: "下", url: config.site + "/b.mkv" }] }] }; },',
    "};",
  ],
});

export const BOTH_SITES = {
  ...DOUBAN_NETWORK,
  [`${SITE_A}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路A") },
  [`${SITE_B}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路B") },
};

export const RESOLVER_URL = "https://ext.example/resolver.js";

export const RESOLVER_PLUGIN = makePlugin({
  id: "share-resolver",
  name: "示例解析",
  provides: "resolver",
  hosts: "api.share.example",
  meta: ["// @match *.share.example"],
  body: [
    "export const resolver = {",
    "  async resolve(url) {",
    '    if (url.includes("fail")) return null;',
    '    const r = await http.request({ method: "POST", url: "https://api.share.example/parse", body: JSON.stringify({ url }) });',
    '    return { url: JSON.parse(r.body).m3u8, headers: { Referer: "https://v.share.example/" } };',
    "  },",
    "};",
  ],
});

export function sharedOnly(episodes = "第01集$https://v.share.example/share/1#第02集$https://v.share.example/share/fail") {
  return { body: cmsBody("肖申克的救赎", "1994", "分享", episodes) };
}

/** Stand-in for the native downloads module: starts downloading at 45%, completes on `finish()`, marks links expired on `expire(id)`. */
export function fakeDownloads() {
  type Task = { id: string; media: { url: string; headers: Record<string, string>; key: string; connections: number; renewable: boolean; expiresAt?: number | null }; meta: string };
  const tasks: Task[] = [];
  const renewed: { id: string; url: string; headers: Record<string, string>; expiresAt: number | null }[] = [];
  const expired = new Set<string>();
  let done = false;
  return {
    tasks,
    renewed,
    finish: () => (done = true),
    expire: (id: string) => expired.add(id),
    module: {
      "Downloads.add": (task: Task) => {
        tasks.push(task);
      },
      "Downloads.list": () =>
        tasks.map((t, i) => ({
          ...t,
          renew: expired.has(t.id),
          state: done ? "done" : "downloading",
          percent: done ? 100 : 45,
          bytes: 300 * 1024 * 1024,
          addedAt: i,
        })),
      "Downloads.renew": (id: string, url: string, headers: Record<string, string>, expiresAt: number | null) => {
        expired.delete(id);
        renewed.push({ id, url, headers, expiresAt });
        const task = tasks.find((t) => t.id === id);
        if (task) task.media = { ...task.media, url, headers, expiresAt };
      },
      "Downloads.pause": () => {},
      "Downloads.resume": () => {},
      "Downloads.remove": (id: string) => {
        tasks.splice(tasks.findIndex((t) => t.id === id), 1);
      },
    },
  };
}

/** Valid minimal 1x1 JPEG image encoded as standard RFC 4648 base64 for cover engine tests. */
export const TINY_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

export interface FakeCoversOptions {
  /** Pre-populated persistent Layer 4 custom covers (`key -> base64`). */
  initialCustom?: Record<string, string>;
  /** Pre-populated Layer 1–3 auto-cached covers (`key -> base64`). */
  initialCache?: Record<string, string>;
  /** Custom handler overriding `Covers.fetchImage`. */
  onFetchImage?: (req: CoverRequest) => CoverFetchResult | Promise<CoverFetchResult>;
  /** Custom handler overriding `Covers.extractVideo`. */
  onExtractVideo?: (req: CoverRequest) => CoverExtractResult | Promise<CoverExtractResult>;
}

/**
 * In-memory stand-in for `ntv-player`'s `Covers` module supporting two-tier storage (`custom` over `cache`),
 * `get`, `has`, `saveCustom`, `removeCustom`, `fetchImage`, `extractVideo`, and `clearCache`.
 */
export function fakeCovers(options: FakeCoversOptions = {}) {
  const custom = new Map<string, string>(Object.entries(options.initialCustom ?? {}));
  const cache = new Map<string, string>(Object.entries(options.initialCache ?? {}));
  const fetched: CoverRequest[] = [];
  const extracted: CoverRequest[] = [];
  const saved: Array<{ key: string; imageBase64: string }> = [];
  const removed: string[] = [];
  let clearedCount = 0;

  return {
    custom,
    cache,
    fetched,
    extracted,
    saved,
    removed,
    get clearedCount() {
      return clearedCount;
    },
    module: {
      "Covers.get": (key: string): string | null => custom.get(key) ?? cache.get(key) ?? null,
      "Covers.has": (key: string): CoverHas => ({
        exists: custom.has(key) || cache.has(key),
        custom: custom.has(key),
      }),
      "Covers.saveCustom": (key: string, imageBase64: string): CoverSaveResult => {
        const clean = imageBase64.trim();
        if (!clean) return { ok: false, bytes: 0 };
        saved.push({ key, imageBase64: clean });
        custom.set(key, clean);
        return { ok: true, bytes: Buffer.from(clean, "base64").byteLength };
      },
      "Covers.removeCustom": (key: string): void => {
        removed.push(key);
        custom.delete(key);
      },
      "Covers.fetchImage": async (req: CoverRequest): Promise<CoverFetchResult> => {
        fetched.push(req);
        if (options.onFetchImage) {
          const res = await options.onFetchImage(req);
          if (res.ok && !cache.has(req.key)) cache.set(req.key, TINY_JPEG_BASE64);
          return res;
        }
        cache.set(req.key, TINY_JPEG_BASE64);
        return { ok: true, bytes: Buffer.from(TINY_JPEG_BASE64, "base64").byteLength };
      },
      "Covers.extractVideo": async (req: CoverRequest): Promise<CoverExtractResult> => {
        extracted.push(req);
        if (options.onExtractVideo) {
          const res = await options.onExtractVideo(req);
          if (res.ok && !cache.has(req.key)) cache.set(req.key, TINY_JPEG_BASE64);
          return res;
        }
        cache.set(req.key, TINY_JPEG_BASE64);
        return { ok: true, layer: "frame", durationMs: 120_000 };
      },
      "Covers.clearCache": (): void => {
        cache.clear();
        clearedCount += 1;
      },
    },
  };
}

export interface FakePageMetaOptions {
  /** URL -> partial `PageMeta` or `Error` responses (exact URL match). */
  pages?: Record<string, Partial<PageMeta> | Error>;
  /** Custom async handler overriding `Resolvers.fetchPageMeta`. */
  handler?: (url: string, cancel?: string | null) => PageMeta | Promise<PageMeta>;
}

const FAKE_DIRECT_EXT_RE = /\.(m3u8|mpd|mp4|m4v|mkv|webm|mov|avi|ts|m2ts)(\?.*)?$/i;

/**
 * In-memory stand-in for `ntv-native`'s `Resolvers.fetchPageMeta` and `Resolvers.cancel`.
 * Avoids live network requests in headless tests while recording calls and cancellation tokens.
 */
export function fakePageMeta(options: FakePageMetaOptions = {}) {
  const calls: Array<{ url: string; cancel: string | null | undefined }> = [];
  const cancelled: string[] = [];

  return {
    calls,
    cancelled,
    module: {
      "Resolvers.fetchPageMeta": async (url: string, cancel?: string | null): Promise<PageMeta> => {
        calls.push({ url, cancel });
        if (options.handler) return await options.handler(url, cancel);
        const mapped = options.pages?.[url];
        if (mapped instanceof Error) throw mapped;
        if (mapped) {
          return {
            url,
            finalUrl: mapped.finalUrl ?? url,
            isHtml: mapped.isHtml ?? true,
            contentType: mapped.contentType ?? (mapped.isHtml === false ? "video/mp4" : "text/html"),
            title: mapped.title ?? null,
            image: mapped.image ?? null,
          };
        }
        const isDirect = FAKE_DIRECT_EXT_RE.test(url);
        return {
          url,
          finalUrl: url,
          isHtml: !isDirect,
          contentType: isDirect
            ? /\.m3u8(\?.*)?$/i.test(url)
              ? "application/vnd.apple.mpegurl"
              : "video/mp4"
            : "text/html",
          title: null,
          image: null,
        };
      },
      "Resolvers.cancel": (token: string): void => {
        cancelled.push(token);
      },
    },
  };
}
