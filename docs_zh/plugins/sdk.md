# 插件 SDK（`ntvp`）

插件是一个 JavaScript 文件，用户在应用里填地址订阅它，最小的插件手写即可（见[开发指南](README.md)）。SDK 面向其余情况：用 **TypeScript、多个文件**写复杂插件，在别人装上之前把它检查好、测好，然后发布。它在 [`plugin-sdk/`](../../plugin-sdk)，命令叫 `ntvp`。

这里不改变"插件是什么"。`ntvp build` 把工程打包成应用本来就能运行的那种单文件；清单规则、沙箱、返回值归一化都属于宿主（`ext/ntv-native`），SDK 调用宿主，而不是另写一套。插件照样可以完全不用 SDK，就写一个 `.js`。

## 它给你什么

| 命令 | 做什么 |
|---|---|
| `ntvp new <名称>` | 按模板建一个 TypeScript 工程（`--capability catalog\|source\|resolver\|theme`） |
| `ntvp build [目标]` | 把工程打包成一个插件文件（`dist/<id>.js`），保留声明块，可指定 `@version` |
| `ntvp check [目标]` | 类型检查（tsc）、校验清单、把清单和代码对照检查、检查体积——不运行插件 |
| `ntvp run [目标] <调用> [参数]` | 在真沙箱里跑一次调用，打印宿主归一化后的结果 |
| `ntvp record [目标] <调用> [参数]` | 同上，并把响应存进 `fixtures/`，供离线运行和测试用 |
| `ntvp test [目标]` | 先构建、检查，再在真沙箱里跑工程自己的测试 |
| `ntvp dev [目标]` | 改动即重新构建、递增 `@version`、起服务并自动 `adb reverse` |
| `ntvp publish [目标]` | 发布前检查清单，以及生成/刷新插件仓库 `index.json` |

## 环境要求

- **Node 22+ 或 Bun**。SDK 只用标准 API，两者都能跑；`ntvp test` 会按启动它的运行时自动选 `node --test` 或 `bun test`。
- **引擎**，只有 `run`、`record`、`test` 需要（`new`、`build`、`check`、`publish` 不需要）。它就是宿主的命令行插件运行器（`ntv-plugin`，`ext/ntv-native` 的 `cli` feature）。查找顺序：`NTV_ENGINE`（二进制路径）；在 NTV 仓库里则用 cargo 构建；否则用随 SDK 一起装上的平台包 `ntv-plugin-<平台>`（Linux、macOS、Windows 的 x64，以及 Linux、macOS 的 arm64）。这些包写在 `optionalDependencies` 里，npm 只装匹配本机的那一个、其余跳过，和 esbuild、biome 分发二进制的做法一样——通过 npm 安装的用户既不需要 Rust 也不需要设 `NTV_ENGINE`，注册表镜像也无需任何配置就生效。Windows 的包名是 `ntv-plugin-windows-x64` 而不是 `ntv-plugin-win32-x64`：npm 的反垃圾规则不接受新包名以 `win32` 结尾。npm 对取不到的可选依赖是跳过而不是让安装失败，所以刚发布完的几分钟内安装（注册表还没同步）可能漏装引擎包，`ntvp run` 和 `ntvp test` 会提示未安装，重新安装一次即可。`build` 和 `check` 完全不需要引擎，有 Node 或 Bun 就能跑。

## 用 TypeScript 写插件

```sh
# SDK 发布到 npm 之后：
#   npx ntv-plugin-sdk new my-site --capability source
# 在那之前，从 NTV 仓库的克隆里用：
cd plugin-sdk && npm install        # 在 SDK 里装一次（或 bun install）
node bin/ntvp.mjs new my-site --capability source --sdk .

cd my-site
npm install                         # 或 bun install
npm run check
npm test
```

`ntvp new` 生成的工程结构：

