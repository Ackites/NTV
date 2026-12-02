// Flow tests (phone form): the bottom navigation and the entries in "我的" (playback sources, about, the component gallery). The tablet form is in tablet.test.tsx.
// The shared fake data and stand-ins are in fixtures.ts.
import { expect, test } from "nsh/test";
import { openApp } from "./fixtures";

// The tablet's navigation and search are in tablet.test.tsx
test("导航（手机）：只有图标的底栏，四个 Tab（首页、片库、搜索、我的）", async () => {
  const phone = await openApp();
  expect(phone.count("role:tab")).toBe(4);
  expect(phone.count("role:tab[片库]")).toBe(1);
  expect(phone.count("text:我的")).toBe(0);
});

test("切到我的 Tab 进入播放源并返回", async () => {
  const app = await openApp();
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.waitFor("还没有播放源");
  await app.back();
  await app.waitFor("还没有播放源", { state: "gone" });
});

test("关于页可从我的 Tab 打开，显示版本", async () => {
  const app = await openApp();
  await app.press("role:tab[我的]");
  await app.press("关于");
  await app.waitFor("版本 1.0.0");
  await app.waitFor("本产品使用了 TMDB API，但未获得 TMDB 的认可或认证。");
});

test("开源许可：关于页列出随应用分发的第三方组件，点开一项显示它的许可证全文", async () => {
  const app = await openApp();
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

test("语言：跟随系统时繁体中文设备显示简体中文，应用没有的语言显示英文", async () => {
  const taiwan = await openApp({ locale: "zh-TW" });
  await taiwan.press("role:tab[我的]");
  await taiwan.waitFor("播放历史");
  const french = await openApp({ locale: "fr-FR" });
  await french.press("role:tab[Mine]");
  await french.waitFor("Playback history");
  await french.waitFor("Follow system");
});

test("语言：在我的里选英文立即生效，重启后仍是英文，改回跟随系统后是中文", async () => {
  const app = await openApp();
  await app.press("role:tab[我的]");
  await app.press("语言");
  await app.press("English");
  await app.waitFor("Language");
  await app.back();
  await app.waitFor("Playback history");
  await app.waitUntil(() => app.storage()["ntv.language.v1"] === JSON.stringify("en"));

  const again = await openApp({ storage: app.storage() });
  await again.press("role:tab[Mine]");
  await again.waitFor("Playback history");
  await again.press("Language");
  await again.press("Follow system");
  await again.waitFor("语言");
  await again.back();
  await again.waitFor("播放历史");
});

// The tests are a development build with the component gallery entry, which a release does not have
test("组件展示页可从我的 Tab 打开", async () => {
  const app = await openApp();
  await app.press("role:tab[我的]");
  await app.press("组件展示");
  await app.waitFor("芯片");
  await app.type("label:搜索片名", "流浪地球");
  expect(app.value("label:搜索片名")).toBe("流浪地球");
  await app.press("role:button[清除]");
  expect(app.value("label:搜索片名")).toBe("");
});
