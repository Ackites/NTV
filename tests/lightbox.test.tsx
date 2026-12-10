// Headless flow tests for the full-screen stills lightbox: swipe gestures, keyboard navigation, rapid switching,
// single-image mode, viewport resize, reduced motion, failed-load retry recovery, and lookahead prefetching.
import { expect, test } from "nsh/test";
import { DOUBAN, DOUBAN_NETWORK, openApp } from "./fixtures";

/** 1x1 transparent PNG bytes so stubbed still image URLs succeed cleanly without network warnings. */
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function makeStills(count: number, tag: string) {
  return Array.from({ length: count }, (_, i) => ({
    image: { large: { width: 1920, height: i % 2 === 0 ? 1080 : 804, url: `https://img3.doubanio.com/view/photo/l/public/${tag}-${i + 1}.jpg` } },
  }));
}

function stillsNetwork(
  count: number,
  tag: string,
  imageHandler?: (url: string) =>
    | { status?: number; body?: unknown; headers?: Record<string, string> }
    | Promise<{ status?: number; body?: unknown; headers?: Record<string, string> }>,
) {
  return {
    ...DOUBAN_NETWORK,
    [`${DOUBAN}/movie/1292052/photos*`]: { body: { photos: makeStills(count, tag) } },
    "https://img3.doubanio.com/*": (req: { url: string }) =>
      imageHandler ? imageHandler(req.url) : { status: 200, headers: { "content-type": "image/png" }, body: TINY_PNG },
  };
}

test("剧照灯箱：滑动切图、边缘阻尼、键盘左右/Home/End 与窗口旋转保持当前项", async () => {
  const requested: string[] = [];
  const app = await openApp({
    network: stillsNetwork(6, "swipe", (url) => {
      requested.push(url);
      return { status: 200, headers: { "content-type": "image/png" }, body: TINY_PNG };
    }),
  });
  await app.press("label:肖申克的救赎");
  await app.waitFor("剧照");
  await app.press("label:剧照 1 / 6");
  await app.waitFor("1 / 6");

  // Previous is disabled at the first still, Next is enabled
  expect(app.enabled("role:button[上一张]")).toBe(false);
  expect(app.enabled("role:button[下一张]")).toBe(true);

  // Lookahead prefetch warms still #3 (index 2) while viewing #1 (index 0)
  await app.waitUntil(() => requested.some((u) => u.includes("swipe-3.jpg")));

  // Horizontal swipe left switches 1 -> 2, swipe right returns 2 -> 1
  await app.drag("id:lightbox-stage", { x: -160 });
  await app.waitFor("2 / 6");
  await app.drag("id:lightbox-stage", { x: 160 });
  await app.waitFor("1 / 6");

  // Dragging right past the first still clamps cleanly at 1 / 6
  await app.drag("id:lightbox-stage", { x: 140 });
  await app.waitFor("1 / 6");

  // Hardware keyboard: rapid Right presses, End, Home, and Left
  await app.keyboard.press("right");
  await app.keyboard.press("right");
  await app.keyboard.press("right");
  await app.waitFor("4 / 6");
  await app.keyboard.press("end");
  await app.waitFor("6 / 6");
  expect(app.enabled("role:button[下一张]")).toBe(false);

  // Rotate / resize viewport while open: stays cleanly on 6 / 6 and remains navigable
  await app.setViewport(844, 390);
  await app.waitFor("6 / 6");
  await app.keyboard.press("home");
  await app.waitFor("1 / 6");

  // Tap backdrop dismisses back to detail page
  await app.press("id:lightbox-stage");
  await app.waitFor("1 / 6", { state: "gone" });
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
});

