# NTV 插件开发指南

NTV 本身只是一个框架：导航、播放器、播放历史与收藏、设计系统、插件运行时。**首页榜单与影视资料、播放源、网页播放页的解析、界面主题都由插件提供**。内置的豆瓣、TMDB（媒体库）、苹果 CMS、WebDAV、SMB 共享（播放源）、液态玻璃（主题）也是插件，和第三方插件遵守同一份约定。

插件是**一个 JavaScript 文件**（ES 模块），开头一段声明块（清单），后面按扩展点导出对象（`export const catalog = { ... }`），对象里是这个扩展点的函数。用户在应用里填插件的地址订阅它，不用改应用、不用重新打包。

## 目录

| 文档 | 内容 |
|---|---|
| 本页 | 插件是什么、能做什么、十分钟写出第一个插件 |
| [清单](manifest.md) | 声明块的每个字段、校验规则、配置项 |
| [宿主能力](host-api.md) | 沙箱里能用的全局对象：`http`、`util`、`html`、`crypto`、`storage`、`cache`、`smb`、`media`、`console`、`config`；限制、取消与错误 |
| [类型定义](../../plugin-sdk/ntv-plugin.d.ts) | 全局对象与各扩展点返回值的 TypeScript 类型：编辑器补全与检查 |
| [媒体库 `catalog`](catalog.md) | 首页榜单、影视详情、搜索；首页怎么排 |
| [播放源 `source`](source.md) | 播放源实例、按片名匹配、线路与选集、播放请求头、外挂字幕；网盘、WebDAV、SMB 与片库 |
| [网页解析 `resolver`](resolver.md) | 把网页播放页换成媒体地址 |
| [主题 `theme`](theme.md) | 颜色与玻璃材质（毛玻璃、液态玻璃着色器） |
| [扫码登录 `@login`](login.md) | “扫码登录”：二维码、查询结果，登录得到的凭据写进配置项；插件级（插件页）或实例级（每个播放源各登各的） |
| [发布、订阅与更新](publishing.md) | 托管插件文件、版本与权限确认、插件仓库（索引） |
| [调试与测试](debugging.md) | 在电脑上用命令行跑插件、在真机上试、看日志、写自动测试、常见错误 |
| [插件 SDK（`ntvp`）](sdk.md) | 用 TypeScript 多文件写插件，打包成一个插件文件；脚手架、检查、在真沙箱里对照录制响应跑测试、给设备用的开发服务、插件仓库索引 |
| [`examples/quark/src/index.js`](../../plugin-sdk/examples/quark/src/index.js) | 示例插件：夸克网盘（扫码登录、播放源自己换签名直链、4 条连接分段并发、直链到期前自动换新、转码清晰度线路、片库、外挂字幕），有自动测试跑着。其余扩展点的真实例子是内置插件（见文末“相关代码”） |

## 插件能做什么

一个插件提供一个或几个**扩展点**（清单的 `@provides`）：

| 扩展点 | 插件导出 | 框架用它做什么 | 内置的 |
|---|---|---|---|
| `catalog` 媒体库 | `catalog.home`、`list`、`detail`、`search`，可选 `related` | 首页（用户选一个“首页来源”）与详情页正文的区块、榜单页、搜索 | 豆瓣、TMDB |
| `source` 播放源 | `source.search`、`detail`，可选 `validate`、`resolve`、`browse` | 点“播放”时按片名在所有播放源中找同名影片，列出线路与选集；导出 `browse` 的能加进片库 | 苹果 CMS、WebDAV、SMB 共享 |
| `resolver` 网页解析 | `resolver.resolve` | 选集不是媒体地址（网页播放页等）时，播放前换成媒体地址与请求头 | — |
| `theme` 主题 | `theme.get` | 改颜色 token 与浮层控件背后的玻璃材质 | 液态玻璃 |

