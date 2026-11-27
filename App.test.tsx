import { expect, open, test } from "nsh/test";

/** A media snapshot (the same as store/snapshot.ts). */
const snap = (id: string, title: string) => ({ catalog: "douban", id, title, poster: null, backdrop: null, year: "1994", rating: 9.7 });

/** Presets one playback history entry (matching the key and shape of store/history.ts). */
const HISTORY = {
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

test("播放历史：首页继续观看，我的页显示条数，历史页列出进度，编辑后删除，删光为空", async () => {
  const app = await open("./App.tsx", { storage: HISTORY });
  await app.waitFor("继续观看");
  await app.waitFor("第02集 · 剩余 32:26");
  await app.press("role:tab[我的]");
  await app.waitFor("1 部");
  await app.press("播放历史");
  await app.waitFor("测试影片");
  await app.waitFor("第02集");
  // The delete buttons only show while editing and "编辑" disappears once everything is deleted
  expect(app.count("role:button[删除测试影片的记录]")).toBe(0);
  await app.press("role:button[编辑]");
  await app.press("role:button[删除测试影片的记录]");
  await app.waitFor("还没有播放记录");
  expect(app.count("role:button[编辑]")).toBe(0);
});

test("收藏：我的页显示条数，收藏页列出影视，编辑后取消，删光为空", async () => {
  const app = await open("./App.tsx", {
    storage: {
      "ntv.favorites.v3": JSON.stringify([
        { media: snap("movie/9", "收藏的影片"), addedAt: 1 },
        { media: { catalog: 1 }, broken: true },
      ]),
    },
  });
  await app.press("role:tab[我的]");
  await app.press("收藏");
  await app.waitFor("收藏的影片");
  // Only the title sits under the poster, without the year or the rating
  expect(app.count("1994 · 9.7")).toBe(0);
  await app.press("role:button[编辑]");
  await app.press("role:button[取消收藏收藏的影片]");
  await app.waitFor("还没有收藏");
});

test("播放历史：损坏的数据被丢弃", async () => {
  const app = await open("./App.tsx", { storage: { "ntv.history.v3": "{坏数据" } });
  await app.press("role:tab[我的]");
  await app.press("播放历史");
  await app.waitFor("还没有播放记录");
});

/** A minimal fake of the Douban API: one media per ranking (The Shawshank Redemption for Top250 and the rest named after the ranking id) plus The Shawshank Redemption's detail.
 * The credits, the stills and the image requests are left out (they fail) and the pages should still display. */
const DOUBAN = "https://m.douban.com/rexxar/api/v2";
/** The Douban detail of The Shawshank Redemption, with `more` overriding or adding fields. */
const shawshank = (more: Record<string, unknown> = {}) => ({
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
const DOUBAN_NETWORK = {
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

test("媒体库：首页按豆瓣榜单分区，点海报进详情，播放进入选择播放源", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.waitFor("豆瓣电影 Top250");
  await app.waitFor("分类");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  await app.waitFor("1994 · 美国 · 142分钟");
  await app.waitFor("剧情 / 犯罪");
  await app.waitFor("豆瓣 9.7");
  await app.waitFor("播放需要先添加播放源（如苹果 CMS 资源站）");
  await app.press("role:button[添加播放源]");
  await app.waitFor("label:接口地址");
});

/** One film of an Apple CMS resource site (search and detail sharing one response). */
function cmsBody(name: string, year: string, from = "线路A", url = "第01集$https://a.example/1.m3u8#第02集$https://a.example/2.m3u8") {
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

const SITE_A = "https://a.example/api.php/provide/vod/";
const SITE_B = "https://b.example/api.php/provide/vod/";

/** Presets an Apple CMS playback source instance (matching the key and shape of store/instances.ts). */
const cmsInstances = (...sites: [id: string, name: string, api: string][]) => ({
  "ntv.instances.v1": JSON.stringify(sites.map(([id, name, api]) => ({ id, plugin: "maccms", name, config: { api } }))),
});

/** Site A only, returning `body`, with the Douban API faked as usual. */
function cmsWith(name: string, year: string, from?: string, url?: string) {
  return {
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: { body: cmsBody(name, year, from, url) } },
  };
}

test("播放源：打开详情不查找，点播放才查找；片名与年份一致时自动选中并直接播放，之后记住", async () => {
  let requests = 0;
  const app = await open("./App.tsx", {
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: {
      ...DOUBAN_NETWORK,
      [`${SITE_A}*`]: () => {
        requests += 1;
        return { body: cmsBody("肖申克的救赎", "1994") };
      },
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  expect(requests).toBe(0);
  expect(app.count("选集（2）")).toBe(0);
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  expect(requests).toBeGreaterThan(0);
  // Back in the detail the source is remembered and the episodes list at once
  await app.back();
  await app.waitFor("label:更换播放源，当前：甲站 · 线路A");
  await app.waitFor("选集（2）");
});

test("播放源：没有同名影片时手动选择，选中后记住", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克", "1994"));
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("没有找到匹配的播放源");
  await app.press("role:button[选择播放源]");
  await app.waitFor("无匹配（共 1 条）");
  await app.press("全部结果");
  await app.waitFor("label:肖申克");
  await app.press("label:肖申克");
  await app.waitFor("label:更换播放源，当前：甲站 · 线路A");
  await app.waitFor("role:button[播放]");
  // Coming back, the manual pick (a different title) is listed among the "片名一致" ones and marked selected
  await app.press("role:button[更换播放源，当前：甲站 · 线路A]");
  await app.waitFor("label:肖申克，已选中");
  await app.waitFor("无匹配（共 1 条）");
  // "自动匹配" forgets the choice, so back in the detail a tap on play searches by title again
  await app.press("role:button[自动匹配]");
  await app.waitFor("role:button[更换播放源]");
  expect(Object.keys(JSON.parse(app.storage()["ntv.bindings.v2"] ?? "{}"))).toHaveLength(0);
});

test("选择播放源：结果按站分组，失败的站单独标出", async () => {
  const app = await open("./App.tsx", {
    storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]),
    network: {
      ...DOUBAN_NETWORK,
      [`${SITE_A}*`]: { body: cmsBody("别的片", "2020") },
      [`${SITE_B}*`]: { status: 500, body: "error" },
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  // Picking by hand works without tapping play first
  await app.press("role:button[更换播放源]");
  await app.waitFor("甲站");
  await app.waitFor("无匹配（共 1 条）");
  await app.waitFor("乙站");
  await app.waitFor("失败");
  await app.waitFor("搜索了 2 个播放源，1 个有结果");
});

test("播放页：切换线路时尽量停在同一集，集数不够时落到最后一集", async () => {
  const app = await open(
    "./App.tsx",
    cmsWith(
      "肖申克的救赎",
      "1994",
      "线路A$$$线路B",
      "第01集$https://a.example/a1.m3u8#第02集$https://a.example/a2.m3u8$$$第01集$https://a.example/b1.m3u8",
    ),
  );
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 线路A · 第01集");
  await app.press("第02集");
  await app.waitFor("甲站 · 线路A · 第02集");
  await app.press("线路B");
  await app.waitFor("甲站 · 线路B · 第01集");
  await app.press("线路A");
  await app.waitFor("甲站 · 线路A · 第01集");
});

test("收藏：详情页点星标收藏，我的页出现", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  // Favoriting needs the details loaded
  await app.waitUntil(() => app.enabled("role:button[收藏]"));
  await app.press("role:button[收藏]");
  await app.waitFor("role:button[取消收藏]");
  await app.back();
  await app.press("role:tab[我的]");
  await app.waitFor("1 部");
});

test("搜索：在豆瓣中搜索，点结果进详情", async () => {
  const app = await open("./App.tsx", {
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: {
        body: {
          total: 1,
          items: [
            {
              layout: "subject",
              target_type: "movie",
              target: { id: "1292052", title: "搜索到的片", year: "1994", card_subtitle: "1994 / 美国 / 剧情", rating: { value: 9.7 } },
            },
          ],
        },
      },
    },
  });
  await app.press("role:tab[搜索]");
  // The search starts by itself once typing stops, without the search key
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("label:搜索到的片");
  // Clearing goes back to the initial hint
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
  await app.type("label:搜索片名", "肖申克");
  await app.submit("label:搜索片名");
  await app.waitFor("label:搜索到的片");
  await app.press("label:搜索到的片");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
});

test("首页来源：填写 TMDB 令牌、测试连接后选为首页来源", async () => {
  const app = await open("./App.tsx", {
    network: {
      ...DOUBAN_NETWORK,
      // Every TMDB endpoint returns the same page: one film
      "https://api.themoviedb.org/3/*": {
        body: {
          page: 1,
          total_pages: 1,
          results: [{ id: 278, media_type: "movie", title: "TMDB 的片", release_date: "1994-09-23", vote_average: 8.7, vote_count: 100 }],
        },
      },
    },
  });
  await app.press("role:tab[我的]");
  await app.press("首页来源");
  // Without the token it cannot be chosen: it reads "需要配置" and a tap opens its page to fill it in
  await app.waitFor("需要配置");
  await app.press("TMDB");
  await app.type("label:API 读访问令牌", "test-token");
  await app.press("role:button[保存]");
  await app.waitFor("已保存");
  await app.back();
  expect(app.count("需要配置")).toBe(0);
  await app.press("TMDB");
  await app.back();
  await app.waitFor("TMDB");
  await app.press("role:tab[首页]");
  await app.waitFor("今日热门");
  await app.waitFor("TMDB 的片");
});

test("插件：存储里损坏的配置项视为没填，首页仍用豆瓣", async () => {
  const app = await open("./App.tsx", {
    storage: {
      "ntv.plugin-settings.v1": JSON.stringify({ tmdb: { TMDB_TOKEN: 5 }, other: "坏" }),
      "ntv.catalog.v1": JSON.stringify({ primary: "tmdb" }),
    },
    network: DOUBAN_NETWORK,
  });
  await app.waitFor("豆瓣电影 Top250");
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.waitFor("需要配置");
});

/** The URL and source of a subscribed plugin: a hero section on the home page and a category tile (with an unrecognized icon) pointing at another ranking, one film each; `hosts` are the reachable hosts it declares. */
const PLUGIN_URL = "https://ext.example/demo.js";
function demoPlugin(version: number, hosts = "api.demo.example", id = "demo") {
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
const subscribed = (source: string, extra: Record<string, string> = {}, url = PLUGIN_URL) => ({
  "ntv.plugins.v1": JSON.stringify([{ url, source, addedAt: 1, checkedAt: 0, pendingVersion: null }]),
  ...extra,
});

test("插件订阅：按地址下载，确认版本与域名后添加，设为首页来源，首页按插件给的排布", async () => {
  const app = await open("./App.tsx", { network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(1) } } });
  app.onDialog((d) => (d.title === "添加「示例来源」？" ? "添加" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址", PLUGIN_URL);
  await app.press("role:button[下载并添加]");
  await app.waitFor("版本 1 · 订阅");
  expect(app.dialogs()[0].message).toContain("提供：媒体库");
  expect(app.dialogs()[0].message).toContain("可访问：api.demo.example");
  await app.waitFor(`text:${PLUGIN_URL}`);
  // The plugin page's "功能" says it is not in use and a tap opens the home source page
  await app.waitFor("未选用");
  await app.press("媒体库");
  await app.press("示例来源");
  await app.back();
  await app.waitFor("首页来源");
  await app.back();
  await app.waitFor("媒体库 · 订阅 · 版本 1");
  await app.back();
  await app.press("role:tab[首页]");
  // The hero ranking is landscape cards and the tiles ranking category tiles (with the generic icon when the icon is not recognized)
  await app.waitFor("示例的片hot");
  await app.waitFor("label:示例分类");
  await app.press("label:示例分类");
  await app.waitFor("示例的片cat");
});

test("插件订阅：取消确认不添加；重名、不是插件、API 版本太新、下载失败都给出原因", async () => {
  const app = await open("./App.tsx", {
    network: {
      ...DOUBAN_NETWORK,
      [PLUGIN_URL]: { body: demoPlugin(1) },
      "https://ext.example/douban.js": { body: demoPlugin(1, "x.example", "douban") },
      "https://ext.example/page.html": { body: "<html>不是插件</html>" },
      "https://ext.example/future.js": { body: demoPlugin(1).replace("// @api 2", "// @api 9") },
      "https://ext.example/old.js": { body: demoPlugin(1).replace("// @api 2", "// @api 1") },
      "https://ext.example/gone.js": { status: 404, body: "" },
    },
  });
  // No answer is set, so the confirmation box is cancelled
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  const tryAdd = async (url: string) => {
    await app.clear("label:插件地址");
    await app.type("label:插件地址", url);
    await app.press("role:button[下载并添加]");
  };
  await tryAdd(PLUGIN_URL);
  await app.waitUntil(() => app.dialogs().length === 1);
  await app.waitFor("label:插件地址");
  await tryAdd("https://ext.example/douban.js");
  await app.waitFor("插件 id「douban」与内置插件重名");
  await tryAdd("https://ext.example/page.html");
  await app.waitFor("不是有效的 NTV 插件：插件清单无效：缺少 // ==NTVPlugin== 声明块");
  await tryAdd("https://ext.example/future.js");
  await app.waitFor("不是有效的 NTV 插件：插件清单无效：插件需要 API 版本 9，应用只支持到 2，请更新应用");
  await tryAdd("https://ext.example/old.js");
  await app.waitFor("不是有效的 NTV 插件：插件清单无效：插件用的是旧的 API 版本 1，应用需要 2，请更新插件");
  await tryAdd("https://ext.example/gone.js");
  await app.waitFor("下载失败：服务器返回 HTTP 404");
  await app.back();
  expect(app.count("媒体库 · 订阅 · 版本 1")).toBe(0);
});

test("插件订阅：启动时自动更新没有新增域名的新版本", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(demoPlugin(1)),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(2) } },
  });
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("示例来源");
  await app.waitFor("版本 2 · 订阅");
});

