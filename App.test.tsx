import { expect, open, test } from "nsh/test";

/** A media snapshot (the same as store/snapshot.ts). */
const snap = (id: string, title: string) => ({ ext: "douban", id, title, poster: null, backdrop: null, year: "1994", rating: 9.7 });

/** Presets one playback history entry (matching the key and shape of store/history.ts). */
const HISTORY = {
  "ntv.history.v2": JSON.stringify([
    {
      media: snap("movie/1", "测试影片"),
      api: "https://example.com/api.php/provide/vod/",
      vodId: "1",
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
      "ntv.favorites.v2": JSON.stringify([
        { media: snap("movie/9", "收藏的影片"), addedAt: 1 },
        { media: { ext: 1 }, broken: true },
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
  const app = await open("./App.tsx", { storage: { "ntv.history.v2": "{坏数据" } });
  await app.press("role:tab[我的]");
  await app.press("播放历史");
  await app.waitFor("还没有播放记录");
});

/** A minimal fake of the Douban API: one media per ranking (The Shawshank Redemption for Top250 and the rest named after the ranking id) plus The Shawshank Redemption's detail.
 * The credits, the stills and the image requests are left out (they fail) and the pages should still display. */
const DOUBAN = "https://m.douban.com/rexxar/api/v2";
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
  [`${DOUBAN}/movie/1292052`]: {
    body: {
      id: "1292052",
      title: "肖申克的救赎",
      original_title: "The Shawshank Redemption",
      year: "1994",
      intro: "一场谋杀案使银行家安迪蒙冤入狱。",
      genres: ["剧情", "犯罪"],
      countries: ["美国"],
      durations: ["142分钟"],
      rating: { count: 10, value: 9.7 },
    },
  },
};

test("媒体库：首页按豆瓣榜单分区，点海报进详情，播放进入选择播放源", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.waitFor("豆瓣电影 Top250");
  await app.waitFor("分类");
  await app.press("label:肖申克的救赎");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  await app.waitFor("1994 · 美国 · 142分钟");
  await app.waitFor("剧情 / 犯罪");
  await app.waitFor("豆瓣 9.7");
  await app.waitFor("播放需要先添加苹果 CMS 资源站");
  await app.press("role:button[添加资源站]");
  await app.waitFor("label:接口地址");
});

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

/** Site A only, returning `body`, with the Douban API faked as usual. */
function cmsWith(name: string, year: string, from?: string, url?: string) {
  return {
    storage: { "ntv.sources.v1": JSON.stringify({ sources: [{ id: "a", name: "甲站", api: SITE_A }] }) },
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: { body: cmsBody(name, year, from, url) } },
  };
}

test("播放源：打开详情不查找，点播放才查找；片名与年份一致时自动选中并直接播放，之后记住", async () => {
  let requests = 0;
  const app = await open("./App.tsx", {
    storage: { "ntv.sources.v1": JSON.stringify({ sources: [{ id: "a", name: "甲站", api: SITE_A }] }) },
    network: {
      ...DOUBAN_NETWORK,
      [`${SITE_A}*`]: () => {
        requests += 1;
        return { body: cmsBody("肖申克的救赎", "1994") };
      },
    },
  });
  await app.press("label:肖申克的救赎");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  expect(requests).toBe(0);
  expect(app.count("选集（2）")).toBe(0);
  await app.press("role:button[播放]");
  await app.waitFor("线路A · 第01集");
  expect(requests).toBeGreaterThan(0);
  // Back in the detail the source is remembered and the episodes list at once
  await app.back();
  await app.waitFor("label:更换播放源，当前：甲站 · 线路A");
  await app.waitFor("选集（2）");
});

test("播放源：没有同名影片时手动选择，选中后记住", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克", "1994"));
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("没有找到片名一致的播放源");
  await app.press("role:button[选择播放源]");
  await app.waitFor("无同名（共 1 条）");
  await app.press("全部结果");
  await app.press("label:肖申克");
  await app.waitFor("label:更换播放源，当前：甲站 · 线路A");
  await app.waitFor("role:button[播放]");
});

test("选择播放源：结果按站分组，失败的站单独标出", async () => {
  const app = await open("./App.tsx", {
    storage: {
      "ntv.sources.v1": JSON.stringify({
        sources: [
          { id: "a", name: "甲站", api: SITE_A },
          { id: "b", name: "乙站", api: SITE_B },
        ],
      }),
    },
    network: {
      ...DOUBAN_NETWORK,
      [`${SITE_A}*`]: { body: cmsBody("别的片", "2020") },
      [`${SITE_B}*`]: { status: 500, body: "error" },
    },
  });
  await app.press("label:肖申克的救赎");
  // Picking by hand works without tapping play first
  await app.press("role:button[更换播放源]");
  await app.waitFor("甲站");
  await app.waitFor("无同名（共 1 条）");
  await app.waitFor("乙站");
  await app.waitFor("失败");
  await app.waitFor("搜索了 2 个资源站，1 个有结果");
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
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("线路A · 第01集");
  await app.press("第02集");
  await app.waitFor("线路A · 第02集");
  await app.press("线路B");
  await app.waitFor("线路B · 第01集");
  await app.press("线路A");
  await app.waitFor("线路A · 第01集");
});

