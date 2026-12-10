// Headless end-to-end tests for pages/AppUpdate: verifies real CHANGELOG.md & GitHub Release Markdown
// rendering, bilingual language switching, link opening, empty/comment-only hiding, and scrolling on phone & tablet.
import { expect, test } from "nsh/test";
import { DOUBAN_NETWORK, openApp, openMine } from "./fixtures";

const MANIFEST_URL = "https://github.com/Ackites/NTV/releases/latest/download/update.json";

const CHANGELOG_EN = [
  "Unified LGPL libmpv playback engine and DLNA casting fixes.",
  "",
  "### Added",
  "",
  "- **Unified LGPL libmpv playback engine**: Replaces ExoPlayer with native `libass` rendering and [Keep a Changelog](https://keepachangelog.com).",
  "  - Automatic `mediacodec` -> `mediacodec-copy` fallback",
  "- **Full-screen stills lightbox**: Spring transitions with keyboard navigation.",
  "",
  "### Fixed",
  "",
  "- **Downloaded-video DLNA casting**: Accurate `media.key` matching and Range `206` seeking.",
  "",
  "**Full Changelog**: https://github.com/Ackites/NTV/compare/v1.0.0...v1.1.0",
].join("\n");

const CHANGELOG_ZH = [
  "升级至统一 LGPL libmpv 播放引擎，并修复已下载视频的 DLNA 投屏问题。",
  "",
  "### 新增",
  "",
  "- **统一 LGPL libmpv 播放引擎**：默认启用**自动**零拷贝硬解（`mediacodec` -> `mediacodec-copy`），内置 `libass` 渲染。",
  "  - 支持实时切换**软解**开关",
  "- **全屏剧照灯箱**：支持左右滑动与键盘切换。",
  "",
  "### 修复",
  "",
  "- **已下载视频 DLNA 投屏**：完善 `media.key` 匹配与 `206` 拖动。",
].join("\n");

function manifestBody(notes: unknown, version = "1.2.0", build = 99) {
  const apk = (name: string) => ({ name, sha256: "a".repeat(64), size: 2048 });
  return {
    version,
    build,
    notes,
    apks: {
      "arm64-v8a": apk(`NTV-${version}-arm64-v8a.apk`),
      "armeabi-v7a": apk(`NTV-${version}-armeabi-v7a.apk`),
      x86_64: apk(`NTV-${version}-x86_64.apk`),
    },
  };
}

function updateModules() {
  return {
    "ntv-player": {
      "Update.abi": "arm64-v8a",
      "Update.status": () => ({ state: "idle", percent: 0, error: null }),
      "Update.download": () => {},
      "Update.install": () => {},
      "Update.cancel": () => {},
    },
  };
}

