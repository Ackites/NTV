# 元数据扩展

媒体库（榜单、影视资料、搜索）的数据来自**元数据扩展**：一个 JavaScript ES 模块文件，在 Rust 里的 Boa 沙箱中执行。内置扩展在 `ext/ntv-native/extensions/`：豆瓣（默认，不用配置）与 TMDB（需要填写读访问令牌）。用户在「我的 → 资料来源」中选择首页用哪个，扩展的配置项也在那里填写；还可以按地址订阅第三方扩展（见下文「发布与订阅」），不用改应用。

播放源（苹果 CMS 资源站）不走扩展。

## 文件结构

```js
// ==NTVExtension==
// @id           douban
// @name         豆瓣
// @version      1
// @description  豆瓣电影与剧集榜单、影视资料与搜索
// @hosts        m.douban.com
// @imageReferer https://m.douban.com/
// ==/NTVExtension==

export function lists() { … }
export async function list(id, page) { … }
export async function detail(id) { … }
export async function search(keyword, page) { … }
```

### 清单

| 字段 | 必填 | 说明 |
|---|---|---|
| `@id` | 是 | 小写字母、数字、`-`、`_`、`.`；同 id 的扩展视为同一个 |
| `@name` | 是 | 显示名 |
| `@version` | 是 | 正整数，更新订阅时比较 |
| `@description` | 否 | 说明 |
| `@hosts` | 否 | 脚本可访问的域名（含子域名），空格分隔，可写多行；不写就不能联网 |
| `@imageReferer` | 否 | 加载扩展给出的图片时带的 Referer（豆瓣图片不带会返回 418） |
| `@env` | 否 | `@env 名称 说明`：需要用户在应用里填写的配置项（如 API key），名称为大写字母、数字、`_`，可写多行 |

声明块必须全是 `//` 注释行，前面可以有其他注释。不认识的字段会被忽略。

### 导出函数

都可以是同步或 `async`，参数与返回值是 JSON 能表示的值。

| 函数 | 返回 |
|---|---|
| `lists()` | `[{ id, title, group? }]`：榜单；`group` 如「热门」「排行榜」「分类」，首页按它分区 |
| `list(id, page)` | `{ items: Media[], hasMore }`，`page` 从 1 开始 |
| `detail(id)` | `MediaDetail`，没有这一条时 `null` |
| `search(keyword, page)` | `{ items: Media[], hasMore }` |

`Media`：

| 字段 | 说明 |
|---|---|
| `id` | 扩展内唯一，原样交回 `detail`；可以带类型前缀（豆瓣用 `movie/1292052`） |
| `kind` | `"movie"` 或 `"tv"`（剧集、综艺、动画都算 tv） |
| `title` | 片名 |
| `originalTitle`、`year`、`rating`（0～10）、`poster`（竖图）、`backdrop`（横图）、`logo`（透明底的片名 Logo，详情页有它时代替大字片名）、`subtitle`（卡片副标题）、`overview`（简介） | 可选 |

`MediaDetail` 是 `Media` 的字段再加：`genres`、`countries`（字符串数组）、`runtime`、`episodeCount`、`directors`、`cast`（`[{ name, role?, avatar? }]`）、`backdrops`（横版剧照）。

返回值由宿主整理：字符串去首尾空白，空串当作没有；`id`、`year` 写成数字也接受；评分不在 (0, 10] 的去掉；缺少 `id` / `title`、`kind` 不认识的条目**单独丢弃**，不影响同页其他条目。整体形状不对（比如 `list` 返回数组）会报错。

## 宿主提供的能力

只有一个全局对象：

```js
const text = await http.get(url, { Referer: "…", "User-Agent": "…" });
```

- 返回响应文本，自己 `JSON.parse`；
- 只能访问 `@hosts` 里的域名，只允许 http / https；重定向最多跟随 5 次，每一跳的目标也必须在 `@hosts` 内，否则抛错；
- 超时 15 秒；非 2xx 状态、网络错误都会抛出 `Error`，`message` 是中文原因（如「服务器返回 HTTP 404」），可以 `try/catch`；
- 没给 `User-Agent` 时用应用默认 UA。

片名要拿去资源站匹配播放源，应尽量给中文：TMDB 扩展在简体译名缺失时，从新加坡、台湾、香港的中文译名里补。

另有全局只读对象 `env`：用户填写的配置项，如 `env.TMDB_TOKEN`。只含清单 `@env` 声明过且用户填了的项，没填时是 `undefined`，脚本应给出中文提示或降级。

**密钥不进代码、不进安装包**：需要 key 的扩展一律用 `@env` 声明，由用户在应用里填写，值只存在设备本地。仓库里的 `keys/tmdb.token` 只供开发时手动填入测试设备，没有任何代码引用它。

除 `http.get` 与 `env` 外没有其他宿主能力：没有 `fetch`、定时器、文件。JavaScript 标准库（`JSON`、正则、`Promise.all`、`encodeURIComponent` 等）可用。单个循环的迭代次数和递归深度有上限，死循环会报错结束。

每次调用都新建一个环境：顶层变量不会在两次调用之间保留，不要依赖缓存。

## 发布与订阅

第三方扩展就是一个放在网上的 `.js` 文件，用户在「我的 → 资料来源 → 添加扩展」里填它的地址：

- 只接受 http(s) 地址；GitHub 的文件页面（`github.com/用户/仓库/blob/分支/路径`）会自动换成 `raw.githubusercontent.com` 的原始文件地址。
- 文件不超过 512 KB，下载超时 20 秒；清单无效时提示原因（同「清单」一节的校验）。
- `@id` 不能与内置扩展（`douban`、`tmdb`）或已订阅的扩展相同。
- 添加前弹窗列出名称、版本与 `@hosts`，用户确认后才保存。源码存在设备上（`ntv.subscriptions.v1`），离线也能用。

**更新**：应用启动后，距上次检查超过一天的订阅会重新下载同一地址：

| 远端版本 | 处理 |
|---|---|
| `@version` 不比已装的大 | 不更新 |
| `@id` 变了 | 不更新（地址上已是另一个扩展），手动检查时提示 |
| 版本更大，`@hosts` 没有新增域名 | 直接替换 |
| 版本更大，`@hosts` 新增了域名 | 不替换，列表标「有更新」；扩展页列出新增的域名，用户确认后才更新 |

所以发布新版本时**必须增大 `@version`**；新增可访问的域名会让用户多确认一次。扩展页也可以随时「检查更新」。

**删除**订阅会一并删除它的配置项；它是首页来源时退回豆瓣。播放历史、收藏里来自它的条目保留，打开时只显示已记下的片名与海报，仍可按片名匹配播放源。

## 测试

参考 `ext/ntv-native/src/application/library/tests.rs`：用假的 `Fetcher` 按地址返回 `tests/fixtures/` 里的真实接口样本，`cargo test` 不联网。

在真机上试订阅：把扩展文件放进一个目录，`python -m http.server 8092 --bind 127.0.0.1`，再 `A reverse tcp:8092 tcp:8092`（`tools/adb.ps1`），应用里添加 `http://127.0.0.1:8092/文件名.js`。改了文件并增大 `@version` 后点「检查更新」即可验证更新。
