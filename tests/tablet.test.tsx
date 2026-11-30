// Flow tests in the tablet form: no tabs, the home page carrying the search box, the downloads and "我的" at the top; the search box expanding in place and collapsing on cancel; "我的" as two columns whose right one has its own navigation stack.
// A headless run is always the phone form, so platform.idiom is replaced to imitate a tablet (ui/layout's TABLET reading it at load).
import { expect, open, test } from "nsh/test";
import { APP, DOUBAN } from "./fixtures";

const TABLET = { width: 1280, height: 800, modules: { nsh: { "platform.idiom": "pad" } } };

test("平板首页：没有 Tab，顶上是搜索框、片库、下载与我的", async () => {
  const app = await open(APP, TABLET);
  await app.waitFor("label:搜索片名");
  expect(app.count("role:tab")).toBe(0);
  expect(app.count("role:button[下载]")).toBe(1);
  expect(app.count("role:button[我的]")).toBe(1);
  expect(app.count("role:button[取消]")).toBe(0);
  // The library button opens a page of its own and back returns to the home page
  await app.press("role:button[片库]");
  await app.waitFor("片库是空的");
  await app.back();
  await app.waitFor("片库是空的", { state: "gone" });
});

test("平板搜索：在搜索框输入时原地展开、显示结果，取消收回并清空", async () => {
  const app = await open(APP, {
    ...TABLET,
    network: {
      [`${DOUBAN}/search/*`]: {
        body: {
          total: 1,
          items: [{ layout: "subject", target_type: "movie", target: { id: "1292052", title: "搜索到的片", year: "1994", rating: { value: 9.7 } } }],
        },
      },
    },
  });
  await app.waitFor("label:搜索片名");
  await app.type("label:搜索片名", "肖申克");
  // Once expanded the buttons at the right become "取消"
  await app.waitFor("role:button[取消]");
  expect(app.count("role:button[我的]")).toBe(0);
  await app.waitFor("label:搜索到的片");
  await app.press("role:button[取消]");
  await app.waitFor("label:搜索到的片", { state: "gone" });
  expect(app.value("label:搜索片名")).toBe("");
  await app.waitFor("role:button[我的]");
});

test("平板搜索：返回键先收起搜索，不退出应用", async () => {
  const app = await open(APP, TABLET);
  await app.waitFor("label:搜索片名");
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("role:button[取消]");
  await app.back();
  await app.waitFor("role:button[取消]", { state: "gone" });
  await app.waitFor("role:button[我的]");
  expect(app.value("label:搜索片名")).toBe("");
});

test("平板我的：左栏选中项显示在右栏，右栏里推进与返回，返回键退完右栏再退出分栏页", async () => {
  const app = await open(APP, TABLET);
  await app.press("role:button[我的]");
  // The playback history is selected by default and the left column states the current home source
  await app.waitFor("还没有播放记录");
  await app.waitFor("首页来源");
  await app.waitFor("豆瓣");
  // The column's first page has no back button, only the left column's one
  expect(app.count("role:button[返回]")).toBe(1);
  await app.press("播放源");
  await app.waitFor("还没有播放源");
  // One "添加播放源" at the top right and another in the empty state
  await app.press("role:button[添加播放源] >> nth=0");
  await app.press("苹果 CMS");
  await app.waitFor("测试并保存");
  // A pushed page has a back button and the left column stays
  expect(app.count("role:button[返回]")).toBe(2);
  await app.back();
  await app.waitFor("还没有播放源");
  expect(app.count("role:button[返回]")).toBe(1);
  // With only the first page left the back key leaves the split page
  await app.back();
  await app.waitFor("还没有播放源", { state: "gone" });
  await app.waitFor("label:搜索片名");
});

test("平板我的：左栏返回钮不管右栏推进了几页，整个退出", async () => {
  const app = await open(APP, TABLET);
  await app.press("role:button[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.waitFor("下载并添加");
  expect(app.count("role:button[返回]")).toBe(2);
  // The left column's back button is the first one
  await app.press("role:button[返回] >> nth=0");
  await app.waitFor("下载并添加", { state: "gone" });
  await app.waitFor("label:搜索片名");
});

test("平板：首页的下载钮打开我的并选中下载", async () => {
  const app = await open(APP, TABLET);
  await app.press("role:button[下载]");
  await app.waitFor("还没有下载");
  await app.waitFor("首页来源");
});

test("平板我的：右栏里点海报，详情页铺满整屏压在分栏页上，返回回到分栏页", async () => {
  const media = { catalog: "douban", id: "movie/1", title: "测试影片", poster: null, backdrop: null, year: "1994", rating: 9.7 };
  const app = await open(APP, {
    ...TABLET,
    storage: {
      "ntv.history.v3": JSON.stringify([
        { media, instance: "a", itemId: "1", lineName: "m3u8", episodeIndex: 0, episodeName: "第01集", position: 60, duration: 2700, updatedAt: 1 },
      ]),
    },
  });
  await app.waitFor("label:搜索片名");
  await app.press("role:button[我的]");
  await app.press("label:测试影片");
  await app.waitFor("首页来源", { state: "gone" });
  await app.back();
  await app.waitFor("首页来源");
  await app.waitFor("第01集");
});
