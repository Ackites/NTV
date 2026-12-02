// Flow tests (phone form): the bottom navigation and the entries in "我的" (playback sources, about, the component gallery). The tablet form is in tablet.test.tsx.
// The shared fake data and stand-ins are in fixtures.ts.
import { expect, open, test } from "nsh/test";
import { APP } from "./fixtures";

// The tablet's navigation and search are in tablet.test.tsx
test("导航（手机）：只有图标的底栏，四个 Tab（首页、片库、搜索、我的）", async () => {
  const phone = await open(APP);
  expect(phone.count("role:tab")).toBe(4);
  expect(phone.count("role:tab[片库]")).toBe(1);
  expect(phone.count("text:我的")).toBe(0);
});

test("切到我的 Tab 进入播放源并返回", async () => {
  const app = await open(APP);
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor("还没有播放源");
  await app.back();
  await app.waitFor("还没有播放源", { state: "gone" });
});

test("关于页可从我的 Tab 打开，显示版本", async () => {
  const app = await open(APP);
  await app.press("role:tab[我的]");
  await app.press("关于");
  await app.waitFor("版本 1.0.0");
  await app.waitFor("本产品使用了 TMDB API，但未获得 TMDB 的认可或认证。");
});

test("开源许可：关于页列出随应用分发的第三方组件，点开一项显示它的许可证全文", async () => {
  const app = await open(APP);
  await app.press("role:tab[我的]");
  await app.press("关于");
  await app.press("开源许可");
  await app.waitFor("原生库");
  await app.waitFor("n6.0.1 · LGPL-2.1-or-later");
  await app.press("FFmpeg");
  await app.waitUntil(() => app.texts().some((t) => t.includes("GNU LESSER GENERAL PUBLIC LICENSE")));
  await app.back();
  await app.waitFor("原生库");
});

// The tests are a development build with the component gallery entry, which a release does not have
test("组件展示页可从我的 Tab 打开", async () => {
  const app = await open(APP);
  await app.press("role:tab[我的]");
  await app.press("组件展示");
  await app.waitFor("芯片");
  await app.type("label:搜索片名", "流浪地球");
  expect(app.value("label:搜索片名")).toBe("流浪地球");
  await app.press("role:button[清除]");
  expect(app.value("label:搜索片名")).toBe("");
});