```
my-site/
  src/index.ts        声明块和导出的扩展点
  src/…               更多模块，由 index.ts import（最终打成一个文件）
  test/*.test.mjs     通过测试夹具跑的测试，离线读 fixtures/
  fixtures/           录制下来的 API 响应（index.json 把每个 URL 映射到文件）
  package.json        build / check / test / dev 脚本
  tsconfig.json       ES2023，不带 DOM 和 Node，宿主全局对象带类型
```

声明块仍写在 `src/index.ts` 开头；扩展点从这里导出，类型来自 [`ntv-plugin.d.ts`](../../plugin-sdk/ntv-plugin.d.ts)：

```ts
// ==NTVPlugin==
// @id my-site
// @name 我的站点
// @version 1
// @api 2
// @provides catalog
// @hosts api.example.com
// ==/NTVPlugin==
import { fetchList } from "./api.js";

export const catalog: NTV.Catalog = {
  home() { return [{ id: "hot", title: "热门", layout: "hero", list: "hot" }]; },
  async list(id, page) { return await fetchList(id, page); },
  // …
};
```

### TypeScript、打包与沙箱

- **只出一个文件**。`ntvp build` 用 esbuild 把所有 import 打成一个 ES 模块，就是应用订阅的那个文件。外部依赖也会打进去，所以产物不会再 import 任何东西（残留的 `import` 直接报构建错误：沙箱加载不了第二个模块）。
- **没有 Node，也没有浏览器**。沙箱是 QuickJS：ES2023，只有宿主的全局对象（`http`、`util`、`html`、`crypto`、`storage`、`cache`、`i18n`、`media`、`console`、`config`）。`tsconfig.json` 的 `lib` 只有 `ES2023`、不含 `"dom"`，所以 `fetch`、`document`、`node:` 模块都是类型错误；真 import 一个 Node 模块会让构建失败，并提示改用宿主全局对象。
- **构建只去类型，不做类型检查**。`ntvp build` 只剥掉类型；真正的类型检查是 `ntvp check` 里的 `tsc --noEmit`。`ntvp test` 和 `ntvp publish` 会先检查。
- **声明块是数据，不是代码**。它从入口文件里读出来，按宿主自己的规则校验，再作为产物的头几行写回去（esbuild 会丢掉普通注释）。`@version` 可以在构建时替换（`--version`，而 `ntvp dev` 每次重建都会递增它）。
- **报错栈能映射回源码**。`ntvp build` 只写出插件文件，旁边不留 sourcemap。`ntvp test` 和 `ntvp run` 会在临时目录里带着 sourcemap 构建，把沙箱报错的调用栈映射回你的 `.ts` 行号。

## 检查

`ntvp check` 把应用将来会挑的问题提前报出来，在任何人安装之前：

1. **types**——对工程跑 `tsc --noEmit`（单个 `.js` 文件且没有 tsconfig 时跳过）；
2. **manifest**——按宿主自己的规则校验声明块（和应用用的是同一套规则，为离线使用做了一份镜像，并由一致性测试保证不漂移）；
3. **lint**——把清单和代码对照：代码里请求了但 `@hosts` 没声明的域名、`@hosts` 声明了却没人用的域名、`@provides` 和导出对象不一致、扩展点缺了宿主要调用的函数、声明了 `@login` 却没有 `login.start` / `login.poll`；
4. **size**——产物体积对照应用接受的 512 KB。

错误会让命令失败；警告不会，除非加 `--strict`。

## 测试

插件是"给参数、拿 JSON"，很适合离线测试。测试通过测试夹具跑在**真沙箱**里，所以断言的就是应用拿到的那份数据——宿主归一化后的结果，不是 mock——而响应来自录制好的 fixture，所以不需要网络。

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "ntv-plugin-sdk/harness";

const site = await plugin({ offline: true, fixtures: "fixtures/index.json", config: { api: "https://x/" } });

test("搜索能找到这部片子", async () => {
  const page = await site.call("source.search", ["霸王别姬"]);
  assert.equal(page.items[0].title, "霸王别姬");
});