test("插件订阅：新增域名的新版本要确认后才更新", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(demoPlugin(1)),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(3, "api.demo.example cdn.other.example") } },
  });
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.waitFor("有更新");
  await app.press("示例来源");
  await app.waitFor("版本 1 · 订阅");
  await app.waitFor("有新版本 3：需要访问新的域名，确认后才会更新");
  app.onDialog((d) => (d.title === "更新「示例来源」到版本 3？" ? "更新" : null));
  await app.press("role:button[更新插件]");
  await app.waitFor("已更新到版本 3");
  await app.waitFor("版本 3 · 订阅");
  expect(app.dialogs()[0].message).toContain("新版本需要访问新的域名：cdn.other.example");
});

/** An example plugin whose detail carries sections: the information, the synopsis (built in), an on-demand same-series section, a failing section and a passage of text. */
function sectionsPlugin() {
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

test("详情页区块：插件给出资料与文字、按需加载的海报行可进榜单页，加载失败的区块不显示", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(sectionsPlugin(), { "ntv.catalog.v1": JSON.stringify({ primary: "demo" }) }),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: sectionsPlugin() } },
  });
  await app.waitFor("label:示例的片hot");
  await app.press("label:示例的片hot");
  await app.waitFor("资料");
  await app.waitFor("1994");
  await app.waitFor("示例简介");
  await app.waitFor("幕后的一段话");
  await app.waitFor("label:示例的片cat");
  // A section that fails to load shows a placeholder first and folds away after the failure
  await app.waitUntil(() => app.count("坏的区块") === 0);
  // The built-in sections not given (credits, stills, related) do not show
  expect(app.count("相关推荐")).toBe(0);
  // Opening the ranking page: the title is the section's name and the detail page's body is gone
  await app.press("查看全部");
  await app.waitUntil(() => app.count("幕后的一段话") === 0);
  await app.waitFor("同系列");
  await app.waitFor("label:示例的片cat");
});

