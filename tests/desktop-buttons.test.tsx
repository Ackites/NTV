// Desktop button placement (ui/button-row.tsx): block buttons hug their label on desktop and page-level forms/settings
// align flush-left (`align="start"`) with the primary action first, while bounded modal dialogs/sheets keep `align="end"`,
// and phone layouts keep their full-width touch targets unchanged.
import { expect, test } from "nsh/test";
import { DESKTOP, DOUBAN_NETWORK, openAddPlugin, openApp, openMine, type TestApp } from "./fixtures";

/** A desktop button narrower than this hugs its label instead of filling the content column. */
const CONTENT_SIZED = 300;
/** A phone button wider than this fills the column (phone width minus the 16pt gutters). */
const FULL_WIDTH = 300;

function box(app: TestApp, selector: string) {
  const frame = app.layout(selector);
  expect(frame).toBeTruthy();
  return frame!;
}

const right = (frame: { x: number; width: number }) => frame.x + frame.width;

// --- AppUpdate: in-content commands (start) ---

const MANIFEST_URL = "https://github.com/Ackites/NTV/releases/latest/download/update.json";

function androidUpdateApp() {
  const apk = (name: string) => ({ name, sha256: "a".repeat(64), size: 2048 });
  return openApp({
    modules: {
      "ntv-player": {
        "Update.abi": "arm64-v8a",
        "Update.status": () => ({ state: "idle", percent: 0, error: null }),
        "Update.download": () => {},
        "Update.install": () => {},
        "Update.cancel": () => {},
      },
    },
    network: {
      ...DOUBAN_NETWORK,
      [MANIFEST_URL]: {
        body: { version: "1.2.0", build: 99, notes: "### 新增", apks: { "arm64-v8a": apk("NTV-1.2.0-arm64-v8a.apk") } },
      },
    },
  });
}

function desktopUpdateApp() {
  return openApp({
    ...DESKTOP,
    modules: {
      "ntv-player": { "Update.abi": "" },
      "nsh/updater": {
        shellInfo: { version: "1.2.0", build: 3, nshVersion: "0.10.0", packages: false },
        checkForUpdate: async () => ({
          version: "1.3.0",
          notes: "### 新增\n\n- **Windows 桌面版**",
          url: "https://github.com/Ackites/NTV/releases/download/v1.3.0/NTV-1.3.0-windows-x86_64.zip",
          canInstall: true,
          shell: false,
        }),
        downloadUpdate: async () => {},
        installAndRestart: async () => {},
      },
    },
    network: DOUBAN_NETWORK,
  });
}

test("桌面应用更新：更新与跳过按钮按文字宽度排成一行，左对齐正文；手机端仍为整宽堆叠", async () => {
  const desktop = await desktopUpdateApp();
  await desktop.waitFor("1.3.0");
  await openMine(desktop, "关于");
  await desktop.press("应用更新");
  await desktop.waitFor("新版本 1.3.0");
  const title = box(desktop, "新版本 1.3.0");
  const update = box(desktop, "role:button[更新]");
  const skip = box(desktop, "role:button[跳过此版本]");
  expect(update.width).toBeLessThan(CONTENT_SIZED);
  expect(skip.width).toBeLessThan(CONTENT_SIZED);
  // One leading row: the primary first on the content spine, the skip command beside it.
  expect(Math.abs(update.x - title.x)).toBeLessThanOrEqual(1);
  expect(skip.y).toBe(update.y);
  expect(skip.x).toBeGreaterThan(right(update) - 1);

  const phone = await androidUpdateApp();
  await openMine(phone, "关于");
  await phone.waitFor("1.2.0");
  await phone.press("应用更新");
  await phone.waitFor("新版本 1.2.0");
  const phoneUpdate = box(phone, "role:button[更新]");
  const phoneSkip = box(phone, "role:button[跳过此版本]");
  expect(phoneUpdate.width).toBeGreaterThan(FULL_WIDTH);
  expect(phoneSkip.width).toBe(phoneUpdate.width);
  expect(phoneSkip.x).toBe(phoneUpdate.x);
  expect(phoneSkip.y).toBeGreaterThan(phoneUpdate.y);
});

// --- PluginAdd: page-level form row (start, primary first) ---