test("收藏：详情页点星标收藏，我的页出现", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.press("label:肖申克的救赎");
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
  await app.press("label:搜索到的片");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
});

test("资料来源：填写 TMDB 令牌、测试连接后设为首页来源", async () => {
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
  await app.press("资料来源");
  await app.waitFor("需要配置");
  await app.press("TMDB");
  expect(app.enabled("role:button[设为首页来源]")).toBe(false);
  await app.type("label:API 读访问令牌", "test-token");
  await app.press("role:button[保存并测试连接]");
  await app.waitFor("连接成功");
  await app.press("role:button[设为首页来源]");
  await app.waitFor("首页正在使用这个来源");
  await app.back();
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("今日热门");
  await app.waitFor("TMDB 的片");
});

test("资料来源：存储里损坏的配置项视为没填，首页仍用豆瓣", async () => {
  const app = await open("./App.tsx", {
    storage: {
      "ntv.extension-env.v1": JSON.stringify({ tmdb: { TMDB_TOKEN: 5 }, other: "坏" }),
      "ntv.library.v1": JSON.stringify({ primary: "tmdb" }),
    },
    network: DOUBAN_NETWORK,
  });
  await app.waitFor("豆瓣电影 Top250");
  await app.press("role:tab[我的]");
  await app.press("资料来源");
  await app.waitFor("需要配置");
});

const EXT_URL = "https://ext.example/demo.js";
function demoExtension(version: number, hosts = "api.demo.example", id = "demo") {
  return [
    "// ==NTVExtension==",
    `// @id ${id}`,
    "// @name 示例来源",
    `// @version ${version}`,
    "// @description 测试用扩展",
    `// @hosts ${hosts}`,
    "// ==/NTVExtension==",
    'export function lists() { return [{ id: "hot", title: "示例热门", group: "热门" }]; }',
    'export function list(id, page) { return { items: [{ id: "1", kind: "movie", title: "示例的片" }], hasMore: false }; }',
    "export function detail(id) { return null; }",
    "export function search(keyword, page) { return { items: [], hasMore: false }; }",
  ].join("\n");
}

/** Presets one subscription (matching the key and shape of store/subscriptions.ts). */
const subscribed = (version: number, extra: Record<string, string> = {}) => ({
  "ntv.subscriptions.v1": JSON.stringify([
    { url: EXT_URL, source: demoExtension(version), addedAt: 1, checkedAt: 0, pendingVersion: null },
  ]),
  ...extra,
});

test("扩展订阅：按地址下载，确认版本与域名后添加，设为首页来源", async () => {
  const app = await open("./App.tsx", { network: { ...DOUBAN_NETWORK, [EXT_URL]: { body: demoExtension(1) } } });
  app.onDialog((d) => (d.title === "添加「示例来源」？" ? "添加" : null));
  await app.press("role:tab[我的]");
  await app.press("资料来源");
  await app.press("role:button[添加扩展]");
  await app.type("label:扩展地址", EXT_URL);
  await app.press("role:button[下载并添加]");
  await app.waitFor("版本 1 · 订阅");
  expect(app.dialogs()[0].message).toContain("可访问：api.demo.example");
  await app.waitFor(`text:${EXT_URL}`);
  await app.press("role:button[设为首页来源]");
  await app.waitFor("首页正在使用这个来源");
  await app.back();
  await app.waitFor("已订阅");
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("示例的片");
});

test("扩展订阅：取消确认不添加；重名、不是扩展、下载失败都给出原因", async () => {
  const app = await open("./App.tsx", {
    network: {
      ...DOUBAN_NETWORK,
      [EXT_URL]: { body: demoExtension(1) },
      "https://ext.example/douban.js": { body: demoExtension(1, "x.example", "douban") },
      "https://ext.example/page.html": { body: "<html>不是扩展</html>" },
      "https://ext.example/gone.js": { status: 404, body: "" },
    },
  });
  // No answer is set, so the confirmation box is cancelled
  await app.press("role:tab[我的]");
  await app.press("资料来源");
  await app.press("role:button[添加扩展]");
  const tryAdd = async (url: string) => {
    await app.clear("label:扩展地址");
    await app.type("label:扩展地址", url);
    await app.press("role:button[下载并添加]");
  };
  await tryAdd(EXT_URL);
  await app.waitUntil(() => app.dialogs().length === 1);
  await app.waitFor("label:扩展地址");
  await tryAdd("https://ext.example/douban.js");
  await app.waitFor("扩展 id「douban」与内置扩展重名");
  await tryAdd("https://ext.example/page.html");
  await app.waitFor("不是有效的 NTV 扩展：扩展清单无效：缺少 // ==NTVExtension== 声明块");
  await tryAdd("https://ext.example/gone.js");
  await app.waitFor("下载失败：服务器返回 HTTP 404");
  await app.back();
  expect(app.count("已订阅")).toBe(0);
});

