# 播放源 `source`

播放源插件回答两个问题：**这部片在你这儿有没有**（`search`），**有的话怎么播**（`detail` 给出线路与选集）。媒体库给出“看什么”，播放源给出“去哪儿看”。

示例：[examples/webdav.js](examples/webdav.js)（WebDAV 目录，含认证、缓存、播放请求头）；内置的苹果 CMS（`ext/ntv-native/plugins/maccms.js`）是一个真实的完整例子：GBK 与 XML 的站、雪花 id、`ac=detail` 不认时退回 `ac=videolist`、各种播放串写法、搜索结果放进 `cache` 让紧接着的 `detail` 不再请求。

## 插件与实例

一个播放源插件可以添加成**多个播放源实例**：苹果 CMS 是一个插件，每个资源站是它的一个实例；WebDAV 插件的每个目录是一个实例。

- 实例的配置项用 `@field` 声明（如 `@field api url 接口地址`），用户在「我的 → 播放源 → 添加播放源」填写，再给它起个名字（详情页的“播放源”按钮写这个名字）。
- 插件级的 `@setting`（如账号令牌）所有实例共用，在插件页填一次。
- 没有 `@field` 的插件也一样要添加一次实例（表单里只有名字）。
- 调用时，`config` 里是插件级配置项加上**这一个实例**的配置项。

实例按列表顺序排列（新加的在最后，用户长按一行可调整），自动匹配时排在前面的先用。用户可以停用某个实例：保留配置、不参与匹配，之前记在它上面的影片视为没记住，重新匹配。插件被删除或必填的插件级配置项没填全时，它的实例标“不可用”，匹配时跳过。

## 导出函数

都放在导出对象 `source` 里（与媒体库的 `catalog.search`、`catalog.detail` 互不冲突）：

```js
export const source = { search, detail, validate };
```

| 函数 | 返回 | 何时调用 |
|---|---|---|
| `search(keyword, page)` | `{ items: SourceItem[], hasMore }` | 匹配播放源、“选择播放源”页。`keyword` 是影视的片名（已去首尾空白），`page` 目前总是 1 |
| `detail(id)` | `SourceDetail \| null` | 候选影片的详情；之前记住的影片每次打开详情页时也会取一次（列出选集、“继续播放”）。没有这部时返回 `null` |
| `validate()` | 整理过的实例配置项，或什么都不返回 | 添加播放源时“测试并保存”。见下文 |

### validate：测试连接并整理配置项

添加实例时，宿主用用户填的配置项调用 `source.validate()`：

- **抛错** → 表单显示“连接失败：原因”，不保存；
- **返回对象** → 其中声明过的**实例级**配置项按返回的值保存（类型要对得上：`bool` 要布尔值、`select` 要是声明过的选项），没返回的项保持用户填的。用来规范化用户的写法，比如苹果 CMS 去掉查询串与 `/at/xml/`，WebDAV 补上末尾的 `/`；
- **什么都不返回**（或没导出 `validate`）→ 原样保存。

同一个插件里配置项完全相同的实例不能重复添加（“这个播放源已经添加过了”），比较的是整理之后的值，所以把等价的写法规范成同一种很重要。

插件级配置项（`@setting`，如账号令牌）由顶层的 `validate()` 在插件页“保存”时测试，与实例无关；两个 `validate` 各管各的配置项。实例的开关与选项在“编辑播放源”里改，不重新测试。

```js
async function validate() {
  const base = config.url.replace(/\/*$/, "/");
  const r = await http.request({ method: "PROPFIND", url: base, headers: { ...auth(), Depth: "0" } });
  if (r.status === 401) throw new Error("用户名或密码不对");
  if (r.status !== 207) throw new Error(`WebDAV 返回 HTTP ${r.status}`);
  return { url: base };
}
```

## 影片 `SourceItem`

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 实例内唯一，字符串或数字，原样交回 `detail(id)`。会被记住（绑定、播放历史），同一部片要保持不变 |
| `title` | 是 | 片名，**只写片名本身**：不要带“[HD]”“第一季”“国语”这类修饰，否则比对不上 |
| `year` | | 年份（字符串或数字）。双方都有年份时必须相同才算同一部 |
| `poster` | | 海报地址，“选择播放源”页显示 |
| `remarks` | | 备注，如“更新至第8集”“HD”，显示在海报下 |

## 详情 `SourceDetail`

`SourceItem` 的字段，加上：