/** An example media library with one show of two seasons (like TMDB: one entry for the show and the detail listing the seasons). */
function seasonsPlugin() {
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

test("多季的剧：打开时选中最后看的季，按这一季匹配（先搜“片名第二季”）；绑定按季分开，收藏按整部剧", async () => {
  const keywords: string[] = [];
  const vod = (id: number, name: string, year: string) => ({
    vod_id: id,
    vod_name: name,
    vod_year: year,
    type_name: "欧美剧",
    vod_play_from: "线路甲",
    vod_play_url: `第01集$https://a.example/${id}-1.m3u8#第02集$https://a.example/${id}-2.m3u8`,
  });
  const all = [vod(21, "示例剧", "2011"), vod(22, "示例剧第二季", "2012")];
  // Season 2's episode 02 was watched (without a remembered source)
  const history = [
    {
      media: { catalog: "demo", id: "show", season: 2, title: "示例剧 第 2 季", poster: null, backdrop: null, year: "2012", rating: null },
      instance: "a",
      itemId: "22",
      lineName: "线路甲",
      episodeIndex: 1,
      episodeName: "第02集",
      position: 754,
      duration: 2700,
      updatedAt: 1,
    },
  ];
  const app = await open("./App.tsx", {
    storage: subscribed(seasonsPlugin(), {
      "ntv.catalog.v1": JSON.stringify({ primary: "demo" }),
      "ntv.history.v3": JSON.stringify(history),
      ...cmsInstances(["a", "甲站", SITE_A]),
    }),
    network: {
      ...DOUBAN_NETWORK,
      [PLUGIN_URL]: { body: seasonsPlugin() },
      [`${SITE_A}*`]: (request: { url: string }) => {
        const wd = decodeURIComponent((/[?&]wd=([^&]*)/.exec(request.url)?.[1] ?? "").replace(/\+/g, " "));
        if (wd) keywords.push(wd);
        const list = all.filter((v) => (wd ? v.vod_name.includes(wd) : request.url.includes(`ids=${v.vod_id}`)));
        return { body: { code: 1, page: 1, pagecount: 1, list } };
      },
    },
  });
  await app.waitFor("label:示例剧");
  await app.press("label:示例剧");
  await app.waitFor("第 1 季");
  await app.waitUntil(() => app.accessibility("role:button[第 2 季]")?.selected === true);
  await app.press("role:button[继续播放 12:34]");
  await app.waitFor("甲站 · 第02集");
  expect(keywords).toEqual(["示例剧第二季"]);
  await app.back();
  await app.waitFor("label:更换播放源，当前：甲站 · 线路甲");
  expect(JSON.parse(app.storage()["ntv.bindings.v2"])["demo|show|s2"].itemId).toBe("22");
  // Switching to season 1, never watched with no remembered source, searches only on a tap on play and matches the one without a season number
  await app.press("第 1 季");
  await app.waitFor("role:button[播放]");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  expect(JSON.parse(app.storage()["ntv.bindings.v2"])["demo|show|s1"].itemId).toBe("21");
  await app.back();
  await app.press("role:button[收藏]");
  const favorites = JSON.parse(app.storage()["ntv.favorites.v3"]);
  expect([favorites[0].media.title, favorites[0].media.season]).toEqual(["示例剧", undefined]);
});

test("插件订阅：删除正在使用的插件，首页退回豆瓣", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(demoPlugin(1), { "ntv.catalog.v1": JSON.stringify({ primary: "demo" }) }),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(1) } },
  });
  await app.waitFor("示例的片hot");
  app.onDialog((d) => (d.title === "删除「示例来源」？" ? "删除" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("示例来源");
  await app.press("role:button[删除插件]");
  await app.waitFor("role:button[添加插件]");
  expect(app.count("媒体库 · 订阅 · 版本 1")).toBe(0);
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("豆瓣电影 Top250");
});

