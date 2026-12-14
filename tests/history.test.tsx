// Flow tests (phone form): the playback history and the favorites.
// The shared fake data and stand-ins are in fixtures.ts.
import { expect, test } from "nsh/test";
import { DESKTOP, DOUBAN_NETWORK, HISTORY, openApp, openShawshank, snap } from "./fixtures";

test("播放历史：首页继续观看，我的页显示条数，历史页列出进度，编辑后删除，删光为空", async () => {
  const app = await openApp({ storage: HISTORY });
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

test("播放历史：删除后可撤销恢复，悬停暂停倒计时，离开后自动消失", async () => {
  const app = await openApp({ ...DESKTOP, storage: HISTORY, clock: {} });
  // On desktop, Playback History is directly reachable in the persistent left sidebar (no phone Mine tab).
  await app.press("播放历史");
  await app.waitFor("测试影片");
  await app.press("role:button[编辑]");
  await app.press("role:button[删除测试影片的记录]");
  await app.waitFor("已移除");
  await app.waitFor("role:button[撤销]");
  // Tap Undo, then tap again while exiting to verify double-tap during fade-out is guarded
  await app.press("role:button[撤销]");
  if (app.shows("role:button[撤销]")) await app.press("role:button[撤销]");
  await app.waitFor("测试影片");
  await app.waitFor("已移除", { state: "gone" });
  // Delete again: hovering the toast stack pauses expiry past 5s; leaving resumes and expires it
  await app.press("role:button[删除测试影片的记录]");
  await app.waitFor("已移除");
  await app.wait(100);
  await app.hover("已移除");
  await app.wait(6000);
  expect(app.shows("已移除")).toBe(true);
  await app.hover("播放历史");
  await app.wait(5500);
  await app.waitFor("已移除", { state: "gone" });
});

test("the playback history in English: continue watching, the count under Mine, the history page, deleting while editing", async () => {
  const app = await openApp({ storage: HISTORY, locale: "en-US" });
  await app.waitFor("Continue watching");
  await app.waitFor("第02集 · 32:26 left");
  await app.press("role:tab[Mine]");
  await app.waitFor("1 title");
  await app.press("Playback history");
  await app.waitFor("测试影片");
  await app.press("role:button[Edit]");
  await app.press("role:button[Remove 测试影片 from the history]");
  await app.waitFor("Nothing watched yet");
  expect(app.count("role:button[Edit]")).toBe(0);
});

test("收藏：我的页显示条数，收藏页列出影视，编辑后取消，删光为空", async () => {
  const app = await openApp({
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
  const app = await openApp({ storage: { "ntv.history.v3": "{坏数据" } });
  await app.press("role:tab[我的]");
  await app.press("播放历史");
  await app.waitFor("还没有播放记录");
});

test("收藏：详情页点星标收藏，我的页出现", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  await openShawshank(app);
  await app.waitUntil(() => app.enabled("role:button[收藏]"));
  expect(app.count("role:button[收藏]")).toBe(1);
  expect(app.layout("role:button[收藏]")?.y).toBe(app.layout("role:button[返回]")?.y);
  await app.press("role:button[收藏]");
  await app.waitFor("role:button[取消收藏]");
  await app.back();
  await app.press("role:tab[我的]");
  await app.waitFor("1 部");
});

test("favoriting from the detail page in English", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK, locale: "en-US" });
  await openShawshank(app);
  await app.waitUntil(() => app.enabled("role:button[Favorite]"));
  await app.press("role:button[Favorite]");
  await app.waitFor("role:button[Remove from favorites]");
  await app.back();
  await app.press("role:tab[Mine]");
  await app.waitFor("1 title");
});
