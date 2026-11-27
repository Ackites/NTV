# 媒体库 `catalog`

媒体库插件提供“找片”的一切：首页的榜单、榜单页、搜索、影视详情。用户在插件页选一个媒体库插件作为**首页来源**（默认豆瓣），首页与搜索都用它；播放历史与收藏记着每部影视来自哪个插件，打开时找回那个插件取详情。

播放不归媒体库管：点“播放”时，框架拿详情里的**片名与年份**去各个[播放源](source.md)里找同名影片。所以片名要尽量给中文、年份单独给。

示例：[examples/hello-catalog.js](examples/hello-catalog.js)（最小）、`ext/ntv-native/plugins/douban.js`、`ext/ntv-native/plugins/tmdb.js`（真实接口）。

## 导出函数

都放在导出对象 `catalog` 里：

```js
export const catalog = { lists, list, detail, search, related };
```

| 函数 | 返回 | 何时调用 |
|---|---|---|
| `lists()` | `MediaList[]` | 首页加载时（换首页来源、改配置项后重新加载） |
| `list(id, page)` | `{ items: Media[], hasMore }` | 首页每排取第 1 页；榜单页滑到底加载下一页。`page` 从 1 开始 |
| `detail(id)` | `MediaDetail \| null` | 打开影视详情；没有这一条时返回 `null`（显示“没有找到这部影视的资料”） |
| `search(keyword, page)` | `{ items: Media[], hasMore }` | 搜索 Tab：停止输入 0.5 秒后。`keyword` 已去首尾空白，空关键词不会调用 |
| `related(id)` | `Media[]` | 可选。详情页的“相关推荐”与首页的“猜你喜欢”（最近看过、其次收藏的 3 部各自的推荐轮流合成一排，去掉看过与收藏的）。没导出、返回空数组或出错时那一排不显示；与 `id` 相同的条目自动去掉，最多取 30 条 |

都可以是 `async`。整体形状不对会报错（如 `list` 返回数组：“插件返回的数据无效：list 应返回 { items, hasMore }”）；单个条目无效只丢掉它自己。

插件有 `@setting`（如 API 令牌）时，测试连接用**顶层**导出的 `validate()`，不在 `catalog` 里，见下文。

## 榜单 `MediaList`

| 字段 | 说明 |
|---|---|
| `id` | 必填，字符串或数字，原样交回 `list(id, page)` |
| `title` | 必填，榜单名 |
| `layout` | 首页排布：`"hero"`、`"tiles"`、`"posters"`（默认）；不认识的当作 `posters` |
| `icon` | 分类方块的图标名（见下表）；不认识或没给时框架轮换通用图标 |

### 首页怎么排

框架按 `lists()` 的顺序与 `layout` 画首页：

1. **第一排**：有播放历史时是“继续观看”；没有时是**第一个 `hero` 榜单**的横版剧照卡（用 `backdrop`，没有时用 `poster`）。有历史时 `hero` 榜单退回成普通的海报行。
2. **分类**：所有 `tiles` 榜单合成一排彩色渐变方块，标题“分类”，方块上是 `icon` 与榜单名，配色按位置轮换。点按进入榜单页。
3. **其余榜单**：每个一排海报，右侧“全部”进入榜单页（海报网格，滑到底加载更多）。每排只取第 1 页。

一个插件只有一个 `hero` 会被用作第一排；分类榜单建议 4～12 个。

### 图标名

`home` `search` `user` `play` `pause` `star` `history` `refresh` `grid` `list` `server` `gear` `alert` `more`
`tv` `film` `clapper` `sparkles` `mic` `heart` `sun` `bolt` `rocket` `smile` `ghost` `globe`

分类常用：`tv`（电视剧）、`film` / `clapper`（电影）、`sparkles`（动画）、`mic`（综艺）、`heart`（爱情、韩剧）、`sun`（日剧）、`bolt`（动作）、`rocket`（科幻）、`smile`（喜剧）、`ghost`（恐怖）、`globe`（纪录片、地区）。

