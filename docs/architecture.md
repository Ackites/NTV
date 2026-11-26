# 架构

## 分层

```
┌──────────── TSX（QuickJS）────────────┐
│ pages/      页面与交互               │
│ components/ 懂业务数据的组件         │
│ ui/         设计系统（只认 token）   │
│ store/      持久化状态               │
│ lib/        无状态的业务逻辑         │
└──────┬──────────────────────┬────────┘
       │ Catalog（async 方法） │ nativeComponent("ntv.player")
┌──────▼────────┐      ┌──────▼──────────────────────┐
│ ntv-native    │      │ ntv-player                  │
│ Rust，无状态  │      │ Rust（JNI）+ Java 胶水      │
│ 请求与解析    │      │ NtvPlayerView → ExoPlayer   │
└───────────────┘      └─────────────────────────────┘
```

- **Rust 无状态**：每次调用都传入资源站接口地址；资源站列表、历史、收藏都存在 TSX 侧（`Storage`，上限 5 MB）。
- **找片与播放分离**：首页、榜单、影视详情来自元数据扩展（`store/library.ts` → `Library`）；点“播放”才用到苹果 CMS 资源站（`pages/Match.tsx` 按片名在各站搜索）。
- **页面只用 `ui/`**：颜色、圆角、字号只来自 `theme.json` 的 token；`ui/` 组件只接受 variant、size、状态和插槽，`class` 只调布局。
- **单一导航栈**（`nav.ts`）：根页面是三个 Tab（`pages/Main.tsx` + `ui/tab-layout.tsx`，未选中的 Tab 只隐藏不卸载）；详情、播放等页面压在上面，底栏随之被盖住，Android 返回键逐层退出。

## ntv-native（`ext/ntv-native`，领域驱动分层）

| 层 | 内容 |
|---|---|
| `domain/` | `Category`、`VodSummary`、`VodDetail`、`PlayLine`、`Episode`、分页结果；直接导出给 TSX（camelCase，可选字段为 `?: T \| null`） |
| `infrastructure/maccms/` | 接口地址规范化（去查询串与 `/at/格式/`，保留 `/from/线路/`）；按响应内容识别 JSON / XML（含海洋 CMS 的 xmlsea）；数字/字符串两种字段写法；一级/两级分类；播放串解析 |
| `infrastructure/http.rs` | 基于 nsh `fetch`，统一 UA 与 15 秒超时；`get_text` 自动跟随重定向（资源站），`get_once` 不跟随、把目标地址交给调用方（扩展） |
| `application/catalog.rs` | 导出模块 `Catalog`：`normalizeApi`、`categories`（添加资源站时测试连接）、`search`、`detail`（播放源匹配；站点忽略 `ids` 返回一整页时只认 id 相同的一部，没有就当作没有，不拿别的片子充数） |

播放串：线路间 `$$$`、集间 `#`、集内取**最后一个含 `://` 的段**为地址（兼容 `集名$地址$线路名` 与集名含 `$`）。`/share/`、`/play/`、`.html` 等网页播放页线路标为不可直接播放并排在后面。

`tests/fixtures/` 是 18 份真实资源站响应样本（量子、非凡、暴风、红牛、看看、光速等）。

### 媒体库与扩展（`Library`）

媒体库数据来自元数据扩展（写法见 [extensions.md](extensions.md)）：

| 位置 | 内容 |
|---|---|
| `domain/media.rs` | `Media`、`MediaDetail`、`Person`、`MediaList`、`MediaPage`：既导出给 TSX，也是扩展返回值的格式，带整理规则 |
| `domain/extension.rs` | 扩展清单（`// ==NTVExtension==` 声明块）解析 |
| `infrastructure/script/` | Boa 沙箱：每次调用新建 `Context`，只提供受域名白名单限制的 `http.get`（地址按 WHATWG URL 规范解析后再比对域名，请求也用同一个解析结果，避免 `https://evil.com\@允许的域名/` 这类写法绕过；重定向不交给网络栈自动跟随，而是逐跳检查域名后再跟，最多 5 次）；用自己的 `SimpleJobExecutor::run_jobs_async` 驱动 Promise（`Context::run_jobs` 会阻塞引擎线程） |
| `application/library.rs` | 导出模块 `Library`：`builtins`、`manifest`、`lists`、`list`、`detail`、`search`；扩展源码每次由 TSX 传入，无状态 |
| `extensions/douban.js` | 内置豆瓣扩展（`m.douban.com` 移动端接口） |

Boa 关掉了默认 feature（`temporal` 会带入 ICU 日历数据）；加入后 APK 由 53.6 MB 增到 70.7 MB（两个 ABI）。

