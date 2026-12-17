// Desktop chrome details: the desktop stills lightbox omits close/back buttons (closing via Escape or backdrop click
// while phone keeps its top-right close button), and desktop text inputs show focus as a fill tone shift without a ring.
import { expect, test } from "nsh/test";
import { DESKTOP, DOUBAN, DOUBAN_NETWORK, HISTORY, openAddPlugin, openApp, openMine } from "./fixtures";

/** 1x1 transparent PNG so stubbed still URLs load without network warnings. */
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const STILLS_NETWORK = {
  ...DOUBAN_NETWORK,
  [`${DOUBAN}/movie/1292052/photos*`]: {
    body: {
      photos: [1, 2, 3].map((i) => ({
        image: { large: { width: 1920, height: 1080, url: `https://img3.doubanio.com/view/photo/l/public/chrome-${i}.jpg` } },
      })),
    },
  },
  "https://img3.doubanio.com/*": { status: 200, headers: { "content-type": "image/png" }, body: TINY_PNG },
};

const CLOSE = "role:button[关闭]";
/** The dark theme's `input` and `accent` tokens: a desktop field's resting and focused fills. */
const INPUT = "#26272dff";
const ACCENT = "#33343bff";

async function openStill(app: Awaited<ReturnType<typeof openApp>>) {
  await app.press("label:肖申克的救赎");
  await app.waitFor("剧照");
  await app.press("label:剧照 1 / 3");
  await app.waitFor("1 / 3");
}

test("Desktop lightbox: renders no close or back button; Escape and backdrop click close cleanly", async () => {
  const app = await openApp({ ...DESKTOP, network: STILLS_NETWORK });
  await openStill(app);

  // Desktop lightbox has no close bar or close button at all.
  expect(app.count("id:lightbox-close-bar")).toBe(0);
  expect(app.count(CLOSE)).toBe(0);

  await app.keyboard.press("Escape");
  await app.waitFor("1 / 3", { state: "gone" });

  await app.press("label:剧照 1 / 3");
  await app.waitFor("1 / 3");
  expect(app.count(CLOSE)).toBe(0);
  await app.press("id:lightbox-stage");
  await app.waitFor("1 / 3", { state: "gone" });
});

test("Phone lightbox keeps its close button at the top right", async () => {
  const app = await openApp({ network: STILLS_NETWORK });
  await openStill(app);
  const close = app.layout(CLOSE);
  const width = app.layout("id:lightbox-stage")!.width;
  expect(close).not.toBeNull();
  expect(close!.x).toBeGreaterThan(width - 80);
});

test("Desktop text inputs: focus shifts the fill to the accent tone; phone keeps its fill (and its ring)", async () => {
  const FIELD = "label:插件地址或脚本";
  const desktop = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await desktop.waitFor("label:搜索片名");
  await openAddPlugin(desktop);
  await desktop.waitFor(FIELD);
  expect(desktop.viewStyle(FIELD)?.backgroundColor).toBe(INPUT);
  await desktop.type(FIELD, "x");
  await desktop.waitUntil(() => desktop.viewStyle(FIELD)?.backgroundColor === ACCENT);

  const phone = await openApp({ network: DOUBAN_NETWORK });
  await openAddPlugin(phone);
  await phone.waitFor(FIELD);
  await phone.type(FIELD, "x");
  expect(phone.viewStyle(FIELD)?.backgroundColor).toBe(INPUT);
});

test("Desktop top bar: SearchField expands 200->300px on focus (collapses on Escape) and SnapshotGrid uses monochrome edit/check icon buttons (phone keeps text)", async () => {
  const desktop = await openApp({ ...DESKTOP, storage: HISTORY, network: DOUBAN_NETWORK });
  await desktop.waitFor("label:搜索片名");
  const restingSearch = desktop.layout("label:搜索片名")!;
  expect(restingSearch.height).toBe(36);
  expect(restingSearch.width).toBe(200);

  // Focusing the search field expands it cleanly from 200px to 300px; Escape collapses it back to 200px.
  await desktop.keyboard.press("Control+f");
  await desktop.waitUntil(() => desktop.layout("label:搜索片名")?.width === 300);
  await desktop.keyboard.press("Escape");
  await desktop.waitUntil(() => desktop.layout("label:搜索片名")?.width === 200);

  await desktop.press("播放历史");
  await desktop.waitFor("测试影片");
  const editBtn = desktop.layout("role:button[编辑]")!;
  // Desktop SnapshotGrid uses a square 36x36 monochrome IconButton instead of a bare text button.
  expect(editBtn.width).toBe(36);
  expect(editBtn.height).toBe(36);

  await desktop.press("role:button[编辑]");
  await desktop.waitFor("role:button[清空播放历史]");
  const doneBtn = desktop.layout("role:button[完成]")!;
  expect(doneBtn.width).toBe(36);
  expect(doneBtn.height).toBe(36);

  // Phone keeps the text Edit/Done button.
  const phone = await openApp({ storage: HISTORY, network: DOUBAN_NETWORK });
  await phone.press("role:tab[我的]");
  await phone.press("播放历史");
  await phone.waitFor("测试影片");
  expect(phone.shows("text:编辑")).toBe(true);
});