test("应用更新页：中文与英文 CHANGELOG Markdown 正确渲染、无原始语法泄露，且链接可打开", async () => {
  const app = await openApp({
    locale: "zh-CN",
    modules: updateModules(),
    network: {
      ...DOUBAN_NETWORK,
      [MANIFEST_URL]: { body: manifestBody({ en: CHANGELOG_EN, zh: CHANGELOG_ZH }) },
    },
  });

  // Auto-check finds 1.2.0 and surfaces the entry in About -> App update
  await openMine(app, "关于");
  await app.waitFor("1.2.0");
  await app.press("应用更新");
  await app.waitFor("新版本 1.2.0");
  await app.waitFor("新增");

  const zhJoined = app.texts().join("\n");
  expect(zhJoined).not.toContain("### 新增");
  expect(zhJoined).not.toContain("**统一 LGPL libmpv 播放引擎**");
  expect(zhJoined).not.toContain("`mediacodec`");
  expect(zhJoined).toContain("统一 LGPL libmpv 播放引擎");
  expect(zhJoined).toContain("支持实时切换软解开关");
  expect(app.spanStyle("text:新增").fontWeight).toBe(600);
  expect(app.spanStyle("text:统一 LGPL libmpv 播放引擎 >> nth=0").fontWeight).toBe(400);
  expect(app.spanStyle("text:统一 LGPL libmpv 播放引擎 >> nth=1").fontWeight).toBe(600);
  expect(app.spanStyle("text:libass").fontFamily).toContain("mono");
  expect(app.spanStyle("text:libass").backgroundColor).toBe("#26272dff");

  // Switch app language to English and revisit App update: English Markdown & clickable links render cleanly
  await app.back();
  await app.back();
  await app.press("语言");
  await app.press("English");
  await app.waitFor("Language");
  await app.back();
  await app.press("About");
  await app.press("App update");
  await app.waitFor("New version 1.2.0");
  await app.waitFor("Added");

  const enJoined = app.texts().join("\n");
  expect(enJoined).not.toContain("### Added");
  expect(enJoined).not.toContain("**Full Changelog**");
  expect(enJoined).toContain("Keep a Changelog");
  expect(app.spanStyle("text:Keep a Changelog").color).toBe("#4c8dffff");
  expect(app.spanStyle("text:Keep a Changelog").underline).toBe(true);

  // Pressing both Markdown link and GitHub auto-linked compare URL opens them safely
  await app.press("text:Keep a Changelog");
  await app.press("text:https://github.com/Ackites/NTV/compare/v1.0.0...v1.1.0");
  await app.waitUntil(() => app.openedUrls().length === 2);
  expect(app.openedUrls()).toEqual([
    "https://keepachangelog.com",
    "https://github.com/Ackites/NTV/compare/v1.0.0...v1.1.0",
  ]);
});

test("应用更新页：仅含 HTML 注释或空更新说明时不显示空白卡片，仍保留更新与跳过按钮", async () => {
  const app = await openApp({
    locale: "en-US",
    modules: updateModules(),
    network: {
      ...DOUBAN_NETWORK,
      [MANIFEST_URL]: { body: manifestBody({ en: "<!-- empty draft note -->" }) },
    },
  });

  await app.press("role:tab[Mine]");
  await app.press("About");
  await app.waitFor("1.2.0");
  await app.press("App update");
  await app.waitFor("New version 1.2.0");

  expect(app.texts().join("\n")).not.toContain("empty draft note");
  expect(app.count("role:button[Update]")).toBe(1);
  expect(app.count("role:button[Skip this version]")).toBe(1);
});

test("应用更新页：长更新日志在手机与平板宽度下可正常滚动访问底部操作按钮", async () => {
  const longRelease = [
    "<!-- release-drafter -->",
    "## What's Changed",
    "",
    ...Array.from(
      { length: 22 },
      (_, i) => `- **Feature ${i + 1}**: Improved \`module_${i + 1}\` pipeline performance by ${i + 5}%.`,
    ),
    "",
    "### Verification",
    "",
    "```sh",
    "sha256sum -c SHA256SUMS",
    "```",
  ].join("\r\n");

  const app = await openApp({
    locale: "en-US",
    width: 390,
    height: 844,
    modules: updateModules(),
    network: {
      ...DOUBAN_NETWORK,
      [MANIFEST_URL]: { body: manifestBody(longRelease, "2.0.0", 200) },
    },
  });

  await app.press("role:tab[Mine]");
  await app.press("About");
  await app.waitFor("2.0.0");
  await app.press("App update");
  await app.waitFor("New version 2.0.0");
  await app.waitFor("What's Changed");

  // Scroll down to reach fenced code block and bottom action buttons
  for (let i = 0; i < 8 && !app.shows("sha256sum -c SHA256SUMS"); i++) {
    await app.scroll("text:What's Changed", 400);
  }
  await app.waitFor("sha256sum -c SHA256SUMS");
  expect(app.count("role:button[Update]")).toBe(1);
  expect(app.count("role:button[Skip this version]")).toBe(1);

  // Resize to tablet landscape width: content remains readable and within bounds
  await app.setViewport(1024, 768);
  await app.waitFor("New version 2.0.0");
  const headerLayout = app.layout("text:New version 2.0.0");
  expect(headerLayout).not.toBeNull();
  expect((headerLayout?.width ?? 0)).toBeLessThanOrEqual(720);
});
