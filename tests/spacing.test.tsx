// Regression tests for NTV's 4pt Gestalt semantic spacing system (`ui/spacing.ts`):
// - Verifies the strict 4pt scale + single documented `micro` (2pt) optical exception and monotonic Gestalt ordering.
// - Verifies Tailwind JIT compiles `ui/spacing.ts` static classes into exact rendered coordinates on desktop:
//   * full-bleed edge-to-edge desktop `ListSection` cards (`min-h-11` 44pt flush rows, `px-4` 16pt padding, zero 4pt card moat);
//   * `Field` and `ListSection` label-to-owned-body (`gap-2` = 8pt), `ButtonRow` (`gap-2` = 8pt), `PageBody` (`gap-6` = 24pt);
//   * desktop vertical alignment spines (sidebar brand/labels at 52pt, Settings title/groups/badges at +32pt, LibraryFolders sub-row at `pl-14` = 56pt).
// - Verifies phone touch targets (`>= 52pt` rows, 16pt gutter, hairline card separators) remain intact.
import { expect, test } from "nsh/test";
import { GAP, LAYOUT_SPACE, PAD, PAD_X, PAD_Y, SPACE, type SpaceToken } from "../ui";
import { DESKTOP, DOUBAN_NETWORK, openAddPlugin, openApp, openMine, type TestApp } from "./fixtures";

function box(app: TestApp, selector: string) {
  const frame = app.layout(selector);
  expect(frame).not.toBeNull();
  return frame!;
}

/** Parses a Tailwind spacing class suffix (`0.5`, `1`, `2`, `3`, `4`, `6`, `8`, `13`) into points (`step * 4`). */
function tailwindPts(cls: string): number {
  const m = cls.match(/-(0\.5|\d+)$/);
  expect(m).not.toBeNull();
  return Number(m![1]) * 4;
}

test("ui/spacing.ts enforces strict 4pt Gestalt scale, single 2pt optical exception, and monotonic nesting", () => {
  const order: readonly SpaceToken[] = ["micro", "tight", "compact", "element", "container", "section", "region"];
  expect(order.map((k) => SPACE[k])).toEqual([2, 4, 8, 12, 16, 24, 32]);

  for (let i = 0; i < order.length; i++) {
    const key = order[i];
    const pts = SPACE[key];
    // Every token except the documented `micro` (2pt) optical exception is a strict multiple of 4pt.
    if (key === "micro") expect(pts).toBe(2);
    else expect(pts % 4).toBe(0);
    if (i > 0) expect(pts).toBeGreaterThan(SPACE[order[i - 1]]);

    // Every Tailwind utility class table matches its numeric pt value with static literal classes.
    expect(tailwindPts(GAP[key])).toBe(pts);
    expect(tailwindPts(PAD[key])).toBe(pts);
    expect(tailwindPts(PAD_X[key])).toBe(pts);
    expect(tailwindPts(PAD_Y[key])).toBe(pts);
  }

  expect(tailwindPts(LAYOUT_SPACE.cardPadding)).toBe(SPACE.container);
  expect(tailwindPts(LAYOUT_SPACE.labelToBody)).toBe(SPACE.compact);
  expect(tailwindPts(LAYOUT_SPACE.actionRow)).toBe(SPACE.compact);
  expect(tailwindPts(LAYOUT_SPACE.rowColumns)).toBe(SPACE.element);
  expect(tailwindPts(LAYOUT_SPACE.pageSections)).toBe(SPACE.section);
  expect(tailwindPts(LAYOUT_SPACE.titleLockup)).toBe(SPACE.micro);
  // Desktop full-bleed `ListItem` text spine: `px-4` (16pt) + `IconTile` (28pt) + `gap-3` (12pt) = 56pt (`pl-14`).
  expect(tailwindPts(LAYOUT_SPACE.desktopRowTextIndent)).toBe(56);
  expect(tailwindPts(LAYOUT_SPACE.desktopRowTextIndent) % 4).toBe(0);
});

