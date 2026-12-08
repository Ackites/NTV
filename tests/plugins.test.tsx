// Flow tests (phone form): subscribing, updating, configuring and uninstalling plugins, the home source, web resolving, the theme and the plugin repositories.
// The shared fake data and stand-ins are in fixtures.ts.
import { expect, test } from "nsh/test";
import { cmsInstances, demoPlugin, DOUBAN_NETWORK, DRIVE_PLUGIN, DRIVE_URL, fakeDownloads, openApp, pasted, PLUGIN_URL, RESOLVER_PLUGIN, RESOLVER_URL, sharedOnly, SITE_A, subscribed } from "./fixtures";

test("首页来源：填写 TMDB 令牌、测试连接后选为首页来源", async () => {
  const app = await openApp({
    network: {
      ...DOUBAN_NETWORK,
      // Every TMDB endpoint returns the same page: one film
      "https://api.themoviedb.org/3/*": {
        body: {
          page: 1,
          total_pages: 1,
          results: [{ id: 278, media_type: "movie", title: "TMDB 的片", release_date: "1994-09-23", vote_average: 8.7, vote_count: 100 }],
        },
      },
    },
  });
  await app.press("role:tab[我的]");
  await app.press("首页来源");
  // Without the token it cannot be chosen: it reads "需要配置" and a tap opens its page to fill it in
  await app.waitFor("需要配置");
  await app.press("TMDB");
  await app.type("label:API 读访问令牌", "test-token");
  await app.press("role:button[保存]");
  await app.waitFor("已保存");
  await app.back();
  expect(app.count("需要配置")).toBe(0);
  await app.press("TMDB");
  await app.back();
  await app.waitFor("TMDB");
  await app.press("role:tab[首页]");
  await app.waitFor("今日热门");
  await app.waitFor("TMDB 的片");
});

test("插件：存储里损坏的配置项视为没填，首页仍用豆瓣", async () => {
  const app = await openApp({
    storage: {
      "ntv.plugin-settings.v1": JSON.stringify({ tmdb: { TMDB_TOKEN: 5 }, other: "坏" }),
      "ntv.catalog.v1": JSON.stringify({ primary: "tmdb" }),
    },
    network: DOUBAN_NETWORK,
  });
  await app.waitFor("豆瓣电影 Top250");
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.waitFor("需要配置");
});

test("插件订阅：按地址下载，确认版本与域名后添加，设为首页来源，首页按插件给的排布", async () => {
  const app = await openApp({ network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(1) } } });
  app.onDialog((d) => (d.title === "添加「示例来源」？" ? "添加" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", PLUGIN_URL);
  await app.press("role:button[下载并添加]");
  await app.waitFor("版本 1 · 订阅");
  expect(app.dialogs()[0].message).toContain("提供：媒体库");
  expect(app.dialogs()[0].message).toContain("可访问：api.demo.example");
  await app.waitFor(`text:${PLUGIN_URL}`);
  // The plugin page's "功能" says it is not in use and a tap opens the home source page
  await app.waitFor("未选用");
  await app.press("媒体库");
  await app.press("示例来源");
  await app.back();
  await app.waitFor("首页来源");
  await app.back();
  await app.waitFor("媒体库 · 订阅 · 版本 1");
  await app.back();
  await app.press("role:tab[首页]");
  // The hero ranking is landscape cards and the tiles ranking category tiles (with the generic icon when the icon is not recognized)
  await app.waitFor("示例的片hot");
  await app.waitFor("label:示例分类");
  await app.press("label:示例分类");
  await app.waitFor("示例的片cat");
});