test("剧照灯箱：单张剧照不显示分页器且点击背景关闭", async () => {
  const app = await openApp({ network: stillsNetwork(1, "single") });
  await app.press("label:肖申克的救赎");
  await app.waitFor("剧照");
  await app.press("label:剧照 1 / 1");
  await app.waitFor("role:button[关闭]");
  expect(app.count("role:button[上一张]")).toBe(0);
  expect(app.count("role:button[下一张]")).toBe(0);
  expect(app.count("1 / 1")).toBe(0);

  // Drag on single-image lightbox stays stable; tap backdrop dismisses
  await app.drag("id:lightbox-stage", { x: -140 });
  await app.waitFor("role:button[关闭]");
  await app.press("id:lightbox-stage");
  await app.waitFor("role:button[关闭]", { state: "gone" });
});

test("剧照灯箱：减少动效模式下快速连切与加载失败后点重试恢复", async () => {
  let failSecond = true;
  const app = await openApp({
    reducedMotion: true,
    network: stillsNetwork(4, "retry", (url) => {
      if (url.includes("retry-2.jpg") && failSecond) return { status: 404, body: "missing" };
      return { status: 200, headers: { "content-type": "image/png" }, body: TINY_PNG };
    }),
  });
  await app.press("label:肖申克的救赎");
  await app.waitFor("剧照");
  await app.press("label:剧照 1 / 4");
  await app.waitFor("1 / 4");

  // Move to the failing 2nd still: shows clean Retry icon button (no stuck spinner, no explanatory copy)
  await app.press("role:button[下一张]");
  await app.waitFor("2 / 4");
  await app.waitFor("role:button[重试]");

  // Recover network and retry: error button clears cleanly
  failSecond = false;
  await app.press("role:button[重试]");
  await app.waitFor("role:button[重试]", { state: "gone" });

  // Rapid button clicks under reducedMotion settle deterministically on final still
  await app.press("role:button[下一张]");
  await app.press("role:button[下一张]");
  await app.waitFor("4 / 4");
  await app.press("role:button[关闭]");
  await app.waitFor("4 / 4", { state: "gone" });
});

test("剧照灯箱：切图过程中保留前瞻预取且不重复请求", async () => {
  let inLightbox = false;
  const counts = new Map<string, number>();
  const ok = { status: 200, headers: { "content-type": "image/png" }, body: TINY_PNG };

  const app = await openApp({
    reducedMotion: true,
    network: stillsNetwork(6, "pf", (url) => {
      const name = url.slice(url.lastIndexOf("/") + 1);
      // Let only the first two thumbnails warm on the detail page; stills 3..6 remain uncached until lightbox opens
      if (!inLightbox) {
        return name === "pf-1.jpg" || name === "pf-2.jpg" ? ok : { status: 404, body: "not-yet" };
      }
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return ok;
    }),
  });

  await app.press("label:肖申克的救赎");
  await app.waitFor("剧照");
  await app.waitUntil(() => app.requests().filter((r) => r.url.includes("pf-")).length >= 6);

  inLightbox = true;
  await app.press("label:剧照 1 / 6");
  await app.waitFor("1 / 6");
  // Lookahead at index 0 warms index 2 (pf-3.jpg) and index 3 (pf-4.jpg)
  await app.waitUntil(() => counts.get("pf-3.jpg") === 1 && counts.get("pf-4.jpg") === 1);

  // Step 0 -> 1 -> 2 -> 3: pf-3.jpg and pf-4.jpg are served from cache (1 fetch total each) and pf-5.jpg warms ahead
  await app.press("role:button[下一张]");
  await app.waitFor("2 / 6");
  await app.waitUntil(() => counts.get("pf-5.jpg") === 1);
  await app.press("role:button[下一张]");
  await app.waitFor("3 / 6");
  await app.press("role:button[下一张]");
  await app.waitFor("4 / 6");
  expect(counts.get("pf-3.jpg")).toBe(1);
  expect(counts.get("pf-4.jpg")).toBe(1);
  expect(counts.get("pf-5.jpg")).toBe(1);
  expect(app.count("role:button[重试]")).toBe(0);
});
