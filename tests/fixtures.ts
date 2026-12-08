// The fake data and stand-ins the flow tests share: a Douban API, an Apple CMS resource site, example plugins (subscribed, playback source, web resolver, detail sections, a multi-season show),
// a stand-in for the native downloads module and the way preset storage is written (matching the keys and shapes of store/). The cases are split by feature into the *.test.tsx files here.
import { open, type OpenOptions } from "nsh/test";

/** The app entry point (relative to the test files, all of which live in this directory). */
export const APP = "../App.tsx";

/**
 * Opens the app in Simplified Chinese, which the cases are written against, unless `options.locale` names another language
 * (nsh tests open apps in en-US by default).
 */
export const openApp = (options: OpenOptions = {}) => open(APP, { locale: "zh-CN", ...options });
/** A media snapshot (the same as store/snapshot.ts). */
export const snap = (id: string, title: string) => ({ catalog: "douban", id, title, poster: null, backdrop: null, year: "1994", rating: 9.7 });

/** Presets one playback history entry (matching the key and shape of store/history.ts). */
export const HISTORY = {
  "ntv.history.v3": JSON.stringify([
    {
      media: snap("movie/1", "测试影片"),
      instance: "a",
      itemId: "1",
      lineName: "m3u8",
      episodeIndex: 1,
      episodeName: "第02集",
      position: 754,
      duration: 2700,
      updatedAt: 1,
    },
  ]),
};

/** A minimal fake of the Douban API: one media per ranking (The Shawshank Redemption for Top250 and the rest named after the ranking id) plus The Shawshank Redemption's detail.
 * The credits, the stills and the image requests are left out (they fail) and the pages should still display. */
export const DOUBAN = "https://m.douban.com/rexxar/api/v2";

/** The Douban detail of The Shawshank Redemption, with `more` overriding or adding fields. */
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
  [`${DOUBAN}/movie/1292052`]: { body: shawshank() },
  // The related items: another film plus itself (which should be dropped)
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

/** Presets an Apple CMS playback source instance (matching the key and shape of store/instances.ts). */
export const cmsInstances = (...sites: [id: string, name: string, api: string][]) => ({
  "ntv.instances.v1": JSON.stringify(sites.map(([id, name, api]) => ({ id, plugin: "maccms", name, config: { api } }))),
});

/** Site A only, returning `body`, with the Douban API faked as usual. */
export function cmsWith(name: string, year: string, from?: string, url?: string) {
  return {
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: { body: cmsBody(name, year, from, url) } },
  };
}

/** The URL and source of a subscribed plugin: a hero section on the home page and a category tile (with an unrecognized icon) pointing at another ranking, one film each; `hosts` are the reachable hosts it declares. */
export const PLUGIN_URL = "https://ext.example/demo.js";

export function demoPlugin(version: number, hosts = "api.demo.example", id = "demo") {
  return [
    "// ==NTVPlugin==",
    `// @id ${id}`,
    "// @name 示例来源",
    `// @version ${version}`,
    "// @api 2",
    "// @provides catalog",
    "// @description 测试用插件",
    `// @hosts ${hosts}`,
    "// ==/NTVPlugin==",
    "export const catalog = {",
    '  home() { return [{ id: "hot", title: "示例热门", layout: "hero", list: "hot" }, { id: "cats", title: "分类", layout: "tiles", items: [{ title: "示例分类", icon: "不认识", list: "cat" }] }]; },',
    '  list(id, page) { return { items: [{ id: id + "1", kind: "movie", title: "示例的片" + id }], hasMore: false }; },',
    "  detail(id) { return null; },",
    "  search(keyword, page) { return { items: [], hasMore: false }; },",
    "};",
  ].join("\n");
}

/** Presets one subscription (matching the key and shape of store/subscriptions.ts). */
export const subscribed = (source: string, extra: Record<string, string> = {}, url: string | null = PLUGIN_URL) => ({
  "ntv.plugins.v1": JSON.stringify([{ url, source, addedAt: 1, checkedAt: 0, pendingVersion: null }]),
  ...extra,
});