/** A third-party playback source plugin whose instance setting `site` is the site's address (any host) and which returns a film of the same title with one line of two episodes. */
const DRIVE_URL = "https://ext.example/drive.js";
const DRIVE_PLUGIN = [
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

test("播放源插件：订阅后先填插件配置，再按插件声明的字段添加播放源，点播放用它匹配", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(DRIVE_PLUGIN, {}, DRIVE_URL),
    network: DOUBAN_NETWORK,
  });
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.press("role:button[添加播放源] >> nth=0");
  // With two playback source plugins the plugin is picked first
  await app.waitFor("苹果 CMS");
  await app.press("示例网盘");
  await app.waitFor("先配置「示例网盘」");
  await app.press("role:button[去配置]");
  // The plugin level validate only tests the token
  await app.type("label:访问令牌", "x");
  await app.press("role:button[保存]");
  await app.waitFor("连接失败：插件的 validate 出错：令牌不对");
  await app.clear("label:访问令牌");
  await app.type("label:访问令牌", "t");
  await app.press("role:button[保存]");
  await app.waitFor("已保存");
  await app.back();
  await app.type("label:站点地址", "https://pan.example/share/");
  await app.type("label:名称", "我的网盘");
  // Switches and options: switches off by default and options on the first item
  await app.waitFor("label:原画优先");
  await app.press("label:原画优先");
  await app.waitFor("label:地区");
  await app.press("label:地区");
  await app.press("香港");
  await app.press("role:button[测试并保存]");
  // The address tidied by source.validate goes into the instance
  await app.waitFor("示例网盘 · https://pan.example/share");
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("我的网盘 · 上");
  // The line name comes from the instance settings (with one line the playback page writes no line name, the detail's source button showing it instead)
  await app.back();
  await app.waitFor("label:更换播放源，当前：我的网盘 · 原画-hk");
});

test("播放源插件：删除插件时一并删除用它添加的播放源", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(DRIVE_PLUGIN, {
      "ntv.plugin-settings.v1": JSON.stringify({ drive: { TOKEN: "t" } }),
      "ntv.instances.v1": JSON.stringify([{ id: "d", plugin: "drive", name: "我的网盘", config: { site: "https://pan.example" } }]),
    }, DRIVE_URL),
    network: DOUBAN_NETWORK,
  });
  await app.press("role:tab[我的]");
  await app.waitFor("1 个");
  await app.press("插件");
  await app.press("示例网盘");
  await app.waitFor("1 / 1 个播放源启用");
  app.onDialog((d) => (d.title === "删除「示例网盘」？" ? "删除" : null));
  await app.press("role:button[删除插件]");
  await app.back();
  await app.waitFor("暂无");
});