test("粘贴脚本：直接粘贴插件脚本添加（本地，不检查更新）；再粘贴同一个插件的新版本即为更新，新增的域名列出来", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  app.onDialog((d) => (d.title === "添加「示例来源」？" ? "添加" : d.title === "更新「示例来源」到版本 2？" ? "更新" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", demoPlugin(1));
  // A script was filled in: the button becomes "添加脚本" and nothing goes online
  await app.press("role:button[添加脚本]");
  await app.waitFor("版本 1 · 本地");
  expect(app.dialogs()[0].message).toContain("可访问：api.demo.example");
  // No subscription URL and no update check, but pasting a new version and deleting
  expect(app.count("role:button[检查更新]")).toBe(0);
  await app.waitFor("role:button[粘贴新版本]");
  await app.waitFor("role:button[删除插件]");
  await app.back();
  await app.waitFor("媒体库 · 本地 · 版本 1");
  // Pasting a new version of the same plugin updates it after confirming, listing the new hosts
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", demoPlugin(2, "api.demo.example img.demo.example"));
  await app.press("role:button[添加脚本]");
  await app.waitFor("版本 2 · 本地");
  expect(app.dialogs()[1].message).toContain("新版本需要访问新的域名：img.demo.example");
  // Pasting the same script again says it already is that
  await app.back();
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", demoPlugin(2, "api.demo.example img.demo.example"));
  await app.press("role:button[添加脚本]");
  await app.waitFor("「示例来源」已经是这份脚本");
  // A script that is not a plugin and one sharing a built-in id both give the reason
  await app.clear("label:插件地址或脚本");
  await app.type("label:插件地址或脚本", demoPlugin(1, "api.demo.example", "newer").replace("// @api 2", "// @api 9"));
  await app.press("role:button[添加脚本]");
  await app.waitFor("不是有效的 NTV 插件：插件清单无效：插件需要 API 版本 9，应用只支持到 2，请更新应用");
  await app.clear("label:插件地址或脚本");
  await app.type("label:插件地址或脚本", demoPlugin(1, "api.demo.example", "douban"));
  await app.press("role:button[添加脚本]");
  await app.waitFor("插件 id「douban」与内置插件重名");
});

/** A playback source plugin needing nothing filled in (no @field) beyond the plugin level token. */
const SOLO_PLUGIN = [
  "// ==NTVPlugin==",
  "// @id solo",
  "// @name 单源网盘",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// @hosts api.solo.example",
  "// @setting TOKEN secret 访问令牌",
  "// ==/NTVPlugin==",
  "export const source = { search() { return { items: [], hasMore: false }; }, detail() { return null; } };",
].join("\n");

test("播放源插件：添加时什么都不用填的，装上就建好它的播放源（令牌没填时不可用）；删了以后在插件页的“播放源”一行再建回来", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  app.onDialog((d) => (d.title === "添加「单源网盘」？" ? "添加" : d.title === "删除“单源网盘”？" ? "删除" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", SOLO_PLUGIN);
  await app.press("role:button[添加脚本]");
  await app.waitFor("版本 1 · 本地");
  const instances = () => JSON.parse(app.storage()["ntv.instances.v1"] ?? "[]");
  expect(instances()).toMatchObject([{ plugin: "solo", name: "单源网盘", config: {}, enabled: true }]);
  await app.waitFor("1 / 1 个播放源启用", { state: "gone" });
  await app.waitFor("0 / 1 个播放源启用");
  // The source becomes usable once the token is filled in and saved
  await app.type("label:访问令牌", "t");
  await app.press("role:button[保存]");
  await app.waitFor("已保存");
  await app.waitFor("1 / 1 个播放源启用");
  // Deleting it in "我的" → playback sources leaves the plugin page's "播放源" row reading "未添加播放源", where a tap adds this plugin's source directly
  await app.back();
  await app.back();
  await app.press("播放源");
  await app.press("单源网盘");
  await app.press("role:button[删除播放源]");
  await app.waitFor("还没有播放源");
  await app.back();
  await app.press("插件");
  await app.press("单源网盘");
  await app.waitFor("未添加播放源");
  expect(instances()).toEqual([]);
  // Nothing to fill in: the name defaults to the plugin's and it is tested and saved directly
  await app.press("播放源");
  await app.waitFor("label:名称");
  await app.press("role:button[测试并保存]");
  await app.waitUntil(() => instances().length === 1);
  expect(instances()[0]).toMatchObject({ plugin: "solo", name: "单源网盘" });
  // With one already: in "我的" → playback sources → add it reads "已添加" in the plugin list and cannot be tapped
  await app.back();
  await app.back();
  await app.press("播放源");
  await app.press("role:button[添加播放源] >> nth=0");
  await app.waitFor("已添加");
  expect(app.enabled("单源网盘")).toBe(false);
  expect(app.enabled("苹果 CMS")).toBe(true);
});

/** A playback source plugin supporting a QR code sign-in: the first poll still waits, the second is scanned and the third confirms and hands the token back; validate accepts only that token. */
const LOGIN_PLUGIN = [
  "// ==NTVPlugin==",
  "// @id scan",
  "// @name 扫码网盘",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// @hosts api.scan.example",
  "// @setting TOKEN secret 令牌",
  "// @login qrcode TOKEN",
  "// ==/NTVPlugin==",
  'export function validate() { if (config.TOKEN !== "from-scan") throw new Error("令牌不对"); }',
  "export const source = { search() { return { items: [], hasMore: false }; }, detail() { return null; } };",
  "export const login = {",
  '  start() { return { qrcode: "https://login.scan.example/q?t=1", session: "s1" }; },',
  "  async poll(session) {",
  '    const n = Number(await http.get("https://api.scan.example/poll"));',
  '    return n === 1 ? { status: "waiting" } : n === 2 ? { status: "scanned" } : { status: "done", values: { TOKEN: "from-scan" } };',
  "  },",
  "};",
].join("\n");

test("扫码登录：凭据在插件级配置项时插件页显示二维码，登录前标“需要登录”，确认后令牌写进配置项并测试连接", async () => {
  let polls = 0;
  const app = await openApp({
    storage: subscribed(LOGIN_PLUGIN, {}, "https://ext.example/scan.js"),
    network: { ...DOUBAN_NETWORK, "https://api.scan.example/poll": () => ({ body: String(++polls) }) },
  });
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("扫码网盘");
  // Capabilities → the playback source row: the credentials are what is missing
  await app.waitFor("需要登录");
  await app.press("role:button[扫码登录]");
  await app.waitFor("label:登录二维码");
  await app.waitFor("等待扫码");
  await app.waitFor("已扫码，等待确认", { timeout: 8000 });
  await app.waitFor("已保存", { timeout: 8000 });
  expect(app.count("label:登录二维码")).toBe(0);
  expect(JSON.parse(app.storage()["ntv.plugin-settings.v1"]).scan).toEqual({ TOKEN: "from-scan" });
});

/**
 * One plugin serving several cloud drives: which one is an instance option and the credentials are instance level too (each source signing in on its own).
 * The QR code comes from the chosen drive, the nth poll confirms and hands back "网盘-n" and validate accepts only its own credentials.
 */
const DRIVES_PLUGIN = [
  "// ==NTVPlugin==",
  "// @id drives",
  "// @name 网盘合集",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// @hosts api.drives.example",
  "// @field DRIVE select 网盘",
  "// @option DRIVE quark 夸克网盘",
  "// @option DRIVE ali 阿里云盘",
  "// @field COOKIE secret Cookie",
  "// @login qrcode COOKIE",
  "// ==/NTVPlugin==",
  "export const source = {",
  "  search() { return { items: [], hasMore: false }; },",
  "  detail() { return null; },",
  '  validate() { if (!config.COOKIE.startsWith(config.DRIVE + "-")) throw new Error("不是这家的 Cookie"); },',
  "};",
  "export const login = {",
  "  start() { return { qrcode: `https://login.${config.DRIVE}.example/q`, session: config.DRIVE }; },",
  '  async poll(drive) { const n = await http.get("https://api.drives.example/poll"); return { status: "done", values: { COOKIE: `${drive}-${n}` } }; },',
  "};",
].join("\n");

test("扫码登录：凭据在实例级配置项时，添加播放源时按选的网盘扫码、名称默认用选中项；编辑时重新扫码换凭据", async () => {
  let polls = 0;
  const app = await openApp({
    storage: subscribed(DRIVES_PLUGIN, {}, "https://ext.example/drives.js"),
    network: { ...DOUBAN_NETWORK, "https://api.drives.example/poll": () => ({ body: String(++polls) }) },
  });
  const instances = () => JSON.parse(app.storage()["ntv.instances.v1"] ?? "[]") as { name: string; plugin: string; config: Record<string, string> }[];
  // No QR code sign-in on the plugin page, since the credentials are not plugin level
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("网盘合集");
  await app.waitFor("未添加播放源");
  expect(app.count("role:button[扫码登录]")).toBe(0);
  // Choosing Aliyun Drive changes the name placeholder to "阿里云盘" and scanning tests and saves by itself
  await app.press("播放源");
  await app.press("label:网盘");
  await app.press("阿里云盘");
  await app.press("role:button[扫码登录]");
  await app.waitFor("label:登录二维码");
  await app.waitUntil(() => instances().length === 1, { timeout: 8000 });
  expect(instances()[0]).toMatchObject({ plugin: "drives", name: "阿里云盘", config: { DRIVE: "ali", COOKIE: "ali-1" } });
  // Adding a Quark drive (the default option) gives two sources with their own credentials
  await app.press("播放源");
  await app.press("role:button[添加播放源] >> nth=0");
  await app.press("网盘合集");
  await app.press("role:button[扫码登录]");
  await app.waitUntil(() => instances().length === 2, { timeout: 8000 });
  expect(instances()[1]).toMatchObject({ name: "夸克网盘", config: { DRIVE: "quark", COOKIE: "quark-2" } });
  // Editing the Aliyun one scans again and saves the new credentials once they test fine, leaving Quark's alone
  await app.waitFor("夸克网盘");
  await app.press("阿里云盘");
  await app.press("role:button[扫码登录]");
  await app.waitUntil(() => instances()[0].config.COOKIE === "ali-3", { timeout: 8000 });
  expect(instances()[1].config.COOKIE).toBe("quark-2");
});

test("leaving the page while a playback source is being tested cancels the plugin call: adding one, and editing one signed in again", async () => {
  // The tests never answer; the stand-ins note the cancellation token of each test and the tokens cancelled
  const tested: number[] = [];
  const cancelled: number[] = [];
  const app = await openApp({
    storage: subscribed(
      DRIVES_PLUGIN,
      { "ntv.instances.v1": JSON.stringify([{ id: "a", plugin: "drives", name: "阿里云盘", config: { DRIVE: "ali", COOKIE: "ali-1" } }]) },
      "https://ext.example/drives.js",
    ),
    network: { ...DOUBAN_NETWORK, "https://api.drives.example/poll": { body: "2" } },
    modules: {
      "ntv-native": {
        "Sources.validate": (ref: { cancel?: number | null }) => {
          tested.push(ref.cancel ?? 0);
          return new Promise(() => {});
        },
        "Plugins.cancel": (token: number) => void cancelled.push(token),
      },
    },
  });
  const instances = () => JSON.parse(app.storage()["ntv.instances.v1"] ?? "[]") as { config: Record<string, string> }[];
  /** Leaves the page once its test is under way: that test's call is cancelled (the other tokens cancelled are the pages' own loads). */
  const leaveWhileTesting = async (count: number) => {
    await app.waitUntil(() => tested.length === count, { timeout: 8000 });
    const token = tested[count - 1];
    expect(token).toBeGreaterThan(0);
    expect(cancelled).not.toContain(token);
    await app.back();
    await app.waitUntil(() => cancelled.includes(token));
  };
  await app.press("role:tab[我的]");
  await app.press("播放源");
  await app.press("role:button[添加播放源] >> nth=0");
  await app.press("苹果 CMS");
  await app.type("label:接口地址", "https://cms.example/api.php/provide/vod/");
  await app.type("label:名称", "示例资源站");
  await app.press("role:button[测试并保存]");
  await leaveWhileTesting(1);
  // The edit page tests the credentials of a new QR code sign-in before saving them, the sign-in panel closed (Back would close the panel)
  await app.press("阿里云盘");
  await app.press("role:button[扫码登录]");
  await app.waitUntil(() => tested.length === 2 && app.count("role:header[扫码登录]") === 0, { timeout: 8000 });
  await leaveWhileTesting(2);
  expect(instances()).toHaveLength(1);
  expect(instances()[0].config.COOKIE).toBe("ali-1");
});

test("plugin manifests in the language shown: @name:en and @description:en in English, the unsuffixed lines in Chinese", async () => {
  const source = demoPlugin(1).replace("// @api 2", "// @api 2\n// @name:en Demo source\n// @description:en A plugin for the tests");
  const app = await openApp({ locale: "en-US", storage: subscribed(source), network: DOUBAN_NETWORK });
  await app.press("role:tab[Mine]");
  await app.press("Plugins");
  await app.waitFor("Demo source");
  await app.press("Demo source");
  await app.waitFor("A plugin for the tests");
  await app.back();
  await app.back();
  // Switching to Chinese reads the manifests again
  await app.press("Language");
  await app.press("简体中文");
  await app.back();
  await app.press("插件");
  await app.waitFor("示例来源");
  expect(app.count("Demo source")).toBe(0);
});

test("粘贴脚本：与按地址订阅的插件 id 相同时不顶替它", async () => {
  const app = await openApp({ storage: subscribed(demoPlugin(1)), network: DOUBAN_NETWORK });
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", demoPlugin(2));
  await app.press("role:button[添加脚本]");
  await app.waitFor("已经有 id 为「demo」的插件");
});

test("插件订阅：与粘贴的插件 id 相同时同样不顶替它，提示不说成订阅过", async () => {
  const app = await openApp({ storage: pasted(demoPlugin(1)), network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(2) } } });
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", PLUGIN_URL);
  await app.press("role:button[下载并添加]");
  await app.waitFor("已经有 id 为「demo」的插件");
  // The pasted plugin is left as it was
  await app.back();
  await app.waitFor("媒体库 · 本地 · 版本 1");
  expect(app.count("媒体库 · 订阅 · 版本 2")).toBe(0);
});