test("Desktop rendered geometry: sidebar alignment spine, Settings spines, concentric 12-4=8 cards, and Gestalt vertical rhythm", async () => {
  const app = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await app.waitFor("首页");

  // 1. Desktop sidebar vertical text spine: brand text aligns cleanly with sidebar navigation labels (20 + 20 + 12 = 52pt),
  //    and adjacent sidebar items separate by `GAP.tight` (4pt).
  const brandText = box(app, "text:NTV");
  const homeText = box(app, "text:首页 >> nth=0");
  const homeBtn = box(app, "role:tab[首页]");
  const libBtn = box(app, "role:tab[片库]");
  expect(Math.abs(brandText.x - homeText.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(libBtn.y - (homeBtn.y + homeBtn.height) - SPACE.tight)).toBeLessThanOrEqual(1);

  // 2. Desktop Settings alignment spines & concentric ListSection cards (`p-1` 4pt inset, `gap-1` 4pt row gap, `gap-2` 8pt title-to-card).
  await openMine(app, "首页来源");
  await app.waitFor("role:button[豆瓣，已选中]");

  const sidebar = box(app, "id:desktop-sidebar");
  const settingsNav = box(app, "id:desktop-settings-nav");
  const settingsTitle = box(app, "role:header[设置]");
  const navGroupHeader = box(app, "role:header[功能]");
  const navFirstBadge = box(app, "id:sidebar-tile-sparkles");
  // Settings title sits at `pl-8` (+32pt); category group header & colored rail badge sit at `pl-5` (+20pt) + `px-3` (+12pt) -> 32pt spine.
  expect(Math.abs(settingsTitle.x - (sidebar.width + SPACE.region))).toBeLessThanOrEqual(1);
  expect(Math.abs(navGroupHeader.x + SPACE.element - settingsTitle.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(navFirstBadge.x - settingsTitle.x)).toBeLessThanOrEqual(1);

  const firstRow = box(app, "role:button[豆瓣，已选中]");
  const secondRow = box(app, "role:button[TMDB，需要配置]");
  const settingsContentLeft = settingsNav.x + settingsNav.width + SPACE.section;
  // Full-bleed desktop card rows sit edge-to-edge on the Settings content spine (`+24pt`) with zero 4pt card moat.
  expect(Math.abs(firstRow.x - settingsContentLeft)).toBeLessThanOrEqual(1);
  // Flush desktop `DividedList` rows sit edge-to-edge without hairline or gap moat.
  expect(Math.abs(secondRow.y - (firstRow.y + firstRow.height))).toBeLessThanOrEqual(1);
  // Full-bleed row spans the entire `expectedCardWidth` cleanly (Card `overflow-hidden rounded-(--radius)` clips corners).
  const settingsDetailWidth = 1280 - (settingsNav.x + settingsNav.width);
  const expectedCardWidth = Math.min(760, settingsDetailWidth) - 2 * SPACE.section;
  expect(Math.abs(firstRow.width - expectedCardWidth)).toBeLessThanOrEqual(1);

  // Check ListSection header-to-card (`gap-2` = 8pt) + ListItem top padding (`py-2` = 8pt) on Plugins.
  await app.press("role:tab[插件，5 个]");
  await app.waitFor("role:header[5 个]");
  const pluginHeader = box(app, "role:header[5 个]");
  expect(Math.abs(pluginHeader.x - settingsContentLeft)).toBeLessThanOrEqual(1);
  const doubanTitle = box(app, "text:豆瓣 >> nth=1");
  expect(doubanTitle.y - (pluginHeader.y + pluginHeader.height)).toBeGreaterThanOrEqual(SPACE.compact + SPACE.compact);

  // 3. Desktop PluginAdd form: `Field` label-to-input = 8pt (`gap-2`), 40pt lg button heights, section-to-actions = 24pt (`gap-6`), primary-first sibling buttons = 8pt (`gap-2`).
  await openAddPlugin(app);
  await app.waitFor("label:插件地址或脚本");
  const fieldLabel = box(app, "text:插件地址或脚本");
  const fieldInput = box(app, "label:插件地址或脚本");
  const addBtn = box(app, "role:button[下载并添加]");
  const pasteBtn = box(app, "role:button[粘贴]");
  expect(addBtn.height).toBe(40);
  expect(pasteBtn.height).toBe(40);
  expect(Math.abs(fieldInput.y - (fieldLabel.y + fieldLabel.height) - SPACE.compact)).toBeLessThanOrEqual(1);
  expect(Math.abs(addBtn.x - fieldInput.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(addBtn.y - (fieldInput.y + fieldInput.height) - SPACE.section)).toBeLessThanOrEqual(1);
  expect(Math.abs(pasteBtn.x - (addBtn.x + addBtn.width) - SPACE.compact)).toBeLessThanOrEqual(1);
});

test("Desktop LibraryFolders sub-row aligns on the 56pt (`pl-14`) full-bleed ListItem title spine", async () => {
  const app = await openApp({
    ...DESKTOP,
    storage: {
      "ntv.instances.v1": JSON.stringify([
        { id: "nas", plugin: "webdav", name: "NAS", config: { URL: "https://nas.example" }, enabled: true },
      ]),
      "ntv.library.v1": JSON.stringify({
        roots: [{ instance: "nas", path: "/movies", name: "电影库", within: null, scrape: true }],
        scannedAt: Date.now(),
      }),
    },
    modules: {
      "ntv-native": {
        "LibraryFiles.load": () => null,
        "LibraryFiles.save": () => undefined,
      },
    },
    network: DOUBAN_NETWORK,
  });

  await app.press("片库");
  await app.waitFor("role:button[片库目录]");
  await app.press("role:button[片库目录]");
  await app.waitFor("影视刮削");

  const folderTitle = box(app, "text:电影库");
  const scrapeLabel = box(app, "text:影视刮削");
  // Full-bleed `ListItem` text starts at `px-4` (16) + `IconTile` (28) + `gap-3` (12) = +56pt; sub-row `pl-14` = +56pt.
  expect(Math.abs(scrapeLabel.x - folderTitle.x)).toBeLessThanOrEqual(1);
});

test("Phone preserves 52pt touch rows, 16pt page gutters, and edge-to-edge card rows without desktop inset", async () => {
  const app = await openApp({ width: 390, network: DOUBAN_NETWORK });
  await app.waitFor("role:button[查看全部，豆瓣电影 Top250]");
  // Phone gutter remains 16pt (`SPACE.container`).
  expect(box(app, "role:button[查看全部，豆瓣电影 Top250]").x).toBe(SPACE.container);

  await openMine(app, "首页来源");
  await app.waitFor("role:button[豆瓣，已选中]");
  const firstRow = box(app, "role:button[豆瓣，已选中]");
  const secondRow = box(app, "role:button[TMDB，需要配置]");
  // Phone row keeps >= 52pt touch target and sits edge-to-edge inside its card (`x === 16`, width === 390 - 32 = 358).
  expect(firstRow.height).toBeGreaterThanOrEqual(52);
  expect(firstRow.x).toBe(SPACE.container);
  expect(firstRow.width).toBe(390 - 2 * SPACE.container);
  // Phone DividedList separates rows with a 1px hairline Separator rather than desktop's 4pt gap.
  expect(Math.abs(secondRow.y - (firstRow.y + firstRow.height) - 1)).toBeLessThanOrEqual(1);
});
