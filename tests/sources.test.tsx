// Flow tests (phone form): matching and picking playback sources by hand, the order of several sites, a multi-season show, and adding and managing playback source plugins and sources.
// The shared fake data and stand-ins are in fixtures.ts.
import { expect, open, test } from "nsh/test";
import {
  APP,
  BOTH_SITES,
  cmsBody,
  cmsInstances,
  cmsWith,
  DOUBAN,
  DOUBAN_NETWORK,
  DRIVE_PLUGIN,
  DRIVE_URL,
  PLUGIN_URL,
  seasonsPlugin,
  shawshank,
  SITE_A,
  SITE_B,
  subscribed,
} from "./fixtures";

test("播放源：打开详情不查找，点播放才查找；片名与年份一致时自动选中并直接播放，之后记住", async () => {
  let requests = 0;
  const app = await open(APP, {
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
  const app = await open(APP, cmsWith("肖申克", "1994"));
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
  const app = await open(APP, {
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
  const app = await open(APP, {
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

test("播放源插件：订阅后先填插件配置，再按插件声明的字段添加播放源，点播放用它匹配", async () => {
  const app = await open(APP, {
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
  const app = await open(APP, {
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

test("播放源：停用的不参与匹配，保留配置，可再启用", async () => {
  const app = await open(APP, { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network: BOTH_SITES });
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
  const app = await open(APP, { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network: BOTH_SITES });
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
  const app = await open(APP, { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network });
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
  const app = await open(APP, { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network });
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
  const app = await open(APP, { storage: cmsInstances(["a", "甲站", SITE_A], ["b", "乙站", SITE_B]), network });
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
  const app = await open(APP, { storage: cmsInstances(["a", "甲站", SITE_A]), network });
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
  const app = await open(APP, {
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
  await app.waitFor("role:button[添加播放源]");
});

test("播放源管理：从我的进入添加苹果 CMS 资源站，表单未填地址与名称不能提交，已添加过的不重复添加", async () => {
  const app = await open(APP, {
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: { [`${SITE_A}*`]: { body: { code: 1, list: [] } } },
  });
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor("甲站");
  await app.press("role:button[添加播放源]");
  await app.press("苹果 CMS");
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
  const app = await open(APP, { storage: cmsInstances(["a", "a.example", SITE_A]) });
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