## ntv-player（`ext/ntv-player`）

Rust 用 `#[native_components(android)]` 注册组件 `ntv.player`，创建 Java 视图 `com.ntv.player.NtvPlayerView` 并把属性、命令转成 JNI 调用；Java 发来的事件（JSON）原样交给 NSH。所有调用都在 Android UI 线程。

| 属性 | 类型 | 说明 |
|---|---|---|
| `src` | string | 播放地址（m3u8 / mp4 等），空串停止 |
| `headers` | object | 请求头（Referer、User-Agent），作用于播放列表与全部分片 |
| `paused` | boolean | 默认 `false` |

命令：`seek(seconds)`。事件：

| 事件 | 数据 |
|---|---|
| `loadStart` | — |
| `load` | `{ duration, size: { width, height } }` |
| `progress` | `{ currentTime, duration }` |
| `buffer` | `{ isBuffering }` |
| `error` | `{ message, code, status? }`：`code` 为 ExoPlayer 错误码名，`status` 为 HTTP 状态码（沿 cause 链找 `InvalidResponseCodeException`） |
| `end` | — |

**错误文案在 TSX**：`lib/playback-error.ts` 把 `code` / `status` 转成中文（常见码逐个对应，其余按前缀归类，未知为「未知错误」；404/410 资源失效、401/403 无权限、5xx 服务器出错）。原始信息只写日志（`ntv.player 播放错误 code=… status=… message=…`）。

## 去广告（`ext/ntv-player/src/ads.rs`）

资源站常在 HLS 点播列表里插一段固定广告，用 `#EXT-X-DISCONTINUITY` 前后隔开（实测量子、暴风、非凡每集 1～3 处，每处 17～26 秒）。

- **接入点**：HLS 用 `HlsMediaSource.Factory.setPlaylistParserFactory(new AdFilter())`；`AdFilter`（Java）读出播放列表文本，经 JNI 调 `ads::strip`，再交给 Media3 默认解析器。不需要本地代理，非 HLS 地址不经过它；任何异常都按原样播放。
- **规则**：只处理带 `#EXT-X-ENDLIST` 的点播列表。按分隔切组，时长最长的组是正片、一定保留；其余组若时长 ≤ 60 秒且不到正片的 1/4，并且「分片目录与正片完全不重合」（量子、暴风）或「前后都还有内容」（非凡，同目录同命名，只能靠位置和时长），判为广告删除。
- 删除时保留全局标签；被删组里的 `#EXT-X-KEY` / `#EXT-X-MAP` 会在下一个保留的分片前补上，加密片源不受影响；保留的内容组之间仍用 `#EXT-X-DISCONTINUITY` 隔开。
- 日志：`ntv.player: 去掉 N 段广告（M 个分片，S 秒）：<地址>`。
- 测试样本在 `ext/ntv-player/tests/fixtures/ads/`（三站各一份真实列表）。

已知局限：广告若与正片同目录且在片头或片尾（不夹在中间），不会被识别，以免误删正片的片头片尾。

## 界面

