// Desktop search placement: the top-bar field sits on the left on Home, Library and the results route (replacing a redundant text title),
// and Ctrl+F / Ctrl+K reach search from every other page by opening the results route with the field focused.
import { expect, test } from "nsh/test";
import { cmsWith, DESKTOP, DOUBAN, DOUBAN_NETWORK, HISTORY, openApp, openMine } from "./fixtures";

const FIELD = "label:搜索片名";

const SEARCH_NETWORK = {
  ...DOUBAN_NETWORK,
  [`${DOUBAN}/search/*`]: {
    body: {
      total: 1,
      items: [{ layout: "subject", target_type: "movie", target: { id: "1292052", title: "搜索到的片", year: "1994", rating: { value: 9.7 } } }],
    },
  },
};

test("Desktop search field shows on Home, Library and results only", async () => {
  const app = await openApp({ ...DESKTOP, storage: HISTORY, network: SEARCH_NETWORK });

  await app.waitFor(FIELD);
  await app.press("片库");
  await app.waitFor("片库是空的");
  expect(app.count(FIELD)).toBe(1);

  await app.press("播放历史");
  await app.waitFor("测试影片");
  expect(app.count(FIELD)).toBe(0);
  expect(app.count("id:desktop-titlebar-back")).toBe(0);

  await app.press("收藏");
  await app.waitFor("还没有收藏");
  expect(app.count(FIELD)).toBe(0);

  await app.press("打开链接");
  await app.waitFor("role:button[解析]");
  expect(app.count(FIELD)).toBe(0);
  expect(app.count("id:desktop-titlebar-actions")).toBe(0);

  // Settings hub and its pushed sub-pages: no field, no trailing title-bar actions, Back hugs its button when pushed.
  await openMine(app, "插件");
  await app.waitFor("role:button[添加插件]");
  expect(app.count(FIELD)).toBe(0);
  expect(app.count("id:desktop-titlebar-actions")).toBe(0);
  expect(app.count("id:desktop-titlebar-back")).toBe(0);
  await app.press("role:button[添加插件]");
  await app.waitFor("下载并添加");
  expect(app.count(FIELD)).toBe(0);
  expect(app.count("role:button[返回]")).toBe(1);
  expect(app.count("id:desktop-titlebar-actions")).toBe(0);
  // When only Back shows, the non-draggable Back wrapper hugs the button instead of blocking the drag region.
  const backWrap = app.layout("id:desktop-titlebar-back");
  expect(backWrap).not.toBeNull();
  expect(backWrap!.width).toBeLessThanOrEqual(40);

  // Home again, then the results route keeps the field on the left beside [Back] with no redundant "搜索" title.
  await app.press("首页");
  await app.waitFor(FIELD);
  const sidebarWidth = app.layout("id:desktop-sidebar")!.width;
  expect(app.layout(FIELD)!.x).toBe(sidebarWidth + 32);
  await app.type(FIELD, "肖申克");
  await app.waitFor("label:搜索到的片");
  expect(app.count(FIELD)).toBe(1);
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  const backOnSearch = app.layout("id:desktop-titlebar-back")!;
  const fieldOnSearch = app.layout(FIELD)!;
  expect(fieldOnSearch.x).toBeGreaterThan(backOnSearch.x + backOnSearch.width - 1);
  expect(fieldOnSearch.x).toBeLessThan(sidebarWidth + 120);
});

test("Desktop MediaDetail hides the search field and title while Back and caption clearance remain", async () => {
  const app = await openApp({ ...DESKTOP, ...cmsWith("肖申克的救赎", "1994") });

  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("role:button[播放]");
  expect(app.count(FIELD)).toBe(0);
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  expect(app.count("id:desktop-titlebar-actions")).toBe(0);
  expect(app.count("role:button[返回]")).toBe(1);
  // The bar stays a full-width strip at the top of the content column (drag region over the backdrop).
  const bar = app.layout("id:desktop-titlebar");
  const sidebar = app.layout("id:desktop-sidebar");
  expect(bar).not.toBeNull();
  expect(bar!.y).toBe(0);
  expect(bar!.x).toBe(sidebar!.width);
  expect(bar!.width).toBe(1280 - sidebar!.width);
  const backWrap = app.layout("id:desktop-titlebar-back");
  expect(backWrap).not.toBeNull();
  expect(backWrap!.width).toBeLessThanOrEqual(40);
});

test("Desktop Ctrl+F focuses the field in place on Home and Library", async () => {
  const app = await openApp({ ...DESKTOP, network: SEARCH_NETWORK });

  await app.waitFor(FIELD);
  await app.keyboard.press("Control+f");
  // The focused field takes the next keystroke; typing opens the results route with [Back] beside the left search field.
  await app.keyboard.press("a");
  await app.waitUntil(() => app.value(FIELD) === "a");
  await app.waitFor("id:desktop-titlebar-back");
  expect(app.count("id:desktop-titlebar-title")).toBe(0);

  await app.press("片库");
  await app.waitFor("片库是空的");
  expect(app.value(FIELD)).toBe("");
  await app.keyboard.press("Control+k");
  await app.keyboard.press("b");
  await app.waitUntil(() => app.value(FIELD) === "b");
});

test("Desktop Ctrl+K on a page without the field opens focused search, and Escape returns to that page", async () => {
  const app = await openApp({ ...DESKTOP, storage: HISTORY, network: SEARCH_NETWORK });

  await app.waitFor(FIELD);
  await app.press("播放历史");
  await app.waitFor("测试影片");
  expect(app.count(FIELD)).toBe(0);

  await app.keyboard.press("Control+k");
  await app.waitFor(FIELD);
  await app.waitFor("id:desktop-titlebar-back");
  expect(app.count("id:desktop-titlebar-title")).toBe(0);
  expect(app.count("role:button[返回]")).toBe(1);
  // History stays the selected sidebar root underneath the results route.
  expect(app.accessibility("role:tab[播放历史]")?.selected).toBe(true);
  await app.keyboard.press("c");
  await app.waitUntil(() => app.value(FIELD) === "c");

  await app.keyboard.press("Escape");
  await app.waitFor("测试影片");
  expect(app.count(FIELD)).toBe(0);
  expect(app.count("role:button[返回]")).toBe(0);

  // From Settings the same shortcut works, and Back returns to the hub.
  await openMine(app, "语言");
  await app.keyboard.press("Control+f");
  await app.waitFor(FIELD);
  await app.type(FIELD, "肖申克");
  await app.waitFor("label:搜索到的片");
  await app.press("role:button[返回]");
  await app.waitFor("id:desktop-settings-nav");
  expect(app.count(FIELD)).toBe(0);
});
