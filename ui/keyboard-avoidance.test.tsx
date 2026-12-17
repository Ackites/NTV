// Unit and headless layout tests for Android soft-keyboard avoidance in `ui/sheet.tsx` (`Panel`)
// and `ui/page.tsx` (`PageBody`), verifying exact IME clearance without double-lifting/double-padding
// and zero Desktop or TV regression.
import { expect, type LayoutTreeNode, test } from "nsh/test";
import { DESKTOP, DOUBAN_NETWORK, openAddPlugin, openApp, type TestApp, TV } from "../tests/fixtures";
import { pageBodyKeyboardInset } from "./page";
import { bottomPanelLayout } from "./sheet";

/** Finds the innermost visible scroll node whose frame contains the target box. */
function scrollContaining(
  nodes: readonly LayoutTreeNode[],
  target: { x: number; y: number; width: number; height: number },
): LayoutTreeNode | null {
  let match: LayoutTreeNode | null = null;
  const cx = target.x + target.width / 2;
  const cy = target.y + target.height / 2;
  const visit = (list: readonly LayoutTreeNode[]) => {
    for (const node of list) {
      if (node.hidden) continue;
      const f = node.frame;
      const contains = cx >= f.x && cx <= f.x + f.width && cy >= f.y && cy <= f.y + f.height;
      if (node.type === "scroll" && contains && f.width > 0 && f.height > 0) {
        match = node;
      }
      visit(node.children);
    }
  };
  visit(nodes);
  return match;
}

/** Shared multi-source library storage + stubs to open `Library`'s `Panel side="bottom"` picker. */
function multiSourceLibraryFixture() {
  return {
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
      },
    },
  };
}

async function openLibrarySourcePanel(app: TestApp) {
  await app.press("片库");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.waitFor("NAS 二号");
}

test("bottomPanelLayout pairs with Sheet keyboard_lift for exact clearance and zero double-padding", () => {
  // Resting state (keyboard hidden): safeBottom + 12pt clearance, no maxHeight override (keeps max-h-[80%]).
  expect(bottomPanelLayout(844, 48, 24, 0)).toEqual({ paddingBottom: 36 });
  expect(bottomPanelLayout(844, 0, 0, 0)).toEqual({ paddingBottom: 12 });
  expect(bottomPanelLayout(844, -8, -12, -50)).toEqual({ paddingBottom: 12 });

  // Android phone with gesture bar (safeTop=48, safeBottom=24) + 300pt IME:
  // Sheet lifts by lift = 300 - 24 = 276pt; lift + paddingBottom = 276 + 36 = 312pt === kb + 12pt.
  const withBars = bottomPanelLayout(844, 48, 24, 300);
  expect(withBars.paddingBottom).toBe(36);
  expect(276 + withBars.paddingBottom).toBe(312);
  expect(withBars.maxHeight).toBe(508);

  // Zero bottom safe area + 300pt IME: lift = 300pt; lift + paddingBottom = 300 + 12 = 312pt.
  const noBars = bottomPanelLayout(844, 0, 0, 300);
  expect(noBars.paddingBottom).toBe(12);
  expect(300 + noBars.paddingBottom).toBe(312);
  expect(noBars.maxHeight).toBe(532);

  // Small accessory bar shorter than safeBottom: lift = 0, still clears safeBottom + 12pt.
  const tinyBar = bottomPanelLayout(844, 48, 34, 20);
  expect(tinyBar.paddingBottom).toBe(46);
  expect(Math.abs((tinyBar.maxHeight ?? 0) - 844 * 0.8)).toBeLessThanOrEqual(0.01);

  // Short landscape phone: stays strictly within available room below top safe area.
  const landscape = bottomPanelLayout(390, 0, 24, 220);
  expect(landscape.paddingBottom).toBe(36);
  expect(landscape.maxHeight).toBe(182);

  // Degenerate zero-height window clamps safely to 0 without negative maxHeight.
  expect(bottomPanelLayout(0, 48, 24, 300)).toEqual({ paddingBottom: 36, maxHeight: 0 });
});