插件级配置项（`@setting`）的测试连接是顶层导出的 `validate()`（可选）。一个插件可以同时提供几个扩展点，每个扩展点一个导出对象，同名函数互不冲突（见[清单](manifest.md#字段)）。

插件**不能**画自己的界面：界面全部由框架用自己的组件画，插件给的是数据（首页与详情页由哪些区块组成、每块用哪种排布，主题颜色与着色器这类描述）。这样外观统一，插件也碰不到界面以外的东西。

插件能用的只有宿主提供的几个全局对象（见[宿主能力](host-api.md)）：联网（只能访问清单声明的域名）、工具函数、插件自己的存储、日志、用户填写的配置项。没有文件系统、没有其他插件的数据。

## 十分钟写出第一个插件

### 1. 写文件

新建 `hello.js`：

```js
// ==NTVPlugin==
// @id          hello-catalog
// @name        你好媒体库
// @version     1
// @api         2
// @provides    catalog
// @description 最小的媒体库插件
// ==/NTVPlugin==

const MOVIES = [
  { id: "movie/1", kind: "movie", title: "肖申克的救赎", year: "1994", rating: 9.7 },
  { id: "movie/2", kind: "movie", title: "霸王别姬", year: "1993", rating: 9.6 },
];

export const catalog = {
  home() {
    return [
      { id: "hot", title: "热门", layout: "hero", list: "hot" },
      { id: "all", title: "全部", layout: "posters", list: "all" },
    ];
  },
  list(id, page) {
    return { items: page === 1 ? MOVIES : [], hasMore: false };
  },
  detail(id) {
    return MOVIES.find((m) => m.id === id) ?? null;
  },
  search(keyword, page) {
    return { items: MOVIES.filter((m) => m.title.includes(keyword)), hasMore: false };
  },
};
```

要点：

- 声明块必须全是 `//` 注释行，从 `// ==NTVPlugin==` 到 `// ==/NTVPlugin==`；`@id`、`@name`、`@version`、`@api`、`@provides` 必填；
- 扩展点的函数放在与扩展点同名的导出对象里（这里是 `catalog`），可以是同步的，也可以是 `async`；参数与返回值都是 JSON 能表示的值；
- 返回值由宿主整理：缺 `id` / `title` 的条目单独丢掉，不影响同页其他条目。

**编辑器补全与检查**（可选，推荐）：把 [ntv-plugin.d.ts](../../plugin-sdk/ntv-plugin.d.ts) 放在插件旁边，文件开头（声明块之后）写两行，再给导出对象标上类型：

```js
// @ts-check
/// <reference path="./ntv-plugin.d.ts" />

/** @type {NTV.Catalog} */
export const catalog = { home, list, detail, search };
```

VS Code 等编辑器就会补全 `http`、`util`、`html` 的参数，并指出写错的字段（`titel`）、放错位置的参数、可能为 `null` 的值。这两行都是注释，不影响插件运行。TypeScript 7 默认是严格模式，JS 里没标类型的参数会报“implicitly has an 'any' type”：在插件目录放一个 `jsconfig.json` 写 `{ "compilerOptions": { "strict": false, "strictNullChecks": true, "checkJs": true, "lib": ["ES2023"], "types": [] } }` 即可（`lib` 不含 DOM：沙箱里没有 `fetch`、`document`）。

### 2. 在手机上试

把文件放进一个目录，在电脑上起一个静态服务器，用 adb 把端口转到手机：

```sh
python -m http.server 8092 --bind 127.0.0.1
adb reverse tcp:8092 tcp:8092
```

应用里「我的 → 插件 → 添加插件」，填 `http://127.0.0.1:8092/hello.js`，确认后回到「我的 → 首页来源」选它。回到首页就能看到“热门”“全部”两排。

改了文件后把 `@version` 加 1，在插件页点「检查更新」即可换成新版本。

### 3. 联网

真实的插件要请求接口。先在清单里声明要访问的域名，再用 `http.get`：

```js
// @hosts api.example.com

async function list(id, page) {
  const data = JSON.parse(await http.get(`https://api.example.com/list/${id}?page=${page}`));
  return { items: data.items.map(toMedia), hasMore: data.page < data.pages };
}

export const catalog = { home, list, detail, search };
```

不在 `@hosts` 里的域名一律拒绝（重定向的每一跳也查）。需要 API key 的，用 `@setting` 声明，让用户在应用里填写，脚本从 `config` 读，**不要把密钥写进插件文件**：

```js
// @setting API_KEY secret API 密钥

const headers = () => ({ Authorization: `Bearer ${config.API_KEY}` });
```

### 4. 发布

把文件放到任意 http(s) 能访问的地方（GitHub 仓库、对象存储、自己的服务器），把地址发给用户即可。发新版本时增大 `@version`；新增可访问的域名会让用户再确认一次。也可以做一个[插件仓库](publishing.md#插件仓库索引)，一个地址列出你的全部插件。

## 设计约定

- **无状态**：每次调用都在新的环境里执行，模块顶层每次都会重跑，顶层变量不会在两次调用之间保留。要跨调用保留的数据（登录状态、令牌、目录缓存）放进 [`storage`](host-api.md#storage插件存储)。顶层只放常量与函数定义，别在顶层发请求。
- **两种语言的错误**：应用显示英文或中文，所以出错时 `throw new Error(i18n.pick({ en: "Reason", zh: "原因" }))`，消息会原样显示给用户（前面加上“插件的 catalog.list 出错：”）。
- **宽进严出**：宿主会整理你的返回值（去空白、补缺省、丢无效条目），但插件尽量给干净、完整的数据：片名用中文（要拿去和播放源比对），年份单独给。
- **版本**：`@api` 是插件 API 的版本（目前 `2`），必须与应用的相同：插件的更新时提示更新应用，更旧时提示更新插件。

## 相关代码

| 位置 | 内容 |
|---|---|
| `ext/ntv-native/src/domain/plugin.rs` | 清单解析与校验 |
| `ext/ntv-native/src/infrastructure/script/` | 沙箱运行时（QuickJS）与宿主能力 |
| `ext/ntv-native/src/domain/{media,source,resolve,theme}.rs` | 各扩展点返回值的格式与整理规则 |
| `ext/ntv-native/plugins/` | 内置插件，也是各扩展点的真实例子：`douban.js`、`tmdb.js`（媒体库：首页与详情页区块、相关推荐、多季）、`maccms.js`（播放源：GBK、XML、大整数 id、接口回退、播放串容错）、`webdav.js`、`smb.js`（存储类播放源：认片与配字幕交给 `media.classify`、片库 `browse`、认证头）、`liquid-glass.js`（主题：WGSL 着色器） |
| `plugin-sdk/examples/quark/src/index.js` | 示例插件：网盘（私有接口、扫码登录、`source.resolve` 换签名直链、转码线路） |