## 条目 `Media`

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 插件内唯一，字符串或数字，原样交回 `detail(id)`。可以带类型前缀（豆瓣用 `movie/1292052`） |
| `kind` | 是 | `"movie"` 或 `"tv"`（剧集、综艺、动画都算 `tv`）；大小写不敏感 |
| `title` | 是 | 片名。**尽量给中文**：要拿去和播放源的片名比对 |
| `originalTitle` | | 原名；与片名相同时宿主去掉 |
| `year` | | 年份，字符串或数字。匹配播放源时比对 |
| `rating` | | 评分，0～10；不在 (0, 10] 的去掉。详情页显示为“插件名 9.7” |
| `poster` | | 竖版海报地址（2:3） |
| `backdrop` | | 横版背景图地址（16:9），详情页大图与横版卡用 |
| `logo` | | 透明底的片名 Logo，详情页有它时代替大字片名 |
| `subtitle` | | 卡片副标题，如“更新至12集” |
| `overview` | | 简介 |

## 详情 `MediaDetail`

`Media` 的全部字段（写在同一层），再加：

| 字段 | 说明 |
|---|---|
| `genres` | 类型，字符串数组，如 `["剧情", "犯罪"]`；详情页显示前 4 个 |
| `countries` | 制片国家/地区，字符串数组 |
| `runtime` | 片长，如 `"142分钟"` |
| `episodeCount` | 剧集总集数（正整数） |
| `directors` | 导演：`[{ name, role?, avatar? }]` |
| `cast` | 演员：`[{ name, role?, avatar? }]`，`role` 是角色名 |
| `backdrops` | 更多横版剧照地址 |

详情缺 `id`、`title` 或 `kind` 时报错（“detail 缺少 id、title 或 kind”）。详情加载出来之前，页面先显示卡片上已有的片名、海报与背景图。

## 整理规则

宿主收到返回值后：

- 字符串去首尾空白，空串当作没有；
- `id`、`year` 写成数字也接受；
- 评分不在 (0, 10] 的去掉；
- 缺 `id` / `title`、`kind` 不认识的条目**单独丢掉**；
- 人物缺姓名的丢掉；`genres` 等数组里的空串丢掉；
- `hasMore` 没写当作 `false`；分页结果按 `id` 去重（接口翻页常有重复）。

## 图片

图片地址要能直接访问。站点要求 Referer 才给图片时（豆瓣不带会返回 418），在清单写 `@imageReferer https://m.douban.com/`：框架下载这个插件给出的所有图片时都带上它（同时最多 6 张，失败重试一次，缓存最近 300 张）。

## validate（可选）

插件页“保存”时先存下插件级配置项，再调顶层导出的 `validate()`：抛错即“连接失败：原因”；返回对象时，其中声明过的插件级配置项按整理后的值存下（如去掉令牌两端的空白）。没导出 `validate` 时只保存。建议请求一个最便宜的接口，把令牌无效这类错误转成清楚的中文：

```js
export async function validate() {
  await get("/trending/all/day?page=1"); // 401 时 get 里已转成“读访问令牌无效”
}
```

配置项没填全的媒体库插件不能设为首页来源；用户删掉令牌后，首页自动退回默认来源。

## related（可选）

给一部影视的相关推荐，条目格式与榜单相同。没有推荐时返回 `[]`，不要抛错（比如接口对这部片 404）：

```js
async function related(id) {
  const [kind, sid] = String(id).split("/");
  try {
    const data = JSON.parse(await http.get(`https://api.example/${kind}/${sid}/recommendations`));
    return data.items.map((s) => media(s, kind));
  } catch (e) {
    if (String(e.message).includes("HTTP 404")) return [];
    throw e;
  }
}
```

内置豆瓣用 `/{kind}/{id}/recommendations`，TMDB 用 `/recommendations`、为空时退回 `/similar`。

## 建议

- `list` 每页 20 条左右；`hasMore` 要准，否则榜单页会一直加载。
- `detail` 里锦上添花的请求（演职员、剧照）失败时不要让整个详情失败：`.catch(() => null)` 降级。
- 不要在 `lists()` 里联网，除非目录本身来自接口：首页要等它返回才开始画。
- 同一部影视在 `list`、`search`、`detail` 里给同一个 `id`，否则播放历史与收藏对不上。