test("扩展订阅：启动时自动更新没有新增域名的新版本", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(1),
    network: { ...DOUBAN_NETWORK, [EXT_URL]: { body: demoExtension(2) } },
  });
  await app.press("role:tab[我的]");
  await app.press("资料来源");
  await app.press("示例来源");
  await app.waitFor("版本 2 · 订阅");
});

test("扩展订阅：新增域名的新版本要确认后才更新", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(1),
    network: { ...DOUBAN_NETWORK, [EXT_URL]: { body: demoExtension(3, "api.demo.example cdn.other.example") } },
  });
  await app.press("role:tab[我的]");
  await app.press("资料来源");
  await app.waitFor("有更新");
  await app.press("示例来源");
  await app.waitFor("版本 1 · 订阅");
  await app.waitFor("有新版本 3：需要访问新的域名，确认后才会更新");
  app.onDialog((d) => (d.title === "更新「示例来源」到版本 3？" ? "更新" : null));
  await app.press("role:button[更新扩展]");
  await app.waitFor("已更新到版本 3");
  await app.waitFor("版本 3 · 订阅");
  expect(app.dialogs()[0].message).toContain("新版本需要访问新的域名：cdn.other.example");
});

test("扩展订阅：删除正在使用的扩展，首页退回豆瓣", async () => {
  const app = await open("./App.tsx", {
    storage: subscribed(1, { "ntv.library.v1": JSON.stringify({ primary: "demo" }) }),
    network: { ...DOUBAN_NETWORK, [EXT_URL]: { body: demoExtension(1) } },
  });
  await app.waitFor("示例的片");
  app.onDialog((d) => (d.title === "删除「示例来源」？" ? "删除" : null));
  await app.press("role:tab[我的]");
  await app.press("资料来源");
  await app.press("示例来源");
  await app.press("role:button[删除扩展]");
  await app.waitFor("内置");
  expect(app.count("已订阅")).toBe(0);
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("豆瓣电影 Top250");
});

test("媒体库：分类方块进入榜单页", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.press("label:国产剧");
  await app.waitFor("片-tv_domestic");
});

test("资源站管理：从我的进入添加，表单未填地址不能提交", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[我的]");
  await app.press("资源站管理");
  await app.waitFor("资源站列表为空");
  await app.press("role:button[添加资源站] >> nth=0");
  await app.waitFor("label:接口地址");
  expect(app.enabled("role:button[测试并保存]")).toBe(false);
  await app.type("label:接口地址", "https://example.com/api.php/provide/vod/");
  // The name is required, since the detail page's source shows it
  expect(app.enabled("role:button[测试并保存]")).toBe(false);
  await app.type("label:名称", "示例站");
  expect(app.enabled("role:button[测试并保存]")).toBe(true);
});

test("资源站管理：点按资源站改名，也可在编辑页删除", async () => {
  const app = await open("./App.tsx", {
    storage: { "ntv.sources.v1": JSON.stringify({ sources: [{ id: "a", name: "a.example", api: SITE_A }] }) },
  });
  await app.press("role:tab[我的]");
  await app.press("资源站管理");
  await app.press("a.example");
  await app.clear("label:名称");
  expect(app.enabled("role:button[保存]")).toBe(false);
  await app.type("label:名称", "甲站");
  await app.press("role:button[保存]");
  await app.waitFor("甲站");
  expect(app.count("a.example")).toBe(0);
  app.onDialog((d) => (d.title === "删除“甲站”？" ? "删除" : null));
  await app.press("甲站");
  await app.press("role:button[删除资源站]");
  await app.waitFor("资源站列表为空");
});

test("导航：手机上是只有图标的底栏，平板上是写名称的侧边栏", async () => {
  const phone = await open("./App.tsx");
  expect(phone.count("role:tab[我的]")).toBe(1);
  expect(phone.count("text:我的")).toBe(0);
  const tablet = await open("./App.tsx", { width: 1280, height: 800, modules: { nsh: { "platform.idiom": "pad" } } });
  await tablet.waitFor("text:我的");
  await tablet.press("role:tab[我的]");
  await tablet.waitFor("资源站管理");
});

test("切到我的 Tab 进入资源站管理并返回", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[我的]");
  await app.waitFor("资源站管理");
  await app.press("资源站管理");
  await app.waitFor("资源站列表为空");
  await app.back();
  await app.waitFor("资源站列表为空", { state: "gone" });
});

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