test("桌面添加插件：下载并添加在前、粘贴在后并左对齐输入边线；手机端仍铺满整行", async () => {
  const desktop = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await openAddPlugin(desktop);
  await desktop.waitFor("label:插件地址或脚本");
  const field = box(desktop, "label:插件地址或脚本");
  const add = box(desktop, "role:button[下载并添加]");
  const paste = box(desktop, "role:button[粘贴]");
  expect(add.width).toBeLessThan(CONTENT_SIZED);
  expect(paste.width).toBeLessThan(CONTENT_SIZED);
  // Flush-left with the input spine, primary action first.
  expect(Math.abs(add.x - field.x)).toBeLessThanOrEqual(1);
  expect(paste.y).toBe(add.y);
  expect(right(add)).toBeLessThanOrEqual(paste.x);

  const phone = await openApp({ network: DOUBAN_NETWORK });
  await openAddPlugin(phone);
  await phone.waitFor("label:插件地址或脚本");
  const phoneField = box(phone, "label:插件地址或脚本");
  const phonePaste = box(phone, "role:button[粘贴]");
  const phoneAdd = box(phone, "role:button[下载并添加]");
  // The 1:2 split still spans the whole column.
  expect(Math.abs(phonePaste.x - phoneField.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(right(phoneAdd) - right(phoneField))).toBeLessThanOrEqual(1);
  expect(phoneAdd.width).toBeGreaterThan(phonePaste.width);
});

// --- TorrentOpen: page-level form row (start, primary first) ---

test("桌面打开链接：解析在前、选择文件在后并左对齐输入边线；手机端仍按 3:2 铺满整行", async () => {
  const desktop = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await desktop.waitFor("打开链接");
  await desktop.press("打开链接");
  await desktop.waitFor("role:button[解析]");
  const field = box(desktop, "label:打开链接 >> nth=1");
  const inspect = box(desktop, "role:button[解析]");
  const pick = box(desktop, "role:button[选择 .torrent 文件]");
  expect(inspect.width).toBeLessThan(CONTENT_SIZED);
  expect(pick.width).toBeLessThan(CONTENT_SIZED);
  // Flush-left with the link input spine, primary action first.
  expect(Math.abs(inspect.x - field.x)).toBeLessThanOrEqual(1);
  expect(pick.y).toBe(inspect.y);
  expect(right(inspect)).toBeLessThanOrEqual(pick.x);

  const phone = await openApp({ network: DOUBAN_NETWORK });
  await openMine(phone, "打开链接");
  await phone.waitFor("role:button[解析]");
  const phonePastePeer = box(phone, "role:button[粘贴]");
  const phonePick = box(phone, "role:button[选择 .torrent 文件]");
  const phoneInspect = box(phone, "role:button[解析]");
  expect(Math.abs(right(phoneInspect) - right(phonePastePeer))).toBeLessThanOrEqual(1);
  expect(phonePick.width).toBeGreaterThan(phoneInspect.width);
  expect(phonePick.width + phoneInspect.width).toBeGreaterThan(FULL_WIDTH - 24);
});

// --- BackupSync: page-level WebDAV row (start, primary first) ---

test("桌面备份与同步：WebDAV 立即同步在前、测试连接在后并左对齐输入边线", async () => {
  const desktop = await openApp({ ...DESKTOP, network: DOUBAN_NETWORK });
  await openMine(desktop, "备份与同步");
  await desktop.waitFor("WebDAV 同步");
  await desktop.press("WebDAV 同步");
  await desktop.waitFor("role:button[立即同步]");
  const urlField = box(desktop, "label:服务器地址");
  const syncBtn = box(desktop, "role:button[立即同步]");
  const testBtn = box(desktop, "role:button[测试]");
  expect(syncBtn.width).toBeLessThan(CONTENT_SIZED);
  expect(testBtn.width).toBeLessThan(CONTENT_SIZED);
  expect(Math.abs(syncBtn.x - urlField.x)).toBeLessThanOrEqual(1);
  expect(testBtn.y).toBe(syncBtn.y);
  expect(right(syncBtn)).toBeLessThanOrEqual(testBtn.x);
});

// --- StremioInstall: left-aligned primary-first row & unified StremioConfigForm row (start) ---

function stremioInstallApp(
  options: { desktop: boolean; configurationRequired: boolean; nativeConfig: boolean },
) {
  const manifestUrl = "https://addon.example/manifest.json";
  return openApp({
    ...(options.desktop ? DESKTOP : {}),
    network: DOUBAN_NETWORK,
    modules: {
      "ntv-native": {
        "Stremio.fetchManifest": () => ({
          transportUrl: manifestUrl,
          configureUrl: "https://addon.example/configure",
          manifest: {
            id: "com.example.addon",
            version: "1.0.0",
            name: "Example Addon",
            description: "",
            logo: null,
            background: null,
            types: ["movie"],
            resources: [{ name: "stream", types: ["movie"], idPrefixes: ["tt"] }],
            catalogs: [],
            addonCatalogs: [],
            idPrefixes: ["tt"],
            behaviorHints: {
              adult: false,
              p2p: false,
              configurable: true,
              configurationRequired: options.configurationRequired,
            },
            config: options.nativeConfig
              ? [{ key: "token", type: "text", title: "Token", required: true, default: null, options: [] }]
              : [],
          },
        }),
      },
    },
  });
}

test("桌面 Stremio 安装：所有页内操作行左对齐且主操作在前；手机端保持通栏堆叠", async () => {
  // 1. configurationRequired + no native config: primary Configure is first (flush-left), secondary Install to its right.
  const reqApp = await stremioInstallApp({ desktop: true, configurationRequired: true, nativeConfig: false });
  await openMine(reqApp, "Stremio 插件");
  await reqApp.press("role:button[安装 Stremio 插件] >> nth=0");
  const urlField = box(reqApp, "label:清单地址");
  const loadBtn = box(reqApp, "role:button[加载]");
  const pasteBtn = box(reqApp, "role:button[粘贴]");
  expect(Math.abs(loadBtn.x - urlField.x)).toBeLessThanOrEqual(1);
  expect(right(loadBtn)).toBeLessThanOrEqual(pasteBtn.x);

  await reqApp.type("label:清单地址", "https://addon.example/manifest.json");
  await reqApp.press("role:button[加载]");
  await reqApp.waitFor("Example Addon");
  const reqConfigure = box(reqApp, "role:button[配置]");
  const reqInstall = box(reqApp, "role:button[安装]");
  expect(reqConfigure.width).toBeLessThan(CONTENT_SIZED);
  expect(reqInstall.width).toBeLessThan(CONTENT_SIZED);
  expect(Math.abs(reqConfigure.x - urlField.x)).toBeLessThanOrEqual(1);
  expect(reqConfigure.y).toBe(reqInstall.y);
  expect(right(reqConfigure)).toBeLessThanOrEqual(reqInstall.x);

  // 2. Native manifest.config[] + hosted configureUrl: unified left-aligned row [Install (primary)] [Configure].
  const formApp = await stremioInstallApp({ desktop: true, configurationRequired: false, nativeConfig: true });
  await openMine(formApp, "Stremio 插件");
  await formApp.press("role:button[安装 Stremio 插件] >> nth=0");
  const formUrlField = box(formApp, "label:清单地址");
  await formApp.type("label:清单地址", "https://addon.example/manifest.json");
  await formApp.press("role:button[加载]");
  await formApp.waitFor("Example Addon");
  const formInstall = box(formApp, "role:button[安装]");
  const formConfigure = box(formApp, "role:button[配置]");
  expect(formInstall.width).toBeLessThan(CONTENT_SIZED);
  expect(formConfigure.width).toBeLessThan(CONTENT_SIZED);
  expect(Math.abs(formInstall.x - formUrlField.x)).toBeLessThanOrEqual(1);
  expect(formInstall.y).toBe(formConfigure.y);
  expect(right(formInstall)).toBeLessThanOrEqual(formConfigure.x);

  // 3. Phone keeps full-width vertical stack (Configure above Install when configurationRequired).
  const phoneReq = await stremioInstallApp({ desktop: false, configurationRequired: true, nativeConfig: false });
  await openMine(phoneReq, "Stremio 插件");
  await phoneReq.press("role:button[安装 Stremio 插件] >> nth=0");
  await phoneReq.type("label:清单地址", "https://addon.example/manifest.json");
  await phoneReq.press("role:button[加载]");
  await phoneReq.waitFor("Example Addon");
  const phoneConfigure = box(phoneReq, "role:button[配置]");
  const phoneInstall = box(phoneReq, "role:button[安装]");
  expect(phoneConfigure.width).toBeGreaterThan(FULL_WIDTH);
  expect(phoneInstall.width).toBe(phoneConfigure.width);
  expect(phoneConfigure.y).toBeLessThan(phoneInstall.y);
});