- **只有深色**：`nsh.json` 的 `appearance: "dark"`；`theme.json` 两套色板相同。纯黑底、`#1C1C1E` 分组卡片、浅灰胶囊主按钮配黑字；柔和蓝 `#4C8DFF`（`highlight`）是唯一强调色（橙色与黑灰底不协调，换成蓝），只用在“查看全部”、进度、当前 Tab 这类小处。
- **文字层级**：分区标题 22 粗体加强调色“查看全部”（`SectionHeader`）、正文 17、卡片标题 15、说明 13。Tab 根页面不放页面大标题（参照商业影视 App），首页直接从内容开始，搜索页顶部只有搜索框。
- **毛玻璃**（`ui/glass.tsx`）：`backdropFilter: blur(24px)` 加半透明中性灰；底部导航、返回钮、播放钮都用它。Android 12+ 上由 nsh 用 `RenderEffect` 模糊，更早的系统只剩半透明底。
- **页面骨架**（`ui/page.tsx` 的 `Page`）：隐藏系统标题栏，自绘透明顶栏（毛玻璃返回钮、居中标题、右侧操作）；`bar="overlay"` 时内容铺到状态栏下（详情页大背景图），状态栏处叠一层渐变遮罩；Tab 根页面用 `bar="none"`，不显示标题。
- **Tab 导航**（`ui/tab-layout.tsx` 的 `TabLayout`）：手机上是悬浮在内容上的毛玻璃胶囊，只有图标，可滚动页面末尾放 `TabBarSpacer`；平板（`platform.idiom === "pad"`）上是左侧导航栏（图标加名称，右侧一条细分隔线），`TabBarSpacer` 只留一点底边距。选中底块用 nsh `Tabs` 的 `indicatorClass`，切换时由原生弹簧动画滑到新位置；新显示的 Tab 内容（`TabPane`）淡入并从 98% 放大，首次显示不动。系统要求减少动效时都直接到位。
- **不显示滚动条**：所有竖向 `Scroll` / `List` 都写 `scrollbar={false}`（横向行本来就关掉了），新页面照此办理。
- **观看进度**（`ui/progress-ring.tsx`）：环形进度画在圆形毛玻璃播放钮的外圈（首页“继续观看”的横版卡、播放历史海报右下角的小钮），不用压在画面上的横条。
- **分隔线**（`Separator`）：左端从列表项文字处开始，右端与内容右缘对齐（`mr-4`），不顶到卡片边。分组标题与说明不缩进，与卡片左缘对齐（只留 4 点，与表单项标签一致）。
- **启动画面**：`nsh.json` 的 `android.launchScreen` 为纯黑底加一张全透明图（`assets/launch/blank.png`）。Android 12+ 的系统启动画面无法关闭，这样它与应用的黑底连成一片，看不到图标动画。之后 `pages/Main.tsx` 让整页先全透明，首页榜单目录加载完（`Home` 的 `onReady`）再淡入并从 98% 放大到原尺寸（320ms）；扩展太慢时设置读完 1.5 秒也淡入（显示加载圈），不一直黑屏。
- **影视图片**（`ui/artwork.tsx` + `lib/remote-image.ts`）：豆瓣图片不带 Referer 返回 418，而 `Image` 不能带请求头，所以用 `fetch` 带 `@imageReferer` 下载成 blob URL；同时最多下载 6 张（一拥而上会被拒），失败重试一次，LRU 缓存 300 张。

## 媒体库页面