test("pageBodyKeyboardInset applies only to phone/tablet and stays strictly 0 on desktop/TV", () => {
  expect(pageBodyKeyboardInset("phone", 0)).toBe(0);
  expect(pageBodyKeyboardInset("phone", -10)).toBe(0);
  expect(pageBodyKeyboardInset("phone", 300)).toBe(300);
  expect(pageBodyKeyboardInset("tablet", 280)).toBe(280);
  expect(pageBodyKeyboardInset("desktop", 300)).toBe(0);
  expect(pageBodyKeyboardInset("tv", 300)).toBe(0);
});

test("PageBody shrinks its phone scroll viewport cleanly above the soft keyboard and leaves desktop and TV untouched", async () => {
  const phone = await openApp({
    width: 390,
    height: 844,
    safeArea: { top: 48, right: 0, bottom: 24, left: 0 },
    network: DOUBAN_NETWORK,
  });
  await openAddPlugin(phone);
  await phone.waitFor("label:插件地址或脚本");

  const inputAtRest = phone.layout("label:插件地址或脚本")!;
  const scrollAtRest = scrollContaining(phone.layoutTree(), inputAtRest);
  expect(scrollAtRest).not.toBeNull();
  expect(Math.abs(scrollAtRest!.frame.y + scrollAtRest!.frame.height - 844)).toBeLessThanOrEqual(1);

  // Raising a 300pt IME shrinks `<Scroll>` so its bottom edge aligns with `keyboardTop` (544pt),
  // leaving 0px overlap for Android's `Mounter.keyboardSettled()` (zero double-padding).
  await phone.setKeyboardHeight(300);
  const scrollWithKb = scrollContaining(phone.layoutTree(), phone.layout("label:插件地址或脚本")!);
  expect(scrollWithKb).not.toBeNull();
  expect(Math.abs(scrollWithKb!.frame.y + scrollWithKb!.frame.height - 544)).toBeLessThanOrEqual(1);

  // Dismissing the IME restores the full viewport height cleanly.
  await phone.setKeyboardHeight(0);
  const scrollRestored = scrollContaining(phone.layoutTree(), phone.layout("label:插件地址或脚本")!);
  expect(scrollRestored).not.toBeNull();
  expect(Math.abs(scrollRestored!.frame.y + scrollRestored!.frame.height - 844)).toBeLessThanOrEqual(1);

  // Desktop PageBody ignores mobile keyboard height completely.
  const desktop = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await openAddPlugin(desktop);
  await desktop.waitFor("label:插件地址或脚本");
  const desktopScrollBefore = scrollContaining(desktop.layoutTree(), desktop.layout("label:插件地址或脚本")!);
  expect(desktopScrollBefore).not.toBeNull();
  await desktop.setKeyboardHeight(300);
  const desktopScrollAfter = scrollContaining(desktop.layoutTree(), desktop.layout("label:插件地址或脚本")!);
  expect(desktopScrollAfter).not.toBeNull();
  expect(desktopScrollAfter!.frame.height).toBe(desktopScrollBefore!.frame.height);

  // TV PageBody ignores mobile keyboard height completely.
  const tv = await openApp({ ...TV, network: DOUBAN_NETWORK });
  await tv.waitFor("id:tv-shell");
  await tv.press("role:tab[设置]");
  await tv.waitFor("id:tv-settings-nav");
  await tv.press("插件");
  await tv.press("role:button[添加插件]");
  await tv.waitFor("label:插件地址或脚本");
  const tvScrollBefore = scrollContaining(tv.layoutTree(), tv.layout("label:插件地址或脚本")!);
  expect(tvScrollBefore).not.toBeNull();
  await tv.setKeyboardHeight(300);
  const tvScrollAfter = scrollContaining(tv.layoutTree(), tv.layout("label:插件地址或脚本")!);
  expect(tvScrollAfter).not.toBeNull();
  expect(tvScrollAfter!.frame.height).toBe(tvScrollBefore!.frame.height);
});