```js
{
  id, title, year,
  lines: [
    {
      name: "量子线路",
      episodes: [
        { name: "第01集", url: "https://…/index.m3u8" },
        { name: "第02集", url: "https://…/share/abc", playable: false },
        { name: "原画", url: "https://dav…/a.mkv", playable: true, headers: { Authorization: "Basic …" } },
      ],
    },
  ],
}
```

| 选集字段 | 说明 |
|---|---|
| `name` | 集名，如“第01集”“HD”；空的补成“第N集” |
| `url` | 播放地址：媒体地址，或要经[地址解析](resolver.md)的网页播放页等 |
| `playable` | 能不能直接交给播放器。**不写时按地址判断**：http(s) 且路径以 `.m3u8`、`.mp4`、`.flv`、`.mkv`、`.webm`、`.mov`、`.m4v` 结尾。地址没有扩展名但确实是视频（网盘直链常这样）时写 `true` |
| `headers` | 播放时带的请求头（`Referer`、`User-Agent`、`Authorization`、`Cookie`），作用于播放列表与全部分片。名称含空白或冒号、值含换行的会被丢掉 |

宿主整理：

- 没有地址的选集去掉；没有选集的线路去掉；空的线路名补成“线路N”；
- 线路的 `playable` 由宿主按选集算出（插件不用写）；
- **能直接播放的线路排在前面**，其余保持插件给的顺序；
- 详情缺 `id` 或 `title` 时报错。

## 框架怎么用它：匹配与播放

用户在影视详情点“播放”时：

1. 有**记住的播放源**（之前自动匹配或手动选过：实例 id + 影片 id）且那部片还有能播的线路 → 直接用；
2. 否则在**所有启用且可用的实例上同时**查找：每个实例各自 `search(片名, 1)`，再取同名影片的 `detail`：
   - 片名**归一化后相同**（去空白与常见标点、全角转半角、转小写），并且双方都有年份时年份相同；
   - 每个实例最多看前 **2 部**同名影片，它们的 `detail` 同时取，按搜索结果的顺序第一部**有能播放线路**的算这个实例找到了；
   - 按实例的**列表顺序**定胜负：排在前面的实例找到了就用它，**不等后面的**（慢站、超时的站拖不住播放）；排在前面的还没查完时等它。定下来之后，其余还在进行的查找全部取消；
3. 找到 → 记住并直接播放；找不到 → 按钮变成“选择播放源”，用户在“选择播放源”页看到各实例的结果（默认只列同名的，可切到全部结果），点选后记住；所有实例都失败 → “重新查找播放源”。

“能播放”不只看 `playable`：选集地址在某个已装的[地址解析](resolver.md)插件 `@match` 之内也算能播。

播放页按线路列出选集；换线路时尽量停在同一集。播放历史按影视记录（换了播放源也是同一条），续播时线路按**名字**、选集按**名字或下标**在新的源上找回。所以线路名、集名尽量稳定。

## 网盘与 WebDAV

[examples/webdav.js](examples/webdav.js) 是完整的例子，要点：

- 地址由用户填写，所以 `@hosts *`；用户添加时看到“可访问：任意域名”。
- 认证：`Authorization: "Basic " + util.base64Encode(user + ":" + pass)`，账号密码用 `@field`（每个目录一份）或 `@setting`（所有目录共用）声明，类型 `secret` 的不回显。
- 列目录：`http.request({ method: "PROPFIND", headers: { Depth: "1" } })`，状态 207，用 `util.parseXml` 读 `response` / `href` / `collection`。
- 选集要带同样的 `headers`：播放器取视频时也要认证。
- 目录列表放 `storage` 缓存几分钟：匹配时会并发查很多部片。
- 夸克、阿里等网盘本身不提供 WebDAV，可以用 AList / OpenList 挂载后得到 WebDAV 地址；也可以直接对接网盘自己的接口（`http.request` 发 POST、读 `setCookie`、`util.hmac` 签名），登录状态放 `storage`。

## 建议

- `search` 要快：每次点播放会在所有实例上并发调用。搜索接口顺带返回了线路的，把完整影片放进 `cache` 几分钟，紧接着的 `detail`（匹配时每个同名候选都会调一次）就不用再请求。能用接口的搜索就别全量拉列表；只能拉列表的（WebDAV）就缓存。
- 搜不到返回 `{ items: [], hasMore: false }`，不要抛错（抛错会显示为“失败”）。
- 一部剧集多季时，每季作为单独的一部（片名与年份按那一季），比一个 `detail` 里塞好几季更容易匹配。
- 地址会过期的（签名直链），在 `detail` 里现取，或者交给 `resolver` 在播放前取。
