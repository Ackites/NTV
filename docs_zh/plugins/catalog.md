# 媒体库 `catalog`

媒体库插件提供“找片”的一切：首页、榜单页、搜索、影视详情。首页与详情页的正文由**区块**组成：插件给出排布与数据，框架用自己的组件画。用户在「我的 → 首页来源」选一个媒体库插件（默认豆瓣），首页与搜索都用它；播放历史与收藏记着每部影视来自哪个插件，打开时找回那个插件取详情。

播放不归媒体库管：点“播放”时，框架拿详情里的**片名、年份、又名、外部 id 与演职员**去各个[播放源](source.md)里找这部片。所以片名要尽量给中文、年份单独给；有又名（`aliases`）、豆瓣等外部 id（`ids`）的也给上，同名不同版本、写法差得多时靠它们认。

最小的例子见[插件开发指南](README.md#十分钟写出第一个插件)；真实的例子是内置的 `ext/ntv-native/plugins/douban.js`、`ext/ntv-native/plugins/tmdb.js`。

## 导出函数

都放在导出对象 `catalog` 里：

```js
export const catalog = { home, list, detail, search, related };
```

| 函数 | 返回 | 何时调用 |
|---|---|---|
| `home()` | `Section[]` | 首页加载时（换首页来源、改配置项后重新加载）。见下文“区块” |
| `list(id, page)` | `{ items: Media[], hasMore }` | 区块与分类方块给的榜单 id：区块取第 1 页；榜单页滑到底加载下一页。`page` 从 1 开始 |
| `detail(id)` | `MediaDetail \| null` | 打开影视详情；没有这一条时返回 `null`（显示“没有找到这部影视的资料”） |
| `search(keyword, page)` | `{ items: Media[], hasMore }` | 搜索 Tab：停止输入 0.5 秒后。`keyword` 已去首尾空白，空关键词不会调用 |
| `related(id)` | `Media[]` | 可选。详情页的“相关推荐”与首页的“猜你喜欢”（最近看过、其次收藏的 3 部各自的推荐轮流合成一排，去掉看过与收藏的）。没导出、返回空数组或出错时那一排不显示；与 `id` 相同的条目自动去掉，最多取 30 条 |

都可以是 `async`。整体形状不对会报错（如 `list` 返回数组：“插件返回的数据无效：list 应返回 { items, hasMore }”）；单个条目无效只丢掉它自己。

插件有 `@setting`（如 API 令牌）时，测试连接用**顶层**导出的 `validate()`，不在 `catalog` 里，见下文。

## 区块 `Section`

首页（`home()` 的返回值）与详情页正文（详情的 `sections`）都是一串区块，按数组顺序从上往下排：

```js
{ id: "hot",    title: "热门",     layout: "hero",    list: "hot" }              // 条目按需从 list("hot", 1) 取
{ id: "series", title: "系列作品", layout: "posters", items: [Media, Media] }    // 条目直接给出
{ id: "cats",   title: "分类",     layout: "tiles",   items: [{ title: "动作", icon: "bolt", list: "action" }] }
{ id: "awards", title: "获奖",     layout: "facts",   items: [{ label: "奥斯卡", value: "最佳影片提名" }] }
{ id: "notes",  title: "幕后",     layout: "text",    text: "……" }
```

| 字段 | 说明 |
|---|---|
| `id` | 必填，同一页里唯一（重复的只留第一个）。字符串或数字 |
| `title` | 必填，区块标题 |
| `layout` | 排布，见下表；没写或不认识时为 `posters` |
| `items` | 区块的数据，格式随排布 |
| `list` | 只用于影视排布：榜单 id。宿主按需调 `list(id, 1)` 取条目，区块右侧有“查看全部”进入榜单页（海报网格，滑到底加载更多） |
| `text` | 只用于 `text`：一段文字（最多 5000 字） |

| `layout` | 画成 | `items` 的每一项 |
|---|---|---|
| `hero` | 首页第一排的大横版剧照卡（约占屏宽八成）；用作第一排之外时画成 `backdrops` | `Media`（或给 `list`） |
| `posters` | 一排竖版海报（默认） | `Media`（或给 `list`） |
| `backdrops` | 一排横版剧照卡（用 `backdrop`，没有时用 `poster`） | `Media`（或给 `list`） |
| `tiles` | 一排彩色渐变方块，方块上是图标与名称，配色按位置轮换；点按进入榜单页 | `{ title, icon?, list }`：`list` 是榜单 id，`title` 也是榜单页的标题 |
| `people` | 一排人物：圆形头像、姓名与角色 | `{ name, role?, avatar? }` |
| `images` | 一排横版图片（16:9） | 图片地址字符串 |
| `facts` | 一张卡片，一行一项“名称：值” | `{ label, value }`，值可以是数字 |
| `text` | 一段文字，超过 90 字折叠、点按展开 | —（用 `text` 字段） |

整理规则：缺 `id` 或 `title`、没有内容（影视排布既没有条目也没有 `list`，其余排布条目全无效）的区块单独丢掉；条目逐个整理，无效的丢掉；每页最多 40 个区块，每个区块最多 50 项。

**点了去哪**：影视条目打开它的详情（同一个插件），分类方块与“查看全部”打开榜单页。人物、图片、资料不能点。区块不能把用户带出应用（没有外部链接）。

### 首页怎么排

1. **第一排**：有播放历史时是“继续观看”；没有时是**第一个 `hero` 区块**（大横版卡）。有历史时它画成一排小横版卡，留在原来的位置。
2. 有播放历史或收藏时接着一排“猜你喜欢”（由 `related` 合成，见下文）。
3. 其余区块按 `home()` 的顺序。按需加载失败的影视区块显示“这一排加载失败”与“重试”。

`home()` 只描述排布，**不要在里面联网**：首页要等它返回才开始画，条目交给 `list` 按需取。分类方块建议 4～12 个。

### 图标名

`home` `search` `user` `play` `pause` `star` `history` `refresh` `grid` `list` `server` `gear` `alert` `more` `lock`
`tv` `film` `clapper` `sparkles` `mic` `heart` `sun` `bolt` `rocket` `smile` `ghost` `globe`

分类常用：`tv`（电视剧）、`film` / `clapper`（电影）、`sparkles`（动画）、`mic`（综艺）、`heart`（爱情、韩剧）、`sun`（日剧）、`bolt`（动作）、`rocket`（科幻）、`smile`（喜剧）、`search`（悬疑）、`lock`（犯罪）、`ghost`（恐怖）、`globe`（纪录片、地区）。

## 条目 `Media`

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 插件内唯一，字符串或数字，原样交回 `detail(id)`。可以带类型前缀（豆瓣用 `movie/1292052`） |
| `kind` | 是 | `"movie"` 或 `"tv"`（剧集、综艺、动画都算 `tv`）；大小写不敏感 |
| `title` | 是 | 片名。**尽量给中文**：要拿去播放源搜索、比对。剧集分季的，片名带上季号（“庆余年 第二季”） |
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
| `aliases` | 又名：字符串数组（别的译名、各地区译名、繁体名等）；与片名、原名相同的去掉。匹配播放源时与片名一样比对，带汉字的还会拿去搜索 |
| `seasons` | 剧集的各季（只在一部剧一个条目、季在详情里列出时给，如 TMDB；豆瓣这种每季单独一个条目的不用）：`[{ number, title?, year?, episodeCount?, poster? }]`。`number` 从 1 开始，第 0 季（特别篇）与重复的季号去掉，按季号排；电影的忽略。多于一季时详情页可选季，按选中的季（季号、这一季的年份）去播放源匹配，播放历史、下载、播放源的选择都按季分开 |
| `ids` | 外部 id：`{ douban: "1292052", tmdb: "278", imdb: "tt0111161" }`，键为小写的站点名。播放源影片带着同一种 id 时据此认出同一部（资源站多带豆瓣 id），是最准的证据 |
| `sections` | 详情页正文的区块（播放区下方），见下文；不写时为内置区块的默认顺序 |

详情缺 `id`、`title` 或 `kind` 时报错（“detail 缺少 id、title 或 kind”）。详情加载出来之前，页面先显示卡片上已有的片名、海报与背景图。

### 详情页正文 `sections`

详情页顶部（大背景图、片名、元信息、类型）与播放区（播放、播放源、收藏、选集）是框架固定的；下面的正文是一串区块，格式与首页相同，另有四个**内置区块**，用保留的 `id` 引用：

| `id` | 画什么 | 默认标题 |
|---|---|---|
| `overview` | 简介（`overview`），超过 90 字折叠 | 无 |
| `people` | 演职员（`directors` 在前，再是 `cast`） | 演职员 |
| `stills` | 剧照（`backdrops` 前 12 张） | 剧照 |
| `related` | 相关推荐（`related(id)`，单独加载） | 相关推荐 |

```js
sections: [
  { id: "overview" },
  { id: "people", title: "主创" },                                       // 内置区块可以改标题
  { id: "collection", title: "系列作品", layout: "posters", list: "collection/10" },
  { id: "facts", title: "资料", layout: "facts", items: [{ label: "上映日期", value: "1994-09-23" }] },
  { id: "stills" },
  { id: "related" },
]
```

- **不写 `sections`**（或不是数组）：`overview`、`people`、`stills`、`related` 按这个顺序；
- **写了**：以它为准，**没列出的内置区块不显示**；写空数组则正文什么都没有；
- 内置区块的数据来自详情本身：没有简介、没有演职员时那一块不显示；保留 `id` 的区块只认 `title`，别的字段忽略；
- 按需加载（给了 `list`）的区块先在原位显示骨架，失败或为空时整块收起（不像首页那样显示重试）；
- 顺序随详情一起返回，页面一次排好，不会因为某个区块后到而跳动；
- 详情页的 `hero` 画成 `backdrops`。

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

必填配置项没填全的媒体库插件不能选为首页来源（列表里标“需要配置”）；用户删掉令牌后，首页自动退回默认来源。

## related（可选）

给一部影视的相关推荐，条目格式与榜单相同。详情页的 `related` 内置区块与首页的“猜你喜欢”都用它。没有推荐时返回 `[]`，不要抛错（比如接口对这部片 404）：

```js
async function related(id) {
  const [kind, sid] = String(id).split("/");
  try {
    const data = JSON.parse(await http.get(`https://api.example/${kind}/${sid}/recommendations`));
    return data.items.map((s) => media(s, kind));
  } catch (e) {
    if (e?.code === "HTTP" && e.status === 404) return [];
    throw e;
  }
}
```

内置豆瓣用 `/{kind}/{id}/recommendations`，TMDB 用 `/recommendations`、为空时退回 `/similar`。

## 建议

- `list` 每页 20 条左右；`hasMore` 要准，否则榜单页会一直加载。
- `detail` 里锦上添花的请求（演职员、剧照）失败时不要让整个详情失败：`.catch(() => null)` 降级。
- 不要在 `home()` 里联网，除非目录本身来自接口：首页要等它返回才开始画。
- 详情的区块里，数据要额外请求的（系列作品、同导演作品）给 `list`，让宿主按需加载，`detail` 本身保持快；锦上添花的资料（`facts`）直接放在详情里。
- 同一部影视在 `list`、`search`、`detail` 里给同一个 `id`，否则播放历史与收藏对不上。
