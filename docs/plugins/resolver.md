# 网页解析 `resolver`

播放源给出的选集不一定是媒体地址：资源站常有 `/share/xxx`、`/play/xxx`、`.html` 这类网页播放页，有的线路是官方视频平台的播放页。网页解析插件**按网站域名**把它们换成播放器能直接播的地址（和需要的请求头），**不管是哪个播放源给的**：同一个网站的播放页，一个网页解析插件对所有播放源都有效；用户选装几个、在「我的 → 网页解析」里排优先级（没装时这个入口不出现）。

播放源**自己的**地址（网盘的签名直链、要登录状态才取得到的）不用网页解析：选集写 `resolve: true`，由播放源插件自己的 `source.resolve` 换，见[播放源 · 自己换播放地址](source.md#自己换播放地址-resolve)。

示例：[examples/page-resolver.js](examples/page-resolver.js)（从播放页里取出 m3u8 地址）。

## 清单

```js
// @provides resolver
// @match    video.example.com        能解析哪些地址（按域名，写法同 @hosts）
// @hosts    video.example.com api.example.com   解析时要访问哪些域名
```

`@match` 与 `@hosts` 分开写：前者决定“哪些地址交给我”，后者决定“我能访问哪里”。只匹配不联网的解析（纯字符串变换）可以不写 `@hosts`。`@match *` 表示什么地址都交给它，一般不要这样写。

## 导出函数

放在导出对象 `resolver` 里：`export const resolver = { resolve };`

### `resolve(url)` → `{ url, headers? } | null`

| 返回 | 含义 |
|---|---|
| `{ url, headers, connections?, expiresAt?, subtitles? }` | 媒体地址（须为 http / https，否则报错）、播放时带的请求头，以及同时用几条连接（1～8，不写时沿用选集的 `connections`，见 [分段并发传输](../transfer.md)），以及地址的过期时间（毫秒时间戳，写了宿主在到期前 1 分钟换好新地址），以及外挂字幕（写法同[选集的 `subtitles`](source.md#详情-sourcedetail)；写了就代替选集带的） |
| `null` | 解析不了：播放页显示“播放失败：无法解析播放地址：「插件名」没能解析这个地址” |
| 抛错 | 显示“播放失败：无法解析播放地址：插件的 resolver.resolve 出错：原因” |

用户可以点“重试”，会再调一次 `resolve`。

```js
async function resolve(url) {
  const html = await http.get(url, { Referer: url });
  const m = /"url"\s*:\s*"([^"]+\.m3u8[^"]*)"/.exec(html);
  if (!m) return null;
  return { url: util.resolveUrl(url, m[1].replace(/\\\//g, "/")), headers: { Referer: url } };
}
```

## 框架怎么用它

- 判断一集能不能播：`playable` 为真，**或者**地址的域名在某个启用的、必填配置项已填全的解析插件的 `@match` 之内。所以装上解析插件后，原先“不可直接播放”的线路也会参与匹配、出现在播放页。
- 播放一集时：能直接播放的原样交给播放器；否则交给**按优先级第一个**启用的、`@match` 匹配的解析插件。优先级与启用在「我的 → 网页解析」调整（长按一行调顺序，开关停用），没调过的按安装顺序、默认启用。
- 请求头：选集自己的 `headers` 与解析结果的 `headers` 合并，同名的以解析结果为准。
- **续期**：解析出的地址在播放、下载、投屏中过期（401 / 403 / 410）时，宿主再调一次 `resolve` 换新地址，从断开处接着拉（单个文件；播放器不重新加载）。签名直链放心返回，不必自己算有效期。
- 每次播放这一集都会调一次（换集、重试也会）。解析很慢或有调用次数限制的，自己用 `storage` 按地址缓存一会儿结果，注意签名地址的有效期。

## 建议

- 先 `http.get` 拿页面，用正则取地址；页面里的地址常是相对的或把 `/` 转义成 `\/`，用 `util.resolveUrl` 处理。
- 播放器要的 Referer、User-Agent 往往和取页面时一样，记得放进返回的 `headers`。
- 只解析你确定能处理的地址：`@match` 写具体的域名，别让别的站点的地址也落到你这儿。