test("插件订阅：取消确认不添加；重名、不是插件、API 版本太新、下载失败都给出原因", async () => {
  const app = await openApp({
    network: {
      ...DOUBAN_NETWORK,
      [PLUGIN_URL]: { body: demoPlugin(1) },
      "https://ext.example/douban.js": { body: demoPlugin(1, "x.example", "douban") },
      "https://ext.example/page.html": { body: "<html>不是插件</html>" },
      "https://ext.example/future.js": { body: demoPlugin(1).replace("// @api 2", "// @api 9") },
      "https://ext.example/old.js": { body: demoPlugin(1).replace("// @api 2", "// @api 1") },
      "https://ext.example/gone.js": { status: 404, body: "" },
      // Past the 512 KB a plugin may be
      "https://ext.example/huge.js": { body: `${demoPlugin(1)}\n//${"x".repeat(600 * 1024)}` },
    },
  });
  // No answer is set, so the confirmation box is cancelled
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  const tryAdd = async (url: string) => {
    await app.clear("label:插件地址或脚本");
    await app.type("label:插件地址或脚本", url);
    await app.press("role:button[下载并添加]");
  };
  await tryAdd(PLUGIN_URL);
  await app.waitUntil(() => app.dialogs().length === 1);
  await app.waitFor("label:插件地址或脚本");
  await tryAdd("https://ext.example/douban.js");
  await app.waitFor("插件 id「douban」与内置插件重名");
  await tryAdd("https://ext.example/page.html");
  await app.waitFor("不是有效的 NTV 插件：插件清单无效：缺少 // ==NTVPlugin== 声明块");
  await tryAdd("https://ext.example/future.js");
  await app.waitFor("不是有效的 NTV 插件：插件清单无效：插件需要 API 版本 9，应用只支持到 2，请更新应用");
  await tryAdd("https://ext.example/old.js");
  await app.waitFor("不是有效的 NTV 插件：插件清单无效：插件用的是旧的 API 版本 1，应用需要 2，请更新插件");
  await tryAdd("https://ext.example/gone.js");
  await app.waitFor("下载失败：服务器返回 HTTP 404");
  await tryAdd("https://ext.example/huge.js");
  await app.waitFor("文件过大，不像是 NTV 插件");
  await app.back();
  expect(app.count("媒体库 · 订阅 · 版本 1")).toBe(0);
});