test("Desktop confirm() uses handcrafted Dialog (Escape cancels, Confirm executes) with zero native OS alerts", async () => {
  const desktop = await openApp({ ...DESKTOP, storage: HISTORY, network: DOUBAN_NETWORK });
  await desktop.press("播放历史");
  await desktop.waitFor("测试影片");
  await desktop.press("role:button[编辑]");
  await desktop.press("role:button[清空播放历史]");

  // Custom app-owned Dialog opens (never OS MessageBoxW via app.dialogs()).
  await desktop.waitFor("id:desktop-confirm-dialog-card");
  expect(desktop.dialogs().length).toBe(0);
  expect(desktop.shows("清空播放历史？")).toBe(true);
  const confirmCard = desktop.layout("id:desktop-confirm-dialog-card")!;
  expect(confirmCard.width).toBe(420);
  expect(Math.abs(confirmCard.x + confirmCard.width / 2 - 640)).toBeLessThanOrEqual(8);

  // Escape cancels cleanly without deleting history.
  await desktop.keyboard.press("Escape");
  await desktop.waitFor("id:desktop-confirm-dialog", { state: "gone" });
  expect(desktop.shows("测试影片")).toBe(true);

  // Confirm executes the destructive action and closes.
  await desktop.press("role:button[清空播放历史]");
  await desktop.waitFor("id:desktop-confirm-dialog");
  await desktop.press("role:button[清空]");
  await desktop.waitFor("id:desktop-confirm-dialog", { state: "gone" });
  await desktop.waitFor("还没有播放记录");
});

test("Desktop Panel side=bottom renders centered modal dialog without mobile drag pill, and Feedback toast is borderless", async () => {
  const desktop = await openApp({
    ...DESKTOP,
    network: DOUBAN_NETWORK,
    storage: {
      "ntv.instances.v1": JSON.stringify([
        { id: "nas1", plugin: "webdav", name: "NAS 一号", config: { URL: "https://nas1.example" }, enabled: true },
        { id: "nas2", plugin: "webdav", name: "NAS 二号", config: { URL: "https://nas2.example" }, enabled: true },
      ]),
      "ntv.library.v1": JSON.stringify({
        roots: [
          { instance: "nas1", path: "/movies", name: "电影一", within: null, scrape: true },
          { instance: "nas2", path: "/movies", name: "电影二", within: null, scrape: true },
        ],
        scannedAt: Date.now(),
      }),
    },
    modules: {
      "ntv-native": {
        "LibraryFiles.load": () =>
          JSON.stringify({
            version: 1,
            entries: [
              {
                instance: "nas1",
                itemId: "v1",
                title: "肖申克的救赎",
                aliases: [],
                year: "1994",
                kind: "movie",
                remarks: null,
                poster: null,
                root: "/movies",
                addedAt: 2,
                manual: null,
              },
              {
                instance: "nas2",
                itemId: "v2",
                title: "肖申克的救赎",
                aliases: [],
                year: "1994",
                kind: "movie",
                remarks: null,
                poster: null,
                root: "/movies",
                addedAt: 1,
                manual: null,
              },
            ],
            scrapes: {},
          }),
        "LibraryFiles.save": () => undefined,
        "Backup.exportLocalFile": () => ({ path: "C:\\Users\\test\\Downloads\\ntv-backup.json", bytes: 128 }),
      },
    },
  });

  await desktop.press("片库");
  await desktop.waitFor("label:肖申克的救赎");
  await desktop.press("label:肖申克的救赎");
  await desktop.waitFor("id:desktop-panel-dialog-card");
  const modal = desktop.layout("id:desktop-panel-dialog-card")!;
  expect(modal.width).toBe(480);
  // Centered horizontally inside the 1280px window.
  expect(Math.abs(modal.x + modal.width / 2 - 640)).toBeLessThanOrEqual(8);
  await desktop.press("role:button[关闭]");
  await desktop.waitFor("id:desktop-panel-dialog-card", { state: "gone" });

  // Unified borderless Feedback toast on BackupSync export.
  await openMine(desktop, "备份与同步");
  await desktop.waitFor("role:button[导出]");
  await desktop.press("role:button[导出]");
  await desktop.waitFor("id:feedback-toast-card");
  expect(desktop.viewStyle("id:feedback-toast-card")?.backgroundColor).toBe("#26272dff");
});