| 页面 | 内容 |
|---|---|
| `pages/Home.tsx` | 没有页面标题；第一个“热门”榜单做成横版剧照卡（约屏宽 82%）；“分类”榜单做成彩色渐变方块（配色轮换，图标按内置扩展的榜单 id 对应，第三方扩展的分类轮换通用图标）；其余榜单一排海报（海报下只写片名） |
| `pages/MediaList.tsx` | 一个榜单的海报网格（手机 3 列、平板 6 列），分页加载 |
| `pages/MediaDetail.tsx` | 大背景图渐隐到黑、片名（Logo）、“年份 · 地区 · 片长”加评分徽章、类型一行；播放区（`components/PlaybackSection.tsx`：播放按钮，下方“播放源”与“收藏”两枚次要按钮）；简介、演职员、剧照 |
| `pages/Extensions.tsx`、`pages/ExtensionDetail.tsx` | 资料来源：扩展列表（使用中、需要配置），扩展页填写配置项（隐藏输入，只存本机 `ntv.extension-env.v1`）、保存并测试连接、设为首页来源（`ntv.library.v1`）。配置项没填全的扩展不会被用作首页来源；换来源或改配置项时首页与搜索整页重建 |
| `pages/ExtensionAdd.tsx` | 按地址订阅第三方扩展：`lib/extension-source.ts` 整理地址（GitHub 文件页转原始地址）、下载（≤ 512 KB）并读出清单，列出版本与可访问的域名请用户确认；订阅存 `store/subscriptions.ts`（`ntv.subscriptions.v1`，含源码）。启动后每天自动检查一次更新：没有新增域名的直接替换，新增域名的标「有更新」，在扩展页确认；扩展页还有手动检查更新与删除。规则见 [extensions.md](extensions.md#发布与订阅) |
| `pages/Main.tsx` | 来源设置、配置项与订阅都从存储读出后（`libraryReady`）才加载首页与搜索，免得先按默认来源加载一遍再换 |
| `pages/Search.tsx` | 在首页来源的扩展（默认豆瓣）中搜索，海报网格（`components/MediaGrid.tsx`，与榜单页共用） |
| `pages/History.tsx`、`pages/Favorites.tsx` | 海报网格（`components/SnapshotGrid.tsx`，历史的海报底部带本集进度）；顶栏“编辑”后海报右上角出现删除钮，并可清空。按影视记录的播放历史与收藏（`store/history.ts` 的 `ntv.history.v2`、`store/favorites.ts` 的 `ntv.favorites.v2`，条目是 `store/snapshot.ts` 的影视快照）；旧的按资源站影片记录的 v1 数据不再读取 |
| `pages/Match.tsx` | 手动选择播放源：按片名在所有资源站搜索，默认只列出片名（与年份）一致的（`lib/title-match.ts`）；点选后记住并返回详情 |

### 播放源匹配（找片与播放的衔接）

- 打开详情时不按片名查找；用户点「播放」时 `components/PlaybackSection.tsx` 才找播放源（`lib/playback-source.ts`），找到后直接播放。已记住播放源的影视（看过、选过）打开时就加载那一个源（列出选集、显示「继续播放」），没有资源站时立即给出「添加资源站」：
  1. 有记住的绑定（`store/bindings.ts`，键为“扩展 id + 条目 id”，存 `ntv.bindings.v1`）且那部片仍有可播线路 → 直接用；
  2. 否则在所有资源站按片名搜索（并发），按资源站的添加顺序取片名归一化后相同、年份相同（任一方没有年份时不比）、且有可直接播放线路的第一部；每站最多检查 2 部同名的详情；
  3. 找到后写入绑定；找不到时按钮变为“选择播放源”，所有站都失败时为“重新查找播放源”；没有资源站时为“添加资源站”。
- 播放区：播放按钮宽度随文字（至少 224 点、居中）；下方一排圆形操作钮（`ui/button.tsx` 的 `ActionButton`，图标下写一行小字）：“播放源”写正在用的站名（读屏读出站名与线路），点按进入手动选择；“收藏”（已收藏时图标为实心星、仍是白色，只有“已收藏”三个字用强调色，整排图标颜色一致）；没找到、没有资源站或查找失败时，按钮下方一行小字说明原因；剧集有选集；有播放历史时按钮为“继续播放 集名 时间”并带进度。

## 播放页要点（`pages/Player.tsx`）

- 控制层（`components/PlayerControls.tsx`）：上下两条渐变遮罩；上为返回、片名与“线路 · 集名”、下一集、全屏；中为后退 10 秒、播放/暂停（缓冲时为加载圈）、前进 10 秒；下为已播时间、进度条、剩余时间。播放状态由 `pages/Player.tsx` 持有，控制层只显示与报告操作。
- 控制层 3 秒无操作自动隐藏；拖动、暂停、出错时保持显示；隐藏时缓冲仍显示加载圈。
- 本集加载出时长之前，控制层只有上面一条与中间的加载圈（不显示跳转钮、空进度条与 `--:--`）。
- 开播后缓冲持续 0.6 秒才把播放/暂停钮换成加载圈：前进、后退 10 秒引起的短暂缓冲不会让它闪一下。
- 进度条两端各留半个滑块的边距，滑块在 0 与结尾时不被裁掉。
- 手机上非全屏锁竖屏、全屏锁横屏（模拟器/关了自动旋转时只解锁会停在横屏）；平板不限制方向。
- 续播与重试都用「本集加载完成后跳转一次」（`pendingSeek`）；本集加载前不记录历史，免得把续播位置覆盖成 0。
- 剩余不到 15 秒视为看完，续播从下一集开头开始。
- 换线路时尽量停在同一集，集数不够时落到最后一集。

## 关键决定

| 决定 | 原因 |
|---|---|
| Tab 导航自绘（`ui/tab-layout.tsx`），不用系统 `TabBar` | Android 系统底栏的图标要 drawable 资源，而图标是 Canvas 画的；悬浮毛玻璃胶囊也只能自绘 |
| 横向滚动行的 `contentClass` 要写 `flex-row` | nsh 的 `Scroll horizontal` 只改变滚动方向，内容容器仍按列排 |
| 加载圈用 Canvas 画圆弧再整体旋转 | Android 上分边着色的边框画不成圆环 |
| 选择播放源的结果按站分组、不按片名合并 | 同名不同片、译名不同时合并容易出错；自动匹配只认片名归一化后相同且年份一致的 |
| 播放历史与收藏按影视记录，不按资源站影片 | 换播放源后进度与收藏不丢；续播时线路按名字、选集按名字或下标在新源上找回 |
| 平板判断用 `platform.idiom`（最短边 ≥ 600dp） | 手机横屏宽度也有 640dp，不能用 `horizontalSizeClass` |
| 去广告用自定义播放列表解析器，不用本地代理 | 播放器是自己的 ExoPlayer，可直接替换解析器；规则放 Rust 便于用真实样本测试 |
| 播放中换线路只有无头测试 | 实测 12 个资源站都只有一条可直接播放的 m3u8 线路，真机上测不了；换线路与「下一集」走同一个 `playEpisode`，后者已真机验证 |