test("adding a broken plugin in English: the manifest errors made on the Rust side follow the language", async () => {
  const app = await openApp({
    locale: "en-US",
    network: {
      ...DOUBAN_NETWORK,
      "https://ext.example/page.html": { body: "<html>not a plugin</html>" },
      "https://ext.example/future.js": { body: demoPlugin(1).replace("// @api 2", "// @api 9") },
    },
  });
  await app.press("role:tab[Mine]");
  await app.press("Plugins");
  await app.press("role:button[Add a plugin]");
  const tryAdd = async (url: string) => {
    await app.clear("label:Plugin address or script");
    await app.type("label:Plugin address or script", url);
    await app.press("role:button[Download and add]");
  };
  await tryAdd("https://ext.example/page.html");
  await app.waitFor("Not a valid NTV plugin: Invalid plugin manifest: No // ==NTVPlugin== block");
  await tryAdd("https://ext.example/future.js");
  await app.waitFor("Not a valid NTV plugin: Invalid plugin manifest: The plugin needs API version 9 and the app supports up to 2: update the app");
});

test("插件订阅：启动时自动更新没有新增域名的新版本", async () => {
  const app = await openApp({
    storage: subscribed(demoPlugin(1)),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(2) } },
  });
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("示例来源");
  await app.waitFor("版本 2 · 订阅");
});