/** Presets one plugin added by pasting its script: the same entry without a URL, so it is never checked for updates. */
export const pasted = (source: string) => subscribed(source, {}, null);

/** An example plugin whose detail carries sections: the information, the synopsis (built in), an on-demand same-series section, a failing section and a passage of text. */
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

/** An example media library with one show of two seasons (like TMDB: one entry for the show and the detail listing the seasons). */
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

/** A third-party playback source plugin whose instance setting `site` is the site's address (any host) and which returns a film of the same title with one line of two episodes. */
export const DRIVE_URL = "https://ext.example/drive.js";

export const DRIVE_PLUGIN = [
  "// ==NTVPlugin==",
  "// @id drive",
  "// @name 示例网盘",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// @description 测试用播放源插件",
  "// @hosts *",
  "// @setting TOKEN secret 访问令牌",
  "// @field site url 站点地址",
  "// @field original bool 原画优先",
  "// @field region select 地区",
  "// @option region cn 国内",
  "// @option region hk 香港",
  "// ==/NTVPlugin==",
  'export function validate() { if (config.TOKEN !== "t") throw new Error("令牌不对"); }',
  "export const source = {",
  '  validate() { return { site: config.site.replace(/[/]+$/, "") }; },',
  '  search(keyword) { return { items: [{ id: "f1", title: keyword, year: "1994", remarks: "网盘" }], hasMore: false }; },',
  '  detail(id) { const name = (config.original ? "原画" : "流畅") + "-" + config.region; return { id, title: "肖申克的救赎", lines: [{ name, episodes: [{ name: "上", url: config.site + "/a.mp4" }, { name: "下", url: config.site + "/b.mkv" }] }] }; },',
  "};",
].join("\n");

/** Both site A and site B have this film under different line names. */
export const BOTH_SITES = {
  ...DOUBAN_NETWORK,
  [`${SITE_A}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路A") },
  [`${SITE_B}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路B") },
};

/** A web resolver plugin resolving *.share.example playback pages, exchanging them for an m3u8 URL and a Referer through its API; a URL containing fail cannot be resolved. */
export const RESOLVER_URL = "https://ext.example/resolver.js";

export const RESOLVER_PLUGIN = [
  "// ==NTVPlugin==",
  "// @id share-resolver",
  "// @name 示例解析",
  "// @version 1",
  "// @api 2",
  "// @provides resolver",
  "// @hosts api.share.example",
  "// @match *.share.example",
  "// ==/NTVPlugin==",
  "export const resolver = {",
  "  async resolve(url) {",
  '    if (url.includes("fail")) return null;',
  '    const r = await http.request({ method: "POST", url: "https://api.share.example/parse", body: JSON.stringify({ url }) });',
  '    return { url: JSON.parse(r.body).m3u8, headers: { Referer: "https://v.share.example/" } };',
  "  },",
  "};",
].join("\n");

/** A resource site whose lines are only playback pages (unplayable without a resolver plugin). */
export function sharedOnly(episodes = "第01集$https://v.share.example/share/1#第02集$https://v.share.example/share/fail") {
  return { body: cmsBody("肖申克的救赎", "1994", "分享", episodes) };
}

/** The stand-in for the native downloads module: an added download starts downloading at 45% and becomes downloaded after `finish()`. */
export function fakeDownloads() {
  type Task = { id: string; media: { url: string; headers: Record<string, string>; key: string; connections: number; renewable: boolean; expiresAt?: number | null }; meta: string };
  const tasks: Task[] = [];
  const renewed: { id: string; url: string; headers: Record<string, string>; expiresAt: number | null }[] = [];
  /** The ids of the downloads marked for renewal. */
  const expired = new Set<string>();
  let done = false;
  return {
    tasks,
    renewed,
    finish: () => (done = true),
    /** Expires this download's link (renew true in list) until it is renewed. */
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