test("Desktop LibraryMatch caps search TextField to 360px width and 36pt height", async () => {
  const desktop = await openApp({
    ...DESKTOP,
    network: DOUBAN_NETWORK,
    storage: {
      "ntv.instances.v1": JSON.stringify([
        { id: "nas", plugin: "webdav", name: "NAS", config: { URL: "https://nas.example" }, enabled: true },
      ]),
      "ntv.library.v1": JSON.stringify({
        roots: [{ instance: "nas", path: "/v", name: "录像", within: null, scrape: false }],
        scannedAt: Date.now(),
      }),
    },
    modules: {
      "ntv-native": {
        "LibraryFiles.load": () =>
          JSON.stringify({
            version: 1,
            entries: [
              {
                instance: "nas",
                itemId: "v1",
                title: "未刮削示例",
                aliases: [],
                year: null,
                kind: "tv",
                remarks: null,
                poster: null,
                root: "/v",
                addedAt: 1,
                manual: null,
              },
            ],
            scrapes: {},
          }),
        "LibraryFiles.save": () => undefined,
      },
    },
  });

  await desktop.press("片库");
  await desktop.waitFor("label:未刮削示例");
  await desktop.press("label:未刮削示例");
  await desktop.waitFor("role:button[更正匹配]");
  await desktop.press("role:button[更正匹配]");
  await desktop.waitFor("label:搜索影片");
  const matchInput = desktop.layout("label:搜索影片")!;
  expect(matchInput.width).toBeLessThanOrEqual(360);
  expect(matchInput.height).toBe(36);
});

test("Desktop MediaDetail FactList: caps awards/reviews to 760pt, widens long ceremony labels, renders review cards, and folds long lists", async () => {
  const awards = Array.from({ length: 7 }, (_, i) => ({
    ceremony: { title: `第${50 - i}届美国声音效果协会奖` },
    categories: [
      { category: { title: "电影类 最佳电影音效剪辑" }, is_won: true },
      { category: { title: "电影类 最佳配乐剪辑" }, is_won: false },
    ],
  }));
  const interests = Array.from({ length: 5 }, (_, i) => ({
    user: { name: `影评人${i + 1}` },
    rating: { star_count: 5, value: 5 },
    comment: `第${i + 1}条精彩短评：镜头语言与叙事节奏都极其克制优雅。`,
  }));

  const desktop = await openApp({
    ...DESKTOP,
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/movie/1292052/awards*`]: { body: { awards } },
      [`${DOUBAN}/movie/1292052/interests*`]: { body: { interests } },
    },
  });

  await desktop.press("label:肖申克的救赎");
  await desktop.waitFor("获奖记录");
  await desktop.waitFor("热门短评");

  // Both "资料" and "获奖记录" cards stay within the 760pt reading measure; awards shows 5 ceremonies initially and splits slash-joined categories.
  expect(desktop.count("id:desktop-facts-card")).toBe(2);
  const infoCard = desktop.layout("id:desktop-facts-card >> nth=0")!;
  const awardsCard = desktop.layout("id:desktop-facts-card >> nth=1")!;
  expect(infoCard.width).toBeLessThanOrEqual(760);
  expect(awardsCard.width).toBeLessThanOrEqual(760);
  expect(desktop.shows("第50届美国声音效果协会奖")).toBe(true);
  expect(desktop.shows("第46届美国声音效果协会奖")).toBe(true);
  expect(desktop.shows("第45届美国声音效果协会奖")).toBe(false);
  expect(desktop.shows("电影类 最佳电影音效剪辑（获奖）")).toBe(true);
  expect(desktop.shows("电影类 最佳配乐剪辑（提名）")).toBe(true);

  // Hot reviews render as individual airy cards (3 initially, 5 after expanding).
  expect(desktop.count("id:desktop-review-card")).toBe(3);
  const reviewCard = desktop.layout("id:desktop-review-card >> nth=0")!;
  expect(reviewCard.width).toBeLessThanOrEqual(760);
  expect(desktop.shows("影评人1")).toBe(true);
  expect(desktop.shows("影评人4")).toBe(false);

  // Clicking the first "更多" expands awards; clicking the second expands reviews.
  await desktop.press("role:button[更多] >> nth=0");
  await desktop.waitFor("第44届美国声音效果协会奖");
  await desktop.press("role:button[更多]");
  await desktop.waitFor("影评人5");
  expect(desktop.count("id:desktop-review-card")).toBe(5);
});