test("插件订阅：新增域名的新版本要确认后才更新", async () => {
  const app = await openApp({
    storage: subscribed(demoPlugin(1)),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(3, "api.demo.example cdn.other.example") } },
  });
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.waitFor("有更新");
  await app.press("示例来源");
  await app.waitFor("版本 1 · 订阅");
  await app.waitFor("有新版本 3：需要访问新的域名，确认后才会更新");
  app.onDialog((d) => (d.title === "更新「示例来源」到版本 3？" ? "更新" : null));
  await app.press("role:button[更新插件]");
  await app.waitFor("已更新到版本 3");
  await app.waitFor("版本 3 · 订阅");
  expect(app.dialogs()[0].message).toContain("新版本需要访问新的域名：cdn.other.example");
});

test("插件订阅：删除正在使用的插件，首页退回豆瓣", async () => {
  const app = await openApp({
    storage: subscribed(demoPlugin(1), { "ntv.catalog.v1": JSON.stringify({ primary: "demo" }) }),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: demoPlugin(1) } },
  });
  await app.waitFor("示例的片hot");
  app.onDialog((d) => (d.title === "删除「示例来源」？" ? "删除" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("示例来源");
  await app.press("role:button[删除插件]");
  await app.waitFor("role:button[添加插件]");
  expect(app.count("媒体库 · 订阅 · 版本 1")).toBe(0);
  await app.back();
  await app.press("role:tab[首页]");
  await app.waitFor("豆瓣电影 Top250");
});

test("网页解析：没装这类插件时“我的”里没有它的入口，装了才有", async () => {
  const plain = await openApp({ network: DOUBAN_NETWORK });
  await plain.press("role:tab[我的]");
  await plain.waitFor("播放源");
  expect(plain.count("网页解析")).toBe(0);
  const withResolver = await openApp({ storage: subscribed(RESOLVER_PLUGIN, {}, RESOLVER_URL), network: DOUBAN_NETWORK });
  await withResolver.press("role:tab[我的]");
  await withResolver.waitFor("网页解析");
});