test("没填配置项时会说清去哪里填", async () => {
  const r = await site.tryCall("source.search", ["x"], { config: {} });
  assert.equal(r.ok, false);
  assert.match(r.error, /API 地址/);
});
```

`plugin(options)` 构建工程一次，返回一个句柄：`call(name, args, overrides)` 跑一次调用并返回归一化结果（失败时抛出应用会显示的那句原因），`tryCall(...)` 返回 `{ ok, value }` 或 `{ ok, error }`，便于对失败做断言。两者都带 `log`——插件的 `console` 输出和每个请求——其中报错的调用栈已映射回源码（`call` 失败时抛出的 `Error` 也带着它）。给 `plugin()` 的选项（`config`、`fixtures`、`offline`、`storage`、`language`）作用于每次调用，调用的第三个参数可以为这一次覆盖它们。`config` 里清单没声明的名称会被拒绝（应用只会把声明过的配置项交给插件，所以测试里拼错的名字本来只会悄无声息地不起作用）。`node:test` 这套 API `node --test` 和 `bun test` 都认。

### Fixture

真实响应录一次，之后永远离线跑：

```sh
ntvp record source.search 霸王别姬 --config api=https://site.example/api.php/provide/vod/
```

这会用真实网络跑一次调用，把它的响应存进 `fixtures/`，并写出 `fixtures/index.json`。之后 `ntvp run ... --offline --fixtures fixtures/index.json`，以及测试夹具的 `{ offline: true, fixtures: "fixtures/index.json" }`，就都从这些文件作答，任何没录到的请求都会失败。再 `record` 一次是往这套里追加。

```json
{
  "https://api.example.com/list?page=1": "001-api.example.com.json",
  "https://api.example.com/item/9": { "status": 404, "file": "002-api.example.com.json" },
  "http://api.example.com/old": { "status": 301, "location": "https://api.example.com/new" }
}
```

200 只写文件名，手写时也这样写；其他状态会写明状态码。重定向保留目标地址，离线运行时会像应用一样逐跳跟随；404 这类错误保留状态码和响应体，给那些本来就要根据它继续处理的插件用。再跑一次结果可能不同的不录——服务器错误、超时、限流——免得被固化进测试（日志里会说明跳过了什么、为什么）；同一个 URL 先录到错误、后来拿到成功响应时，成功的会替换掉错误。还剩两个限制，源于夹具是「某个确切 URL 的响应」：URL 每次都变的请求（带时间戳、随机 request id）永远找不到自己的文件；除了重定向的目标地址，响应头一概不存——`Set-Cookie` 是会话凭据，不能随样本提交进仓库——所以读 cookie 的步骤没法回放。这些就在线跑，或者像 SDK 自己的测试那样，在测试里起一个本地服务器。

扫码登录（`@login`）也这样跑：先 `login.start`，再用它给出的 session 调 `login.poll`，每次轮询返回状态，完成后返回要保存的配置项：`site.call("login.poll", [session])`。

## 两种语言

应用显示英文或简体中文，插件也跟着说。文案分三处，SDK 三处都管：

| 位置 | 写法 | 谁来检查 |
|---|---|---|
| 应用**为插件**显示的文案（名称、说明、配置项标题与选项） | 清单里的 `@name:en`、`@description:en`、`@setting:en`、`@field:en`、`@option:en` 行（[清单](manifest.md#其他语言nameen-等)） | `ntvp check` 按它声明的每种语言各解析一次并列出（`✓ languages en`）；标题指向不存在的配置项是错误 |
| 插件**自己**显示的文案（区块标题、线路名） | `i18n.pick({ en: "Trending", zh: "热门" })`，或 `i18n.language` | 你的测试，用 `language` |
| 用户看到的失败原因 | `throw new Error(i18n.pick({ en: …, zh: … }))` | 你的测试，用 `language` |

一次调用运行在发起它的页面的语言里，所以测试夹具接受按调用（或全局）给的 `language`，和应用一致；宿主自己的报错文案也跟着变：

```ts
const titles = async (language) => (await site.call("catalog.home", [], { language })).map((s) => s.title);
assert.deepEqual(await titles("en"), ["Trending", "Movies"]);
assert.deepEqual(await titles("zh"), ["热门", "电影"]);
```

`catalog` 模板自带这个测试；命令行下用 `ntvp run … --language zh` 可以按语言跑一次调用。只写一种语言的文案在哪里都不算错——`i18n.pick` 会先回退到英文、再回退到第一个文案——所以漏翻译只能靠每种语言各写一个测试来抓。

## 在设备上开发

```sh
ntvp dev
```

改动即重新构建，每次递增 `@version`，在 `http://127.0.0.1:8092/<id>.js` 提供插件，并执行 `adb reverse` 让手机或模拟器能访问。在应用里把这个地址加一次（我的 → 插件 → 添加插件），之后每次保存，在插件页点"检查更新"就能拉到。（这和手动粘贴新版本脚本是同一个循环，只是自动化了，见[调试](debugging.md)。）它只监听回环地址——`adb reverse` 只需要这个——所以你所在网络里的其他设备拿不到这个插件；8092 被占用时用 `--port` 换一个端口。

