// Flow tests (phone form): the playback history and the favorites.
// The shared fake data and stand-ins are in fixtures.ts.
import { expect, open, test } from "nsh/test";
import { APP, DOUBAN_NETWORK, HISTORY, snap } from "./fixtures";

test("播放历史：首页继续观看，我的页显示条数，历史页列出进度，编辑后删除，删光为空", async () => {
  const app = await open(APP, { storage: HISTORY });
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
  const app = await open(APP, {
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
  const app = await open(APP, { storage: { "ntv.history.v3": "{坏数据" } });
  await app.press("role:tab[我的]");
  await app.press("播放历史");
  await app.waitFor("还没有播放记录");
});

test("收藏：详情页点星标收藏，我的页出现", async () => {
  const app = await open(APP, { network: DOUBAN_NETWORK });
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