/** Both site A and site B have this film under different line names. */
const BOTH_SITES = {
  ...DOUBAN_NETWORK,
  [`${SITE_A}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路A") },
  [`${SITE_B}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路B") },
};

test("播放源：停用的不参与匹配，保留配置，可再启用", async () => {
  const app = await open("./App.tsx", { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network: BOTH_SITES });
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor("label:启用甲站");
  await app.press("label:启用甲站");
  await app.back();
  await app.waitFor("已启用 1 个 · 共 2 个");
  await app.press("role:tab[首页]");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("乙站 · 第01集");
  const stored = JSON.parse(app.storage()["ntv.instances.v1"]);
  expect(stored.map((i: { name: string; enabled: boolean }) => [i.name, i.enabled])).toEqual([["甲站", false], ["乙站", true]]);
});

test("播放源：长按调整顺序，排在前面的先用", async () => {
  const app = await open("./App.tsx", { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network: BOTH_SITES });
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.longPress("乙站");
  await app.press("移到最前");
  const stored = JSON.parse(app.storage()["ntv.instances.v1"]);
  expect(stored.map((i: { name: string }) => i.name)).toEqual(["乙站", "甲站"]);
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("乙站 · 第01集");
});

test("播放源：排在前面的找到了就直接用，不等后面的慢站", async () => {
  const network = { ...BOTH_SITES, [`${SITE_B}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路B"), delay: 60_000 } };
  const app = await open("./App.tsx", { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
});

test("播放源：前面的站只有年份差一年的弱匹配时，用后面站上片名与年份都一致的", async () => {
  const network = {
    ...DOUBAN_NETWORK,
    [`${SITE_A}*`]: { body: cmsBody("肖申克的救赎", "1995", "线路甲") },
    [`${SITE_B}*`]: { body: cmsBody("肖申克的救赎", "1994", "线路乙") },
  };
  const app = await open("./App.tsx", { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("乙站 · 第01集");
});

test("播放源：各站都只有弱匹配时，用排在前面的", async () => {
  const network = {
    ...DOUBAN_NETWORK,
    [`${SITE_A}*`]: { body: cmsBody("肖申克的救赎", "1995", "线路甲") },
    [`${SITE_B}*`]: { body: cmsBody("肖申克的救赎(国语)", "1994", "线路乙") },
  };
  const app = await open("./App.tsx", { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
});

test("播放源：片名搜不到时换豆瓣的又名再搜；豆瓣 id 一致就选中，选择页也列出它", async () => {
  const keywords: string[] = [];
  const film = (vod: Record<string, unknown>) => ({
    body: {
      code: 1,
      page: 1,
      pagecount: 1,
      list: [{ vod_id: 9, vod_year: "1994", vod_play_from: "线路甲", vod_play_url: "第01集$https://a.example/1.m3u8", ...vod }],
    },
  });
  const network = {
    ...DOUBAN_NETWORK,
    // Douban's alternative titles carry region tags (which the plugin strips)
    [`${DOUBAN}/movie/1292052`]: { body: shawshank({ aka: ["刺激1995(台)"] }) },
    [`${SITE_A}*`]: (request: { url: string }) => {
      const wd = decodeURIComponent((/[?&]wd=([^&]*)/.exec(request.url)?.[1] ?? "").replace(/\+/g, " "));
      keywords.push(wd);
      // The site only has the Taiwanese title, which the title cannot be compared by, so the Douban id decides
      return wd === "刺激1995" || /[?&]ids=9\b/.test(request.url) ? film({ vod_name: "刺激1995", vod_douban_id: 1292052, type_name: "剧情片" }) : { body: { code: 1, page: 1, pagecount: 1, list: [] } };
    },
  };
  const app = await open("./App.tsx", { storage: cmsInstances(["a", "甲站", SITE_A]), network });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  expect(keywords).toEqual(["肖申克的救赎", "刺激1995"]);
  // The picker page searches the same keywords and lists it under the matches
  await app.back();
  await app.press("role:button[更换播放源，当前：甲站 · 线路甲]");
  await app.waitFor("label:刺激1995，已选中");
  await app.waitFor("1 条");
});

test("播放源：插件配置项没填全的播放源不可用，查找时跳过", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(DRIVE_PLUGIN, {
      "ntv.instances.v1": JSON.stringify([{ id: "d", plugin: "drive", name: "我的网盘", config: { site: "https://pan.example" } }]),
    }, DRIVE_URL),
    network: DOUBAN_NETWORK,
  });
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor("不可用");
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("播放需要先添加播放源（如苹果 CMS 资源站）");
});

test("媒体库：分类方块进入榜单页", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.waitFor("label:国产剧");
  await app.press("label:国产剧");
  await app.waitFor("片-tv_domestic");
});

test("播放源管理：从我的进入添加苹果 CMS 资源站，表单未填地址与名称不能提交，已添加过的不重复添加", async () => {
  const app = await open("./App.tsx", {
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: { [`${SITE_A}*`]: { body: { code: 1, list: [] } } },
  });
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor("甲站");
  await app.press("role:button[添加播放源]");
  await app.waitFor("label:接口地址");
  expect(app.enabled("role:button[测试并保存]")).toBe(false);
  // Written differently, the same address once normalized
  await app.type("label:接口地址", "https://a.example/api.php/provide/vod/at/xml?ac=list");
  // The name is required, since the detail page's source shows it
  expect(app.enabled("role:button[测试并保存]")).toBe(false);
  await app.type("label:名称", "示例站");
  expect(app.enabled("role:button[测试并保存]")).toBe(true);
  await app.press("role:button[测试并保存]");
  await app.waitFor("这个播放源已经添加过了");
});

test("播放源管理：点按播放源改名，也可在编辑页删除", async () => {
  const app = await open("./App.tsx", { storage: cmsInstances(["a", "a.example", SITE_A]) });
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor(`苹果 CMS · ${SITE_A}`);
  await app.press("a.example");
  await app.waitFor("label:接口地址");
  await app.clear("label:名称");
  expect(app.enabled("role:button[保存]")).toBe(false);
  await app.type("label:名称", "甲站");
  await app.press("role:button[保存]");
  await app.waitFor("甲站");
  expect(app.count("a.example")).toBe(0);
  app.onDialog((d) => (d.title === "删除“甲站”？" ? "删除" : null));
  await app.press("甲站");
  await app.press("role:button[删除播放源]");
  await app.waitFor("还没有播放源");
});

test("导航：手机上是只有图标的底栏，平板上是写名称的侧边栏", async () => {
  const phone = await open("./App.tsx");
  expect(phone.count("role:tab[我的]")).toBe(1);
  expect(phone.count("text:我的")).toBe(0);
  const tablet = await open("./App.tsx", { width: 1280, height: 800, modules: { nsh: { "platform.idiom": "pad" } } });
  await tablet.waitFor("text:我的");
  await tablet.press("role:tab[我的]");
  await tablet.waitFor("首页来源");
  await tablet.waitFor("豆瓣");
});

test("切到我的 Tab 进入播放源并返回", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor("还没有播放源");
  await app.back();
  await app.waitFor("还没有播放源", { state: "gone" });
});

test("关于页可从我的 Tab 打开，显示版本", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[我的]");
  await app.press("关于");
  await app.waitFor("版本 1.0.0");
});

// The tests are a development build with the component gallery entry, which a release does not have
test("组件展示页可从我的 Tab 打开", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[我的]");
  await app.press("组件展示");
  await app.waitFor("芯片");
  await app.type("label:搜索片名", "流浪地球");
  expect(app.value("label:搜索片名")).toBe("流浪地球");
  await app.press("role:button[清除]");
  expect(app.value("label:搜索片名")).toBe("");
});

const RESOLVER_URL = "https://ext.example/resolver.js";
const RESOLVER_PLUGIN = [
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
function sharedOnly(episodes = "第01集$https://v.share.example/share/1#第02集$https://v.share.example/share/fail") {
  return { body: cmsBody("肖申克的救赎", "1994", "分享", episodes) };
}

test("地址解析：没有解析插件时网页播放页线路不能播，订阅解析插件后能匹配并播放", async () => {
  const withoutResolver = await open("./App.tsx", {
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: sharedOnly() },
  });
  await withoutResolver.waitFor("label:肖申克的救赎");
  await withoutResolver.press("label:肖申克的救赎");
  await withoutResolver.press("role:button[播放]");
  await withoutResolver.waitFor("没有找到匹配的播放源");

  let parsed = 0;
  const app = await open("./App.tsx", {
    storage: subscribed(RESOLVER_PLUGIN, cmsInstances(["a", "甲站", SITE_A]), RESOLVER_URL),
    network: {
      ...DOUBAN_NETWORK,
      [`${SITE_A}*`]: sharedOnly(),
      "POST https://api.share.example/parse": () => {
        parsed += 1;
        return { body: { m3u8: "https://cdn.share.example/1/index.m3u8" } };
      },
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.waitUntil(() => parsed === 1);
  expect(app.count("重试")).toBe(0);
  // An unresolvable episode: the error layer states the reason
  await app.press("第02集");
  await app.waitFor("播放失败：无法解析播放地址：「示例解析」没能解析这个地址");
});

test("地址解析：在我的 → 地址解析停用后，网页播放页线路又不能播", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(RESOLVER_PLUGIN, cmsInstances(["a", "甲站", SITE_A]), RESOLVER_URL),
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: sharedOnly() },
  });
  await app.press("role:tab[我的]");
  await app.press("地址解析");
  await app.waitFor("*.share.example");
  await app.waitFor("label:启用示例解析");
  await app.press("label:启用示例解析");
  await app.back();
  await app.waitFor("已启用 0 个 · 共 1 个");
  await app.press("role:tab[首页]");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("没有找到匹配的播放源");
});

test("主题：在我的 → 主题选用内置的液态玻璃，插件列表标为使用中，可恢复默认", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.press("role:tab[我的]");
  await app.waitFor("默认");
  await app.press("主题");
  await app.press("液态玻璃");
  await app.back();
  await app.waitFor("液态玻璃");
  await app.press("插件");
  await app.waitFor("使用中");
  await app.back();
  await app.press("主题");
  await app.press("默认");
  await app.back();
  await app.waitFor("默认");
});

test("主题：浅色主题（浅色色板、圆角、按选项换强调色）能套用", async () => {
  const light = [
    "// ==NTVPlugin==",
    "// @id light",
    "// @name 浅色",
    "// @version 1",
    "// @api 2",
    "// @provides theme",
    "// @setting ACCENT select 强调色",
    "// @option ACCENT blue 蓝",
    "// @option ACCENT orange 橙",
    "// ==/NTVPlugin==",
    'export const theme = { get() { return { appearance: "light", colors: { highlight: config.ACCENT === "orange" ? "#ff9500" : "#007aff" }, shape: { radius: 18, artworkRadius: 14 } }; } };',
  ].join("\n");
  const app = await open("./App.tsx", { storage: subscribed(light, {}, "https://ext.example/light.js"), network: DOUBAN_NETWORK });
  await app.press("role:tab[我的]");
  await app.press("主题");
  await app.press("浅色");
  await app.back();
  // It is recorded only after applying successfully: nsh can read the whole light palette
  await app.waitFor("浅色");
  // The options are changed on the plugin page and reapplied once saved
  await app.press("插件");
  await app.press("浅色");
  await app.waitFor("label:强调色");
  await app.press("label:强调色");
  await app.press("橙");
  await app.press("role:button[保存]");
  await app.waitFor("已保存");
});

test("主题：插件给出的主题出错时不选用，并说明原因", async () => {
  const broken = [
    "// ==NTVPlugin==",
    "// @id broken-theme",
    "// @name 坏主题",
    "// @version 1",
    "// @api 2",
    "// @provides theme",
    "// ==/NTVPlugin==",
    'export const theme = { get() { throw new Error("颜色表丢了"); } };',
  ].join("\n");
  const app = await open("./App.tsx", { storage: subscribed(broken, {}, "https://ext.example/theme.js"), network: DOUBAN_NETWORK });
  await app.press("role:tab[我的]");
  await app.press("主题");
  await app.press("坏主题");
  await app.waitFor("主题套用失败：插件的 theme.get 出错：颜色表丢了");
  await app.back();
  await app.waitFor("默认");
});

test("插件仓库：添加仓库地址后列出其中的插件，逐个添加，已装的标出；仓库出现在插件页", async () => {
  const INDEX_URL = "https://ext.example/index.json";
  const app = await open("./App.tsx", {
    network: {
      ...DOUBAN_NETWORK,
      [INDEX_URL]: {
        body: {
          ntvPluginIndex: 2,
          name: "示例仓库",
          description: "测试用的插件仓库",
          plugins: [
            { url: "demo.js", name: "示例来源", provides: ["catalog"], description: "一个媒体库插件" },
            { url: "drive.js", name: "示例网盘", provides: ["source"] },
          ],
        },
      },
      [PLUGIN_URL]: { body: demoPlugin(1) },
      [DRIVE_URL]: { body: DRIVE_PLUGIN },
    },
  });
  app.onDialog((d) => (d.title === "添加「示例来源」？" ? "添加" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址", INDEX_URL);
  await app.press("role:button[下载并添加]");
  await app.waitFor("测试用的插件仓库");
  await app.waitFor("2 个");
  await app.waitFor("媒体库 · 一个媒体库插件");
  // Filtering by capability
  await app.press("role:button[播放源]");
  await app.waitFor("1 个");
  expect(app.count("示例来源")).toBe(0);
  await app.press("role:button[全部]");
  await app.press("role:button[添加示例来源]");
  await app.waitFor("已安装");
  expect(app.dialogs()[0].message).toContain("提供：媒体库");
  // The other one is not installed yet
  expect(app.count("role:button[添加示例网盘]")).toBe(1);
  await app.back();
  await app.waitFor("插件仓库");
  await app.waitFor("示例仓库");
  await app.waitFor("媒体库 · 订阅 · 版本 1");
});

test("插件仓库：删除仓库不影响已装的插件", async () => {
  const INDEX_URL = "https://ext.example/index.json";
  const app = await open("./App.tsx", {
    storage: subscribed(demoPlugin(1), {
      "ntv.plugin-indexes.v1": JSON.stringify([{ url: INDEX_URL, name: "示例仓库", addedAt: 1 }]),
    }),
    network: {
      ...DOUBAN_NETWORK,
      [INDEX_URL]: { body: { ntvPluginIndex: 2, name: "示例仓库", plugins: [{ url: "demo.js", name: "示例来源", provides: ["catalog"] }] } },
      [PLUGIN_URL]: { body: demoPlugin(1) },
    },
  });
  app.onDialog((d) => (d.title === "删除仓库「示例仓库」？" ? "删除" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("示例仓库");
  await app.waitFor("已安装");
  await app.press("role:button[删除仓库]");
  await app.waitFor("媒体库 · 订阅 · 版本 1");
  expect(app.count("插件仓库")).toBe(0);
});

test("插件页按功能筛选：一个插件一行，副标题写提供的功能、来源与播放源数量；一体插件在每个对应的筛选里都出现", async () => {
  const allInOne = demoPlugin(1)
    .replace("// @provides catalog", "// @provides catalog theme")
    .replace('  detail(id) { return null; },', '  detail(id) { return null; },\n};\nexport const theme = {\n  get() { return {}; },');
  const app = await open("./App.tsx", {
    storage: { ...cmsInstances(["a", "甲站", SITE_A]), ...subscribed(allInOne) },
    network: DOUBAN_NETWORK,
  });
  await app.press("role:tab[我的]");
  await app.press("插件");
  for (const chip of ["全部", "媒体库", "播放源", "主题"]) await app.waitFor(`role:button[${chip}]`);
  expect(app.count("role:button[地址解析]")).toBe(0);
  await app.waitFor("播放源 · 内置 · 1 个播放源");
  await app.waitFor("媒体库、主题 · 订阅 · 版本 1");
  await app.press("role:button[主题]");
  await app.waitFor("示例来源");
  await app.waitFor("液态玻璃");
  expect(app.count("豆瓣")).toBe(0);
  await app.press("role:button[媒体库]");
  await app.waitFor("示例来源");
  await app.waitFor("豆瓣");
  expect(app.count("液态玻璃")).toBe(0);
});

test("相关推荐：详情页列出插件给的推荐，去掉自己；点开进那部的详情", async () => {
  const truman = { body: { id: "1292064", title: "楚门的世界", year: "1998", intro: "楚门的一生都在镜头前。" } };
  const app = await open("./App.tsx", { network: { ...DOUBAN_NETWORK, [`${DOUBAN}/movie/1292064`]: truman } });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("相关推荐");
  await app.waitFor("label:楚门的世界");
  await app.press("label:楚门的世界");
  await app.waitFor("楚门的一生都在镜头前。");
});

test("猜你喜欢：按看过的影视的相关推荐合成一排，不列看过的", async () => {
  const seen = {
    "ntv.history.v3": JSON.stringify([
      {
        media: snap("movie/1292052", "肖申克的救赎"),
        instance: "a",
        itemId: "1",
        lineName: "m3u8",
        episodeIndex: 0,
        episodeName: "正片",
        position: 60,
        duration: 8000,
        updatedAt: 1,
      },
    ]),
  };
  const app = await open("./App.tsx", { storage: seen, network: DOUBAN_NETWORK });
  await app.waitFor("猜你喜欢");
  await app.waitFor("label:楚门的世界");
});

test("猜你喜欢：没有看过也没有收藏时不显示", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.waitFor("豆瓣电影 Top250");
  expect(app.count("猜你喜欢")).toBe(0);
});

test("播放设置：倍速与画面比例全局记住；没有时长时不能设片头片尾", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克的救赎", "1994"));
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[播放设置]");
  await app.waitFor("倍速");
  await app.waitFor("跳过片头");
  // The player does not load headless, so with no duration "设为当前" is unavailable
  expect(app.accessibility("role:button[跳过片头设为当前位置]")?.disabled).toBe(true);
  expect(app.accessibility("role:button[跳过片尾设为当前位置]")?.disabled).toBe(true);
  await app.press("1.5×");
  await app.press("填充");
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").rate === 1.5);
  expect(JSON.parse(app.storage()["ntv.player.v1"]).resizeMode).toBe("fill");
});

test("播放页：全屏时锁屏，控制层只剩解锁钮，解锁后恢复", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克的救赎", "1994"));
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  // The lock button only exists in full screen
  expect(app.count("role:button[锁屏]")).toBe(0);
  await app.press("role:button[全屏]");
  await app.press("role:button[锁屏]");
  await app.waitFor("role:button[解锁]");
  expect(app.count("role:button[播放设置]")).toBe(0);
  expect(app.count("role:button[返回]")).toBe(0);
  await app.press("role:button[解锁]");
  await app.waitFor("role:button[播放设置]");
});

test("播放页：实体键盘 F 切换全屏；面板开着时不响应", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克的救赎", "1994"));
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.keyboard.press("f");
  await app.waitFor("role:button[退出全屏]");
  await app.keyboard.press("f");
  await app.waitFor("role:button[全屏]");
  // With the playback settings panel open F stays with the panel and does not toggle full screen
  await app.press("role:button[播放设置]");
  await app.waitFor("倍速");
  await app.keyboard.press("f");
  expect(app.count("role:button[退出全屏]")).toBe(0);
  await app.back();
  await app.waitUntil(() => app.count("倍速") === 0);
  await app.keyboard.press("f");
  await app.waitFor("role:button[退出全屏]");
});

test("播放设置：片头片尾按影视记住，损坏的数据被丢弃", async () => {
  const prefs = {
    "ntv.player.v1": JSON.stringify({
      rate: 9,
      resizeMode: "奇怪",
      skips: { "douban|movie/1292052": { intro: 90, outro: 0 }, "douban|movie/2": { intro: -1, outro: "x" } },
    }),
  };
  const app = await open("./App.tsx", {
    ...cmsWith("肖申克的救赎", "1994"),
    storage: { ...cmsWith("肖申克的救赎", "1994").storage, ...prefs },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[播放设置]");
  await app.waitFor("01:30");
  // A speed outside the selectable range falls back to 1x
  expect(app.accessibility("role:button[1×]")?.selected).toBe(true);
  await app.press("role:button[清除跳过片头]");
  await app.waitUntil(() => !(JSON.parse(app.storage()["ntv.player.v1"] ?? "{}").skips ?? {})["douban|movie/1292052"]);
});

test("播放页：右半屏上滑调音量，滑动中显示音量提示", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克的救赎", "1994"));
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  // The gesture layer's midpoint is outside the right half: it is moved right before going up
  await app.dragAndHold("label:播放画面", { x: 0, y: -80 });
  const labels = (n: { label?: string | null; children?: unknown[] } | null): string[] =>
    n ? [n.label ?? "", ...((n.children ?? []) as never[]).flatMap(labels)] : [];
  await app.waitUntil(() => labels(app.accessibility()).some((l) => l.startsWith("音量 ")));
  await app.drop();
});

/** The stand-in for the native downloads module: an added download starts downloading at 45% and becomes downloaded after `finish()`. */
function fakeDownloads() {
  const tasks: { id: string; url: string; headers: Record<string, string>; meta: string }[] = [];
  let done = false;
  return {
    tasks,
    finish: () => (done = true),
    module: {
      "Downloads.add": (task: { id: string; url: string; headers: Record<string, string>; meta: string }) => {
        tasks.push(task);
      },
      "Downloads.list": () =>
        tasks.map((t, i) => ({ ...t, state: done ? "done" : "downloading", percent: done ? 100 : 45, bytes: 300 * 1024 * 1024, addedAt: i })),
      "Downloads.pause": () => {},
      "Downloads.resume": () => {},
      "Downloads.remove": (id: string) => {
        tasks.splice(tasks.findIndex((t) => t.id === id), 1);
      },
    },
  };
}

test("下载：播放页加入下载，下载页按影视分组，下载完离线播放", async () => {
  const fake = fakeDownloads();
  const app = await open("./App.tsx", { ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": fake.module } });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[下载]");
  await app.waitFor("label:下载第02集");
  await app.press("label:下载第02集");
  await app.waitFor("label:第02集，45%");
  expect(fake.tasks[0].url).toBe("https://a.example/2.m3u8");
  expect(JSON.parse(fake.tasks[0].meta)).toMatchObject({ lineName: "线路A", episodeIndex: 1, episodeName: "第02集", instance: "a" });
  // Back to "我的" → downloads
  await app.back();
  await app.back();
  await app.back();
  await app.press("role:tab[我的]");
  await app.waitFor("0 集 · 下载中 1");
  await app.press("下载");
  await app.waitFor("下载中 1");
  fake.finish();
  await app.waitFor("已下载 1 集", { timeout: 8000 });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("300 MB");
  await app.press("第02集");
  // Offline playback: the line holds only the downloaded episode
  await app.waitFor("甲站 · 第02集");
  expect(app.count("第01集")).toBe(0);
});

test("下载：详情页点下载先查找播放源，找到后弹出下载面板", async () => {
  const fake = fakeDownloads();
  const app = await open("./App.tsx", { ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": fake.module } });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  await app.press("role:button[下载]");
  await app.waitFor("label:下载第01集");
  await app.press("role:button[全部下载]");
  await app.waitUntil(() => fake.tasks.length === 2);
  expect(fake.tasks.map((t) => t.url)).toEqual(["https://a.example/1.m3u8", "https://a.example/2.m3u8"]);
  // The source found is remembered
  await app.back();
  await app.waitFor("label:更换播放源，当前：甲站 · 线路A");
});

test("投屏：搜到电视后投放当前这一集，电视的进度记进历史，结束后回到手机", async () => {
  const started: { device: string; url: string; start: number; local: boolean }[] = [];
  let stopped = 0;
  const cast = {
    "Cast.discover": () => {},
    "Cast.devices": () => ({ searching: false, devices: [{ id: "uuid:tv", name: "客厅的电视" }], error: null }),
    "Cast.start": (r: { device: string; url: string; start: number; local: boolean }) => {
      started.push(r);
    },
    "Cast.status": () =>
      started.length > stopped
        ? { state: "playing", device: "uuid:tv", deviceName: "客厅的电视", position: 600, duration: 2700, volume: 30, error: null }
        : { state: "idle", device: "", deviceName: "", position: 0, duration: 0, volume: -1, error: null },
    "Cast.stop": () => {
      stopped += 1;
    },
    "Cast.play": () => {},
    "Cast.pause": () => {},
    "Cast.seek": () => {},
    "Cast.volume": () => {},
  };
  const app = await open("./App.tsx", { ...cmsWith("肖申克的救赎", "1994"), modules: { "ntv-player": cast } });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[投屏]");
  await app.press("客厅的电视");
  await app.waitFor("客厅的电视 · 播放中");
  expect(started[0]).toMatchObject({ device: "uuid:tv", url: "https://a.example/1.m3u8", local: false });
  // The TV's progress goes into the history
  await app.waitUntil(() => JSON.parse(app.storage()["ntv.history.v3"] ?? "[]")[0]?.position === 600);
  // A new episode is cast when the episode changes
  await app.press("第02集");
  await app.waitUntil(() => started.length === 2);
  expect(started[1]).toMatchObject({ url: "https://a.example/2.m3u8", start: 0 });
  await app.press("role:button[结束投屏]");
  await app.waitUntil(() => app.count("role:button[结束投屏]") === 0);
  expect(stopped).toBe(1);
});