test("Panel side=bottom lifts cleanly above soft keyboard on phone with zero double-padding and zero desktop/TV regression", async () => {
  // 1. Phone with top + bottom system safe areas (matching Android 11+ edge-to-edge gesture navigation).
  const phone = await openApp({
    width: 390,
    height: 844,
    safeArea: { top: 48, right: 0, bottom: 24, left: 0 },
    ...multiSourceLibraryFixture(),
  });
  await openLibrarySourcePanel(phone);

  const rowRest = phone.layout("text:NAS 二号")!;
  expect(rowRest.y + rowRest.height).toBeGreaterThan(740);
  expect(rowRest.y + rowRest.height).toBeLessThanOrEqual(844 - 24);

  await phone.setKeyboardHeight(300);
  const headerKb = phone.layout("role:header[选择播放源]")!;
  const rowKb = phone.layout("text:NAS 二号")!;
  // Sheet header stays strictly below the 48pt status bar, and the bottom row lifts strictly above
  // the 544pt keyboard top edge (with no 276pt double-lift pushing it into the top half of the screen).
  expect(headerKb.y).toBeGreaterThanOrEqual(48);
  expect(rowKb.y + rowKb.height).toBeLessThanOrEqual(544 - 12);
  expect(rowKb.y + rowKb.height).toBeGreaterThan(460);

  await phone.setKeyboardHeight(0);
  const rowBack = phone.layout("text:NAS 二号")!;
  expect(Math.abs(rowBack.y - rowRest.y)).toBeLessThanOrEqual(2);

  // 2. Phone with zero bottom safe area still lifts cleanly above the 544pt keyboard top edge.
  const flatPhone = await openApp({
    width: 390,
    height: 844,
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    ...multiSourceLibraryFixture(),
  });
  await openLibrarySourcePanel(flatPhone);
  await flatPhone.setKeyboardHeight(300);
  const flatRowKb = flatPhone.layout("text:NAS 二号")!;
  expect(flatRowKb.y + flatRowKb.height).toBeLessThanOrEqual(544 - 12);
  expect(flatRowKb.y + flatRowKb.height).toBeGreaterThan(460);

  // 3. Desktop centered modal dialog is completely unaffected by soft-keyboard events.
  const desktop = await openApp({ ...DESKTOP, ...multiSourceLibraryFixture() });
  await openLibrarySourcePanel(desktop);
  await desktop.waitFor("id:desktop-panel-dialog-card");
  const modalBefore = desktop.layout("id:desktop-panel-dialog-card")!;
  await desktop.setKeyboardHeight(300);
  const modalAfter = desktop.layout("id:desktop-panel-dialog-card")!;
  expect(modalAfter.width).toBe(480);
  expect(Math.abs(modalAfter.x - modalBefore.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(modalAfter.y - modalBefore.y)).toBeLessThanOrEqual(1);

  // 4. TV centered modal dialog is completely unaffected by soft-keyboard events.
  const tvLib = multiSourceLibraryFixture();
  const tv = await openApp({
    ...TV,
    ...tvLib,
    modules: { ...TV.modules, ...tvLib.modules },
  });
  await tv.waitFor("id:tv-shell");
  await openLibrarySourcePanel(tv);
  await tv.waitFor("id:desktop-panel-dialog-card");
  const tvModalBefore = tv.layout("id:desktop-panel-dialog-card")!;
  await tv.setKeyboardHeight(300);
  const tvModalAfter = tv.layout("id:desktop-panel-dialog-card")!;
  expect(tvModalAfter.width).toBe(480);
  expect(Math.abs(tvModalAfter.x - tvModalBefore.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(tvModalAfter.y - tvModalBefore.y)).toBeLessThanOrEqual(1);
});