test("网页解析：没有解析插件时网页播放页线路不能播，订阅解析插件后能匹配并播放", async () => {
  const withoutResolver = await openApp({
    storage: cmsInstances(["a", "甲站", SITE_A]),
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: sharedOnly() },
  });
  await withoutResolver.waitFor("label:肖申克的救赎");
  await withoutResolver.press("label:肖申克的救赎");
  await withoutResolver.press("role:button[播放]");
  await withoutResolver.waitFor("没有找到匹配的播放源");

  let parsed = 0;
  const app = await openApp({
    storage: subscribed(RESOLVER_PLUGIN, cmsInstances(["a", "甲站", SITE_A]), RESOLVER_URL),
    network: {
      ...DOUBAN_NETWORK,
      [`${SITE_A}*`]: sharedOnly(),
      "POST https://api.share.example/parse": () => {
        parsed += 1;
        return { body: { m3u8: "https://cdn.share.example/1/index.m3u8" } };
      },
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.waitUntil(() => parsed === 1);
  expect(app.count("重试")).toBe(0);
  // An unresolvable episode: the error layer states the reason
  await app.press("第02集");
  await app.waitFor("播放失败：无法解析播放地址：「示例解析」没能解析这个地址");
});

/** A cloud drive type source whose episode URLs use its own notation (fid:1) and which resolves a signed direct link itself before playback (source.resolve) over 4 connections. */
/** When `expiresIn` (ms) is given the resolved direct link carries an expiry. */
const diskPlugin = (expiresIn?: number) =>
  [
  "// ==NTVPlugin==",
  "// @id disk",
  "// @name 示例网盘",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// @hosts api.disk.example",
  "// ==/NTVPlugin==",
  "export const source = {",
  '  search(kw) { return { items: [{ id: "1", title: "肖申克的救赎", year: 1994, kind: "movie" }], hasMore: false }; },',
  '  detail(id) { return { id, title: "肖申克的救赎", year: 1994, lines: [{ name: "原画", episodes: [{ name: "正片", url: "fid:1", resolve: true, connections: 4 }] }] }; },',
  "  async resolve(url) {",
  '    const r = await http.request({ method: "POST", url: "https://api.disk.example/link", body: url });',
  `    return { url: JSON.parse(r.body).link, headers: { Cookie: "s=1" }${expiresIn ? `, expiresAt: Date.now() + ${expiresIn}` : ""} };`,
  "  },",
  "};",
].join("\n");

const DISK_PLUGIN = diskPlugin();

/** A cloud drive with external subtitles: the episode carries one (and another in an unrecognized format) and what resolve gives wins. */
const subtitledDisk = (resolveSubs: boolean) =>
  [
  "// ==NTVPlugin==",
  "// @id disk",
  "// @name 示例网盘",
  "// @version 1",
  "// @api 2",
  "// @provides source",
  "// ==/NTVPlugin==",
  "const subs = [{ url: 'https://cdn.disk.example/1.chs.srt', name: '简体' }, { url: 'https://cdn.disk.example/1.idx' }];",
  "export const source = {",
  '  search(kw) { return { items: [{ id: "1", title: "肖申克的救赎", year: 1994, kind: "movie" }], hasMore: false }; },',
  '  detail(id) { return { id, title: "肖申克的救赎", year: 1994, lines: [{ name: "原画", episodes: [{ name: "正片", url: "fid:1", resolve: true, subtitles: subs }] }] }; },',
  "  resolve(url) {",
  `    return { url: 'https://cdn.disk.example/1.mkv'${resolveSubs ? ", subtitles: [{ url: 'https://cdn.disk.example/1.eng.ass?sign=2', lang: 'en' }]" : ""} };`,
  "  },",
  "};",
].join("\n");

test("外挂字幕：选集带的整理后交给播放器，resolve 给了就以 resolve 的为准", async () => {
  for (const resolveSubs of [false, true]) {
    const fake = fakeDownloads();
    const app = await openApp({
      storage: subscribed(subtitledDisk(resolveSubs), { "ntv.instances.v1": JSON.stringify([{ id: "d", plugin: "disk", name: "网盘", config: {} }]) }, "https://ext.example/disk.js"),
      modules: { "ntv-player": fake.module },
      network: DOUBAN_NETWORK,
    });
    await app.waitFor("label:肖申克的救赎");
    await app.press("label:肖申克的救赎");
    await app.press("role:button[播放]");
    await app.waitFor("网盘 · 正片");
    await app.press("role:button[下载]");
    await app.press("label:下载正片");
    await app.waitUntil(() => fake.tasks.length === 1);
    const expected = resolveSubs
      ? [{ url: "https://cdn.disk.example/1.eng.ass?sign=2", name: null, language: "en", format: "ass" }]
      : [{ url: "https://cdn.disk.example/1.chs.srt", name: "简体", language: null, format: "srt" }];
    expect((fake.tasks[0].media as { subtitles?: unknown }).subtitles).toEqual(expected);
  }
});

test("播放源自己换地址：resolve 的选集能匹配、播放与下载，不经过网页解析；链接过期后由它再换一次", async () => {
  let links = 0;
  const fake = fakeDownloads();
  const app = await openApp({
    storage: subscribed(DISK_PLUGIN, { "ntv.instances.v1": JSON.stringify([{ id: "d", plugin: "disk", name: "网盘", config: {} }]) }, "https://ext.example/disk.js"),
    modules: { "ntv-player": fake.module },
    network: {
      ...DOUBAN_NETWORK,
      "POST https://api.disk.example/link": () => {
        links += 1;
        return { body: { link: `https://cdn.disk.example/1.mkv?sign=${links}` } };
      },
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("网盘 · 正片");
  await app.waitUntil(() => links === 1);
  expect(app.count("重试")).toBe(0);
  await app.press("role:button[下载]");
  await app.press("label:下载正片");
  await app.waitUntil(() => fake.tasks.length === 1);
  const task = fake.tasks[0];
  expect(task.media).toMatchObject({ url: `https://cdn.disk.example/1.mkv?sign=${links}`, key: "fid:1", connections: 4, renewable: true, headers: { Cookie: "s=1" } });
  const before = links;
  fake.expire(task.id);
  await app.waitUntil(() => fake.renewed.length === 1, { timeout: 8000 });
  expect(links).toBe(before + 1);
  expect(fake.renewed[0].url).toBe(`https://cdn.disk.example/1.mkv?sign=${links}`);
});

test("播放源自己换地址：直链写了过期时间的，下载在到期前就换好新地址，30 秒内不反复换", async () => {
  let links = 0;
  const fake = fakeDownloads();
  const app = await openApp({
    storage: subscribed(diskPlugin(10_000), { "ntv.instances.v1": JSON.stringify([{ id: "d", plugin: "disk", name: "网盘", config: {} }]) }, "https://ext.example/disk.js"),
    modules: { "ntv-player": fake.module },
    network: {
      ...DOUBAN_NETWORK,
      "POST https://api.disk.example/link": () => {
        links += 1;
        return { body: { link: `https://cdn.disk.example/1.mkv?sign=${links}` } };
      },
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("网盘 · 正片");
  await app.press("role:button[下载]");
  await app.press("label:下载正片");
  await app.waitUntil(() => fake.tasks.length === 1);
  expect(fake.tasks[0].media.expiresAt ?? 0).toBeGreaterThan(Date.now());
  // No expiry mark: polling sees the near expiry and renews by itself
  await app.waitUntil(() => fake.renewed.length === 1, { timeout: 8000 });
  expect(fake.renewed[0].url).toBe(`https://cdn.disk.example/1.mkv?sign=${links}`);
  expect(fake.renewed[0].expiresAt ?? 0).toBeGreaterThan(Date.now());
  // The new URL still expires in under a minute but is not renewed again within 30 seconds
  await new Promise((r) => setTimeout(r, 3000));
  expect(fake.renewed.length).toBe(1);
});

test("网页解析：解析出的地址能续期，下载的链接过期后用原选集再解析一次，新地址交回原生下载", async () => {
  let parsed = 0;
  const fake = fakeDownloads();
  const app = await openApp({
    storage: subscribed(RESOLVER_PLUGIN, cmsInstances(["a", "甲站", SITE_A]), RESOLVER_URL),
    modules: { "ntv-player": fake.module },
    network: {
      ...DOUBAN_NETWORK,
      [`${SITE_A}*`]: sharedOnly(),
      "POST https://api.share.example/parse": () => {
        parsed += 1;
        return { body: { m3u8: `https://cdn.share.example/1/v${parsed}.mkv` } };
      },
    },
  });
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("甲站 · 第01集");
  await app.press("role:button[下载]");
  await app.waitFor("label:下载第01集");
  await app.press("label:下载第01集");
  await app.waitUntil(() => fake.tasks.length === 1);
  const task = fake.tasks[0];
  // The file identity is the original episode URL (a signed direct link differing every time) and the resolved one is renewable
  expect(task.media).toMatchObject({ key: "https://v.share.example/share/1", renewable: true, connections: 1 });
  expect(task.media.headers).toEqual({ Referer: "https://v.share.example/" });
  const before = parsed;
  fake.expire(task.id);
  await app.waitUntil(() => fake.renewed.length === 1, { timeout: 8000 });
  expect(parsed).toBe(before + 1);
  expect(fake.renewed[0]).toEqual({ id: task.id, url: `https://cdn.share.example/1/v${parsed}.mkv`, headers: { Referer: "https://v.share.example/" }, expiresAt: null });
});

test("网页解析：在我的 → 网页解析停用后，网页播放页线路又不能播", async () => {
  const app = await openApp({
    storage: subscribed(RESOLVER_PLUGIN, cmsInstances(["a", "甲站", SITE_A]), RESOLVER_URL),
    network: { ...DOUBAN_NETWORK, [`${SITE_A}*`]: sharedOnly() },
  });
  await app.press("role:tab[我的]");
  await app.press("网页解析");
  await app.waitFor("*.share.example");
  await app.waitFor("label:启用示例解析");
  await app.press("label:启用示例解析");
  await app.back();
  await app.waitFor("已启用 0 个 · 共 1 个");
  await app.press("role:tab[首页]");
  await app.waitFor("label:肖申克的救赎");
  await app.press("label:肖申克的救赎");
  await app.press("role:button[播放]");
  await app.waitFor("没有找到匹配的播放源");
});

test("主题：在我的 → 主题选用内置的液态玻璃，插件列表标为使用中，可恢复默认", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  await app.press("role:tab[我的]");
  await app.waitFor("默认");
  await app.press("主题");
  await app.press("液态玻璃");
  await app.back();
  await app.waitFor("液态玻璃");
  await app.press("插件");
  await app.waitFor("使用中");
  await app.back();
  await app.press("主题");
  await app.press("默认");
  await app.back();
  await app.waitFor("默认");
});

test("主题：浅色主题（浅色色板、圆角、按选项换强调色）能套用", async () => {
  const light = [
    "// ==NTVPlugin==",
    "// @id light",
    "// @name 浅色",
    "// @version 1",
    "// @api 2",
    "// @provides theme",
    "// @setting ACCENT select 强调色",
    "// @option ACCENT blue 蓝",
    "// @option ACCENT orange 橙",
    "// ==/NTVPlugin==",
    'export const theme = { get() { return { appearance: "light", colors: { highlight: config.ACCENT === "orange" ? "#ff9500" : "#007aff" }, shape: { radius: 18, artworkRadius: 14 } }; } };',
  ].join("\n");
  const app = await openApp({ storage: subscribed(light, {}, "https://ext.example/light.js"), network: DOUBAN_NETWORK });
  await app.press("role:tab[我的]");
  await app.press("主题");
  await app.press("浅色");
  await app.back();
  // It is recorded only after applying successfully: nsh can read the whole light palette
  await app.waitFor("浅色");
  // The options are changed on the plugin page and reapplied once saved
  await app.press("插件");
  await app.press("浅色");
  await app.waitFor("label:强调色");
  await app.press("label:强调色");
  await app.press("橙");
  await app.press("role:button[保存]");
  await app.waitFor("已保存");
});

test("主题：插件给出的主题出错时不选用，并说明原因", async () => {
  const broken = [
    "// ==NTVPlugin==",
    "// @id broken-theme",
    "// @name 坏主题",
    "// @version 1",
    "// @api 2",
    "// @provides theme",
    "// ==/NTVPlugin==",
    'export const theme = { get() { throw new Error("颜色表丢了"); } };',
  ].join("\n");
  const app = await openApp({ storage: subscribed(broken, {}, "https://ext.example/theme.js"), network: DOUBAN_NETWORK });
  await app.press("role:tab[我的]");
  await app.press("主题");
  await app.press("坏主题");
  await app.waitFor("主题套用失败：插件的 theme.get 出错：颜色表丢了");
  await app.back();
  await app.waitFor("默认");
});

test("插件仓库：添加仓库地址后列出其中的插件，逐个添加，已装的标出；仓库出现在插件页", async () => {
  const INDEX_URL = "https://ext.example/index.json";
  const app = await openApp({
    network: {
      ...DOUBAN_NETWORK,
      [INDEX_URL]: {
        body: {
          ntvPluginIndex: 2,
          name: "示例仓库",
          description: "测试用的插件仓库",
          plugins: [
            { url: "demo.js", name: "示例来源", provides: ["catalog"], description: "一个媒体库插件" },
            { url: "drive.js", name: "示例网盘", provides: ["source"] },
          ],
        },
      },
      [PLUGIN_URL]: { body: demoPlugin(1) },
      [DRIVE_URL]: { body: DRIVE_PLUGIN },
    },
  });
  app.onDialog((d) => (d.title === "添加「示例来源」？" ? "添加" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("role:button[添加插件]");
  await app.type("label:插件地址或脚本", INDEX_URL);
  await app.press("role:button[下载并添加]");
  await app.waitFor("测试用的插件仓库");
  await app.waitFor("2 个");
  await app.waitFor("媒体库 · 一个媒体库插件");
  // Filtering by capability
  await app.press("role:button[播放源]");
  await app.waitFor("1 个");
  expect(app.count("示例来源")).toBe(0);
  await app.press("role:button[全部]");
  await app.press("role:button[添加示例来源]");
  await app.waitFor("已安装");
  expect(app.dialogs()[0].message).toContain("提供：媒体库");
  // The other one is not installed yet
  expect(app.count("role:button[添加示例网盘]")).toBe(1);
  await app.back();
  await app.waitFor("插件仓库");
  await app.waitFor("示例仓库");
  await app.waitFor("媒体库 · 订阅 · 版本 1");
});

test("插件仓库：删除仓库不影响已装的插件", async () => {
  const INDEX_URL = "https://ext.example/index.json";
  const app = await openApp({
    storage: subscribed(demoPlugin(1), {
      "ntv.plugin-indexes.v1": JSON.stringify([{ url: INDEX_URL, name: "示例仓库", addedAt: 1 }]),
    }),
    network: {
      ...DOUBAN_NETWORK,
      [INDEX_URL]: { body: { ntvPluginIndex: 2, name: "示例仓库", plugins: [{ url: "demo.js", name: "示例来源", provides: ["catalog"] }] } },
      [PLUGIN_URL]: { body: demoPlugin(1) },
    },
  });
  app.onDialog((d) => (d.title === "删除仓库「示例仓库」？" ? "删除" : null));
  await app.press("role:tab[我的]");
  await app.press("插件");
  await app.press("示例仓库");
  await app.waitFor("已安装");
  await app.press("role:button[删除仓库]");
  await app.waitFor("媒体库 · 订阅 · 版本 1");
  expect(app.count("插件仓库")).toBe(0);
});

test("插件页按功能筛选：一个插件一行，副标题写提供的功能、来源与播放源数量；一体插件在每个对应的筛选里都出现", async () => {
  const allInOne = demoPlugin(1)
    .replace("// @provides catalog", "// @provides catalog theme")
    .replace('  detail(id) { return null; },', '  detail(id) { return null; },\n};\nexport const theme = {\n  get() { return {}; },');
  const app = await openApp({
    storage: { ...cmsInstances(["a", "甲站", SITE_A]), ...subscribed(allInOne) },
    network: DOUBAN_NETWORK,
  });
  await app.press("role:tab[我的]");
  await app.press("插件");
  // Without a web resolver plugin there is no such filter
  for (const chip of ["全部", "媒体库", "播放源", "主题"]) await app.waitFor(`role:button[${chip}]`);
  expect(app.count("role:button[网页解析]")).toBe(0);
  await app.waitFor("播放源 · 内置 · 1 个播放源");
  await app.waitFor("媒体库、主题 · 订阅 · 版本 1");
  await app.press("role:button[主题]");
  await app.waitFor("示例来源");
  await app.waitFor("液态玻璃");
  expect(app.count("豆瓣")).toBe(0);
  await app.press("role:button[媒体库]");
  await app.waitFor("示例来源");
  await app.waitFor("豆瓣");
  expect(app.count("液态玻璃")).toBe(0);
});