## 发布

插件就是一个通过 http(s) 提供的文件——GitHub 仓库、对象存储、你自己的服务器——所以发布就是把构建出的 `dist/<id>.js` 传上去。`ntvp publish` 会跑完检查，然后打印应用将来会问用户的那段话（名称、版本、提供的能力、可访问的域名）和发布前检查清单。每次发布都要提高 `@version`；新增域名会让用户再确认一次。

多个插件放在一个地址下时，把它们构建到同一个目录，再生成[插件仓库索引](publishing.md#插件仓库索引)：

```sh
ntvp publish --index dist        # 按目录里的插件文件写出 dist/index.json
```

它按每个插件自己的清单填条目——名称、能力、说明，以及那份清单带的每种语言的文案——同时保留你手写的字段（自己写的 `name:en`、指向别处的 URL），所以索引不会和插件脱节。`--name` 和 `--description` 设置仓库自身的名称与说明，设过就一直保留。目录里有不是插件的 `.js` 文件，或者 `index.json` 不是合法 JSON 时，命令会停下来报错，而不是覆盖掉它。把 `index.json` 和这些文件放同一个目录提供；用户添加索引的地址。

## 发布 SDK 本身

仅供本仓库的维护者参考。SDK 和它的引擎是同一次发布，版本不能分开：引擎里带着 SDK 镜像的清单规则和插件 API，所以发布时把引擎包钉在 SDK 自己的版本上。它们在发布那一刻才作为 `optionalDependencies` 加进去（[`tools/platform-package.mjs`](../../plugin-sdk/tools/platform-package.mjs) `--dependencies`），从不提交：`package-lock.json` 锁不住还没发布的包，而 `npm ci` 不接受 `package.json` 里列了、lock 里却没有的依赖。

1. 提高 `plugin-sdk/package.json` 的 `version`（插件 API 本身变了时连 `ntvApi` 一起改），并把夸克示例对 `ntv-plugin-sdk` 的依赖改成同一个版本（`examples/quark/package.json`；有测试保证两者一致）；
2. 可选的前置步骤，首次发布或改过 workflow 时值得做：在 Actions 页面对分支手动运行 **Plugin SDK**。它为每个平台构建引擎并在其上跑测试，但不发布任何东西，所以某个平台坏了会在花掉一个版本号之前暴露出来；
3. 打 tag `sdk-v<版本>` 并推送。[`.github/workflows/sdk.yml`](../../.github/workflows/sdk.yml) 会核对 tag 与 `package.json`，为每个平台构建 `ntv-plugin` 并打成平台包（[`tools/platform-package.mjs`](../../plugin-sdk/tools/platform-package.mjs)），用刚构建的引擎跑 SDK 的测试，然后发布到 npm：先发引擎包，再发 `ntv-plugin-sdk`。

引擎包要先发，因为 SDK 的 `optionalDependencies` 指向那个确切的版本，必须在任何人安装 SDK 之前已经在注册表上。**不会往 Releases 页面发任何东西**：那个页面属于应用的 APK，在这里建 release 会抢走 README 引导用户点的“Latest”标记。

发布中途失败时，用 **Re-run failed jobs** 就能接着发完：版本已在注册表上的包会被跳过（[`.github/scripts/publish.sh`](../../.github/scripts/publish.sh)），因为 npm 永远不接受同一个版本发两次，unpublish 之后也不行。

发布用 [trusted publishing](https://docs.npmjs.com/trusted-publishers)（OIDC）认证，不需要长期 token，provenance 也会自动生成。每个包要在 npm 上配置一次 trusted publisher，填本仓库、workflow 文件名 `sdk.yml`、environment `npm`（什么时候配见下文）。

### 首次发布

trusted publisher 只能配在已存在的包上，所以一个包的首次发布改用 token 认证（[`.github/scripts/npm-auth.sh`](../../.github/scripts/npm-auth.sh) 按有哪个用哪个，两个都有时优先 token）：

1. 在 npm 上 **Access Tokens → Generate New Token**（granular）：勾选 **Bypass two-factor authentication**（workflow 无法应答 2FA 提示），Packages and scopes 选 **Read and write (publish and stage)**、范围 **All Packages**（包还不存在，没法逐个选），Organizations 选 **No access**，不填 IP 范围，有效期设短；
2. `gh secret set NPM_TOKEN --repo Ackites/NTV --env npm`；
3. 按上面的步骤打 tag 并推送。这一轮用 token 发布六个包，不带 provenance；
4. 发布完成后立刻删掉 secret 和 token（`gh secret delete NPM_TOKEN --repo Ackites/NTV --env npm`，以及 npm 上的那个 token）：它能不经 2FA 发布这个账号下的任何包，而之后已经没有地方需要它；
5. 在下一次发布前不久，给六个包各配一个 trusted publisher：**Ackites** / **NTV** / `sdk.yml` / environment `npm`，并且勾选允许 **npm publish**（2026 年 9 月 3 日之后创建的配置默认只允许 `npm stage publish`，而 workflow 是直接发布的）。trusted publisher 创建后两天内必须用上，否则过期，所以在发布当天创建，然后马上发布。这次发布会带 provenance；
6. 发布成功后，把每个包的 **Settings → Publishing access** 设为 **Require two-factor authentication and disallow tokens**，这是 npm 的推荐做法：从此只有这个 workflow、或登录并通过 2FA 的人才能发布它。

## 和其他部分的关系

- 类型定义 [`ntv-plugin.d.ts`](../../plugin-sdk/ntv-plugin.d.ts) 与宿主一起维护，SDK 工程和 [`tools/check-plugins.mjs`](../../tools/check-plugins.mjs)（检查内置插件和夸克示例）都依据它做类型检查。
- 内置插件（`ext/ntv-native/plugins/*.js`）是单文件，不是 SDK 工程：它们随应用一起编译，加一道构建收益不大。它们是各扩展点的真实范例，并且 lint 有测试保证对它们一个问题都不报。
- 引擎（`ntv-plugin`）及其选项见[调试](debugging.md)；`ntvp run` 和 `ntvp record` 只是它更友好的薄壳，读参数的规则也一样：能按 JSON 解析的就是那个 JSON（`2` 是数字），否则是文本，所以全是数字的文本要写成 JSON 字符串（`ntvp run source.search '"1988"'`）。给了目标时目标写在最前面，可以是工程目录或插件文件（`ntvp run plugin.js theme.get`）。测试夹具不受这条规则影响：它的参数原样以给定的 JavaScript 值交给插件。
