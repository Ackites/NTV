// Headless end-to-end tests for pages/AppUpdate: verifies real CHANGELOG.md & GitHub Release Markdown
// rendering, bilingual language switching, link opening, empty/comment-only hiding, and scrolling on phone & tablet.
import { expect, test } from "nsh/test";
import { DESKTOP, DOUBAN_NETWORK, openApp, openMine } from "./fixtures";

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

  await openMine(app, "About");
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

  await openMine(app, "About");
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

test("桌面应用更新：启动同步 ARP 版本、渲染双语更新日志，点击更新后一键下载、落盘并自动安装重启", async () => {
  const checkedLocales: string[] = [];
  const synced: Array<{ id: string; version: string }> = [];
  const events: string[] = [];
  const app = await openApp({
    ...DESKTOP,
    locale: "en-US",
    modules: {
      "ntv-player": {
        "Update.abi": "",
      },
      "ntv-native": {
        "DesktopInstall.syncDisplayVersion": (id: string, version: string) => {
          synced.push({ id, version });
          return true;
        },
        "LibraryFiles.flushAll": () => {
          events.push("flush");
        },
      },
      "nsh/updater": {
        shellInfo: { version: "1.2.0", build: 3, nshVersion: "0.10.0", packages: false },
        checkForUpdate: async (opts?: { locale?: string | null }) => {
          const loc = opts?.locale ?? "en";
          checkedLocales.push(loc);
          return {
            version: "1.3.0",
            notes: loc === "zh" ? "### 新增\n\n- **Windows 桌面版**" : "### Added\n\n- **Windows desktop**",
            url: "https://github.com/Ackites/NTV/releases/download/v1.3.0/NTV-1.3.0-windows-x86_64.zip",
            canInstall: true,
            shell: false,
          };
        },
        downloadUpdate: async () => {
          events.push("download");
        },
        installAndRestart: async () => {
          events.push("installAndRestart");
        },
      },
    },
    network: DOUBAN_NETWORK,
  });

  // Startup update check surfaces the version badge directly on the pinned bottom Settings item before entering Settings
  await app.waitFor("1.3.0");
  expect(app.shows("role:tab[Settings, 1.3.0]")).toBe(true);

  await openMine(app, "About");
  await app.waitFor("1.3.0");
  expect(synced.length).toBe(1);
  expect(synced[0]?.id).toBe("com.ntv.app");
  await app.press("App update");
  await app.waitFor("New version 1.3.0");
  await app.waitFor("Windows desktop");
  expect(checkedLocales).toContain("en");

  // Switch app language to Chinese via the two-column desktop Settings rail and revisit App update: triggers localized desktop check
  await app.press("Language");
  await app.press("简体中文");
  await app.waitFor("关于");
  await app.press("关于");
  await app.press("应用更新");
  await app.waitFor("Windows 桌面版");
  expect(checkedLocales).toContain("zh");

  // One click downloads, flushes native writes, and invokes installAndRestart automatically without a second click
  await app.press("role:button[更新]");
  await app.waitFor("正在安装...");
  await app.waitUntil(() => events.includes("installAndRestart"));
  expect(events).toEqual(["download", "flush", "installAndRestart"]);
  expect(app.count("role:button[取消]")).toBe(0);
  expect(app.enabled("role:button[跳过此版本]")).toBe(false);
});

test("桌面应用更新：只读目录打开下载页、跳过版本、下载或安装失败后均可重试完成更新", async () => {
  let downloadAttempts = 0;
  let installAttempts = 0;
  const url = "https://github.com/Ackites/NTV/releases/download/v1.4.0/NTV-1.4.0-windows-x86_64.zip";
  const readonlyApp = await openApp({
    ...DESKTOP,
    locale: "en-US",
    modules: {
      "ntv-player": { "Update.abi": "" },
      "ntv-native": { "DesktopInstall.syncDisplayVersion": () => false },
      "nsh/updater": {
        shellInfo: { version: "1.2.0", build: 3, nshVersion: "0.10.0", packages: false },
        checkForUpdate: async () => ({
          version: "1.4.0",
          notes: "- Portable build",
          url,
          canInstall: false,
          shell: false,
        }),
      },
    },
    network: DOUBAN_NETWORK,
  });

  await openMine(readonlyApp, "About");
  await readonlyApp.waitFor("1.4.0");
  await readonlyApp.press("App update");
  await readonlyApp.waitFor("Open download page");
  await readonlyApp.press("role:button[Open download page]");
  await readonlyApp.waitUntil(() => readonlyApp.openedUrls().includes(url));

  // Skip hides the offered version badge in About
  await readonlyApp.press("role:button[Skip this version]");
  await readonlyApp.waitFor("About");
  expect(readonlyApp.shows("1.4.0")).toBe(false);

  // First attempt fails during download, second fails during install, third succeeds cleanly
  const retryApp = await openApp({
    ...DESKTOP,
    locale: "en-US",
    modules: {
      "ntv-player": { "Update.abi": "" },
      "ntv-native": {
        "DesktopInstall.syncDisplayVersion": () => false,
        "LibraryFiles.flushAll": () => {},
      },
      "nsh/updater": {
        shellInfo: { version: "1.2.0", build: 3, nshVersion: "0.10.0", packages: false },
        checkForUpdate: async () => ({
          version: "1.4.0",
          notes: "",
          url,
          canInstall: true,
          shell: false,
        }),
        downloadUpdate: async () => {
          downloadAttempts += 1;
          if (downloadAttempts === 1) throw new Error("network timeout");
        },
        installAndRestart: async () => {
          installAttempts += 1;
          if (installAttempts === 1) throw new Error("file locked");
        },
      },
    },
    network: DOUBAN_NETWORK,
  });

  await openMine(retryApp, "About");
  await retryApp.waitFor("1.4.0");
  await retryApp.press("App update");
  await retryApp.press("role:button[Update]");
  await retryApp.waitFor("Download failed: network timeout");

  await retryApp.press("role:button[Retry]");
  await retryApp.waitFor("Update failed: file locked");

  await retryApp.press("role:button[Retry]");
  await retryApp.waitUntil(() => installAttempts === 2);
  expect(downloadAttempts).toBe(3);
  expect(installAttempts).toBe(2);
});

test("桌面开发模式（shellInfo 无 version）：关于页隐藏应用更新入口", async () => {
  const app = await openApp({
    ...DESKTOP,
    locale: "en-US",
    modules: {
      "ntv-player": { "Update.abi": "" },
      "nsh/updater": {
        shellInfo: { version: null, build: null, nshVersion: "0.10.0", packages: false },
      },
    },
    network: DOUBAN_NETWORK,
  });

  await openMine(app, "About");
  await app.waitFor("Open source licenses");
  expect(app.shows("App update")).toBe(false);
});
