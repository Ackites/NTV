import { expect, open, test } from "nsh/test";

/** Presets one playback history entry (matching the key and shape of store/history.ts). */
const HISTORY = {
  "ntv.history.v1": JSON.stringify([
    {
      api: "https://example.com/api.php/provide/vod/",
      vodId: "1",
      name: "测试影片",
      pic: null,
      lineName: "m3u8",
      episodeIndex: 1,
      episodeName: "第02集",
      position: 754,
      duration: 2700,
      updatedAt: 1,
    },
  ]),
};

test("播放历史：我的页显示条数，历史页列出进度，删除后为空", async () => {
  const app = await open("./App.tsx", { storage: HISTORY });
  await app.press("role:tab[我的]");
  await app.waitFor("1 部");
  await app.press("播放历史");
  await app.waitFor("测试影片");
  await app.waitFor("第02集 · 看到 12:34");
  await app.press("role:button[删除测试影片的记录]");
  await app.waitFor("还没有播放记录");
});

test("收藏：我的页显示条数，收藏页列出影片，取消后为空", async () => {
  const app = await open("./App.tsx", {
    storage: {
      "ntv.favorites.v1": JSON.stringify([
        { api: "https://example.com/api.php/provide/vod/", vodId: "9", name: "收藏的影片", pic: null, remarks: "HD", addedAt: 1 },
        { api: 1, broken: true },
      ]),
    },
  });
  await app.press("role:tab[我的]");
  await app.press("收藏");
  await app.waitFor("收藏的影片");
  await app.press("role:button[取消收藏收藏的影片]");
  await app.waitFor("还没有收藏");
});

test("聚合搜索：结果按站分组，失败的站单独标出", async () => {
  const a = "https://a.example/api.php/provide/vod/";
  const b = "https://b.example/api.php/provide/vod/";
  const app = await open("./App.tsx", {
    storage: {
      "ntv.sources.v1": JSON.stringify({
        sources: [
          { id: "a", name: "甲站", api: a },
          { id: "b", name: "乙站", api: b },
        ],
        currentId: "a",
      }),
    },
    network: {
      [`${a}*`]: {
        body: {
          code: 1,
          msg: "数据列表",
          page: 1,
          pagecount: 1,
          limit: 20,
          total: 1,
          list: [{ vod_id: 1, vod_name: "流浪地球", vod_pic: "", vod_remarks: "HD", type_id: 6 }],
        },
      },
      [`${b}*`]: { status: 500, body: "error" },
    },
  });
  await app.press("role:tab[搜索]");
  await app.waitFor("同时搜索所有已添加的资源站");
  await app.type("label:搜索片名", "流浪");
  await app.press("role:button[搜索]");
  await app.waitFor("甲站");
  await app.waitFor("流浪地球");
  await app.waitFor("乙站");
  await app.waitFor("失败");
  await app.waitFor("搜索了 2 个资源站，1 个有结果");
});

test("播放页：切换线路时尽量停在同一集，集数不够时落到最后一集", async () => {
  const api = "https://a.example/api.php/provide/vod/";
  const body = {
    code: 1,
    msg: "数据列表",
    page: 1,
    pagecount: 1,
    limit: 20,
    total: 1,
    class: [{ type_id: 6, type_pid: 0, type_name: "电影" }],
    list: [
      {
        vod_id: 1,
        vod_name: "双线影片",
        vod_pic: "",
        vod_remarks: "HD",
        type_id: 6,
        vod_play_from: "线路A$$$线路B",
        vod_play_url:
          "第01集$https://a.example/a1.m3u8#第02集$https://a.example/a2.m3u8$$$第01集$https://a.example/b1.m3u8",
      },
    ],
  };
  const app = await open("./App.tsx", {
    storage: {
      "ntv.sources.v1": JSON.stringify({ sources: [{ id: "a", name: "甲站", api }], currentId: "a" }),
    },
    network: { [`${api}*`]: { body } },
  });
  await app.press("role:tab[搜索]");
  await app.type("label:搜索片名", "双线");
  await app.press("role:button[搜索]");
  await app.press("label:双线影片");
  await app.press("role:button[立即播放]");
  await app.waitFor("线路A · 第01集");
  await app.press("第02集");
  await app.waitFor("线路A · 第02集");
  await app.press("线路B");
  await app.waitFor("线路B · 第01集");
  await app.press("线路A");
  await app.waitFor("线路A · 第01集");
});

test("播放历史：损坏的数据被丢弃", async () => {
  const app = await open("./App.tsx", { storage: { "ntv.history.v1": "{坏数据" } });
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
  await app.waitFor("1994 · 美国 · 剧情 犯罪 · 142分钟");
  await app.waitFor("播放需要先添加苹果 CMS 资源站");
  await app.press("role:button[添加资源站]");
  await app.waitFor("label:接口地址");
});

function cmsWith(name: string, year: string) {
  const api = "https://a.example/api.php/provide/vod/";
  const body = {
    code: 1,
    msg: "数据列表",
    page: 1,
    pagecount: 1,
    limit: 20,
    total: 1,
    list: [
      {
        vod_id: 7,
        vod_name: name,
        vod_year: year,
        vod_pic: "",
        vod_remarks: "HD",
        type_id: 6,
        vod_play_from: "线路A",
        vod_play_url: "第01集$https://a.example/1.m3u8#第02集$https://a.example/2.m3u8",
      },
    ],
  };
  return {
    storage: { "ntv.sources.v1": JSON.stringify({ sources: [{ id: "a", name: "甲站", api }], currentId: "a" }) },
    network: { ...DOUBAN_NETWORK, [`${api}*`]: { body } },
  };
}

test("播放源：片名与年份一致时自动选中，直接播放", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克的救赎", "1994"));
  await app.press("label:肖申克的救赎");
  await app.waitFor("播放源：甲站 · 线路A");
  await app.waitFor("选集（2）");
  await app.press("role:button[播放]");
  await app.waitFor("线路A · 第01集");
});

test("播放源：没有同名影片时手动选择，选中后记住", async () => {
  const app = await open("./App.tsx", cmsWith("肖申克", "1994"));
  await app.press("label:肖申克的救赎");
  await app.waitFor("没有找到片名一致的播放源");
  await app.press("role:button[选择播放源]");
  await app.waitFor("无同名（共 1 条）");
  await app.press("全部结果");
  await app.press("label:肖申克");
  await app.waitFor("播放源：甲站 · 线路A");
  await app.waitFor("role:button[播放]");
});

test("媒体库：分类方块进入榜单页", async () => {
  const app = await open("./App.tsx", { network: DOUBAN_NETWORK });
  await app.press("label:国产剧");
  await app.waitFor("片-tv_domestic");
});

test("没有资源站时搜索页引导添加，表单未填地址不能提交", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[搜索]");
  await app.waitFor("还没有添加资源站");
  await app.press("role:button[添加资源站]");
  await app.waitFor("label:接口地址");
  expect(app.enabled("role:button[测试并保存]")).toBe(false);
  await app.type("label:接口地址", "https://example.com/api.php/provide/vod/");
  expect(app.enabled("role:button[测试并保存]")).toBe(true);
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
