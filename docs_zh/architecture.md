# 架构

NTV 是一个**框架 + 插件**的应用：框架只负责导航、设计系统、播放器、播放历史与收藏、插件的安装与运行；媒体库（榜单、资料、搜索）、播放源、播放网页解析与第三方界面主题都由插件提供。内置的豆瓣、TMDB、苹果 CMS、WebDAV、SMB 共享也是插件，与第三方插件遵守同一份约定。插件的写法见 [plugins/README.md](plugins/README.md)。

## 总览

```
┌──────────────────────── TSX（QuickJS，nsh 运行）────────────────────────┐
│ pages/      页面与交互           components/ 懂业务数据的组件            │
│ ui/         设计系统（只认 token；深浅、圆角、玻璃材质可由主题换）       │
│ store/      持久化状态：插件订阅、配置项、播放源实例、首页来源、主题、   │
│             绑定、历史、收藏、插件仓库、Stremio 插件与目录、种子设置、   │
│             豆瓣→IMDb 桥接缓存、WebDAV 同步配置                          │
│ lib/        不持久化的逻辑：插件下载与更新判定、播放源匹配、能否播放与解析、│
│             套用主题、片名解析与匹配打分、分页、图片加载、错误文案、     │
│             Stremio 路由与编排、直链磁力/种子会话、备份合并与 WebDAV 同步 │
└───────┬───────────────────────────────┬─────────────────┬────────────────┘
        │ Plugins / Catalog / Sources / │ Torrent         │ nativeComponent("ntv.player")、Downloads、Cast
        │ Resolvers / Themes / Stremio  │                 │
┌───────▼─────────────────────────┐ ┌───▼───────────────┐ ┌▼──────────────────────────┐
│ ntv-native（Rust）               │ │ ntv-torrent（Rust）│ │ ntv-player（Rust + Java） │
│ QuickJS 插件运行时、            │ │ 懒启动 librqbit   │ │ LGPL libmpv、HLS 代理预取 │
│ Stremio Protocol v3 与桥接、    │ │ P2P 回环 Range    │ │ 与去广告、离线下载、DLNA、│
│ 备份加解密与 WebDAV 同步        │ │ 磁力/.torrent 探测│ │ Android 备份导出与分享    │
└─────────────────────────────────┘ └───────────────────┘ └───────────────────────────┘
```

- **Rust 无状态**：插件源码、配置项随每次调用传入（`PluginRef`）；状态全在 TSX 的 `Storage`（上限 5 MB）。唯一的例外是插件自己的存储（`storage`），存在应用数据目录下的文件里。
- **插件只给数据**：插件不画界面。首页与详情页由哪些区块组成、每块用哪种排布（`domain/section.rs`，排布是封闭的清单）、主题（颜色 token、圆角、原生玻璃质感）都是描述，由框架用自己的组件画出来。
- **页面只用 `ui/`**：颜色、圆角、字号只来自主题 token；`ui/spacing.ts` 统一维护 4pt 格式塔语义间距体系（`SPACE`、`GAP`、`PAD`、`PAD_X`、`PAD_Y`、`LAYOUT_SPACE`，仅保留 `micro = 2pt` 光学例外，桌面端卡片行满宽贴边铺入 `Card` 并以 `px-4` 对齐、`overflow-hidden rounded-(--radius)` 干净裁切半透明前景色悬停态，消除“框套框”暗边；放在代码而非 `theme.json` 中以免主题插件破坏排版语法）；`ui/icon.tsx` 全平台统一采用 24×24 `<Canvas>` `GLYPHS`（含精雕六齿 `gear` 齿轮与斜向 `edit` 铅笔——桌面端主浏览侧栏、顶栏操作钮、播放器与 `Empty` 空状态保持克制单色，而 `DesktopSettings` 设置分类栏使用紧凑 `size-6 rounded-[6px]` `TILE_BG` 彩色徽章、桌面 `IconTile` 为活跃项恢复语义 `TILE_BG` 彩色底并让 `"gray"` 保持柔和 `bg-secondary`，手机与平板保持彩色 iOS `IconTile` 原样不变）；`ui/` 组件只接受 variant、size、状态和插槽，`class` 只调布局。
- **导航**（`nav.ts`）与**形态**（`ui/layout.ts`）：用 `FormFactor = "phone" | "tablet" | "desktop" | "tv"`（启动探测 `NATIVE_FORM` / `FORM` 与响应式 `formFactor()` / `isTv()`，并支持由 `store/tv-mode.ts` `ntv.tv-mode.v1` 驱动且排除在 WebDAV 同步之外的本机「电视模式」热切换与 `App.tsx` 原子重建）取代旧布尔判断（`ui/layout.ts` 统一管理页边距——手机 16pt、桌面 32pt、平板与 TV 48pt 过扫描安全边距、`wideLayout()`、含 `MIN_TV_POSTER_WIDTH = 168` 的列数以及桌面/TV 靠左 `760px` vs 平板居中 `720px` 的 `readableClass()`；桌面指针尺寸变体、10-foot TV 3pt 亮白 D-pad 焦点框与焦点微放大、克制平滑 `pressTransition()`、`SidebarRail` 滑动选区胶囊、无分割线列表样式、经 `ConfirmDialogHost` / `Panel` 实现的自绘桌面 `<Dialog>` 模态窗及统一 `TOAST_CARD_CLASS` / `TOAST_SHADOW` 仅存于 `ui/` 内）。一个根导航栈（`rootStack`，`App.tsx`，与 `<LightboxHost />`、`<ToastHost />` 并列挂载 `<ConfirmDialogHost />`），根页面在手机上是四个 Tab（`pages/Main.tsx` + `ui/tab-layout.tsx`，每个 `TabPane` 首次切到时才懒挂载，之后未选中只隐藏不卸载），平板上是首页加浮动顶栏（`pages/main/TabletHome.tsx`），Android TV 上是 10-foot 横屏大屏壳层（`pages/main/TvShell.tsx`：208pt 可滚动左侧常驻栏与零闪烁根页缓存、双栏 `TvSettings`、宽屏 `TvHero` 详情、锁横屏与隐藏状态栏、`BackHandler` 逐级返回至首页，以及控制栏/面板显隐自动切换方向键绑定与原生 2D 寻焦的遥控器全屏播放器；APK 清单内置 `LEANBACK_LAUNCHER` `<activity-alias>` 与 `ntv_tv_banner`），桌面端是无分割线工作区壳层（`pages/main/DesktopShell.tsx` + `pages/main/DesktopSearch.tsx`：216–240 点单色浏览侧栏与底部固定设置并基于原生垂直 `Tabs`（UI 线程 `.follow()` 弹簧）的 `SidebarRail` 滑动高亮胶囊，`paneStack` 第 0 项固定承载 `DesktopRootPanes` 懒挂载并常驻所有侧栏根页、由 `desktopRoot()` 经 `display: none` 瞬切以彻底消除切页闪烁与状态丢失，单一统一无底边 44 点 `DesktopTitleBar`——普通页实底、`bar="overlay"` 详情页透明叠顶部渐暗遮罩，左侧显示返回钮加语境搜索框（`home`/`library`/`search` 专属的 `200px ↔ 300px` 聚焦弹簧伸缩无边框搜索框，取代冗余文字标题）或其余页面经 `DesktopChrome`（`ui/page.tsx`）响应式注册的当前页标题、不再重复渲染二级页头，右侧在窗口按钮前只显示单色图标尾部操作钮——含 `SnapshotGrid` 的 `edit`/`check`/`trash`、片库目录与频道刷新，全部桌面 `NavPage` 固定 `animation="none"`，辅以 `<Window>` 窗口位置记忆、文件拖拽、全局 `keymap` 快捷键与原生 `Menu.setApplicationMenu`）。`ButtonRow` / `touchFill`（`ui/button-row.tsx`）摆放按内容宽度的桌面按钮（页面级表单与设置统一 `align="start"` 主操作在前，仅模态弹窗/底栏用 `align="end"`），`captionArea()`（`ui/layout.ts`）让窗口态悬浮圆角右侧面板（`Panel side="right"`，`w-[380px]`、`rounded-[16px]`）与无边界透明播放顶栏避开原生标题栏按钮（桌面端剧照灯箱移除关闭/返回钮，按 `Esc` 或点击背景关闭）。平板的“我的”（`pages/Settings.tsx`）与桌面/TV 壳层共用 `paneStack`：桌面与 TV 端 `{ name: "search" }`、详情与浏览子页推入 `paneStack` 固定根之上，`desktopRoot() === "settings"` 渲染无分割线双栏设置中心（含彩色徽章 `SidebarRail` 与独立 `settingsStack` 管理分类切换与设置二级子页面，右栏通过 `inSettings: true` 保留分类页头并与 `canDesktopGoBack()` 联动），播放页推入 `rootStack` 铺满整个窗口/屏幕（新增可点击章节胶囊与 `ChapterPanel` 章节列表面板）。页面只调 `nav.push / pop / replace`，路由表 `pages/routes.tsx` 多栈共用。平台能力（下载、投屏——桌面与 TV 端隐藏、光盘、应用更新）的可见性统一由 `store/capabilities.ts` 管理。

## 扩展点

| 扩展点 | 插件导出 | 框架怎么用 | 内置 |
|---|---|---|---|
| `catalog` | `catalog.{home, list, detail, search, related?}` | 首页的区块（用户选的首页来源）、榜单页、搜索、影视详情与详情页正文的区块、相关推荐与猜你喜欢 | 豆瓣（默认）、TMDB |
| `source` | `source.{search, detail, validate?, resolve?, browse?}` | 播放源**实例**（插件 + 实例配置项，如资源站接口地址）；点“播放”时按片名在所有实例中匹配；写了 `resolve: true` 的选集播放前由它自己的 `source.resolve` 换地址（网盘的签名直链）；导出 `browse` 的可以加进片库 | 苹果 CMS、WebDAV、SMB 共享 |
| （登录，不是扩展点） | `login.{start, poll}` | 清单声明 `@login qrcode 配置项` 的插件：凭据是 `@setting` 时插件页“扫码登录”，是 `@field` 时添加、编辑播放源页“扫码登录”（每个播放源各登各的，调用带着这个播放源已填的配置项）；面板是 `components/QrLogin.tsx`，二维码由 Rust 编码（`Plugins.qrcode`，`qrcode` crate）、界面 Canvas 画（`ui/qr-code.tsx`）；每 2 秒查一次，确认后交回的插件级配置项按 `validate` 的规则采用、写入并测试连接 | — |
| `resolver`（网页解析） | `resolver.resolve` | 跨播放源通用：选集是网页播放页（分享页、官方平台的播放页）且域名在 `@match` 内时，播放前换成媒体地址与请求头；用户选装、排优先级，没装时「我的」里没有这个入口 | — |
| `theme` | `theme.get` | 深浅交给 nsh `setColorScheme`（播放页强制深色）；颜色叠在 `theme.json` 对应深浅的色板上、圆角写进 `radius` / `radius-artwork`，交给 nsh `setTheme`；玻璃材质交给 `ui/glass`（内置默认主题的玻璃质感与强调色设置直接位于 `store/theme.ts` `ntv.appearance.v1`） | 第三方 |

每个扩展点的函数在与扩展点同名的导出对象里，运行时按「扩展点.函数名」调用，所以一个插件可以同时提供几个扩展点、同名函数互不冲突；插件级配置项的测试是顶层的 `validate?`。

清单（`// ==NTVPlugin==` 声明块）声明 id、版本、插件 API 版本（`@api`，目前 2，必须与应用一致，不兼容旧版本）、扩展点（`@provides`）、可访问域名（`@hosts`）、配置项（`@setting` 插件级、`@field` 实例级，类型 `text` / `secret` / `url` / `bool` / `select`，`@option` 是 `select` 的选项）与解析范围（`@match`）。详见 [plugins/manifest.md](plugins/manifest.md)。

## ntv-native（`ext/ntv-native`，领域驱动分层）

| 层 | 内容 |
|---|---|
| `domain/` | `plugin.rs` 清单与校验；`config.rs` 配置项（类型、选项、按类型交给插件的值、`validate` 交回值的采用规则）；`media.rs` 媒体库数据（`Media`、`MediaDetail`、`Person`）；`section.rs` 区块（排布 `SectionLayout`、详情页内置区块 `BuiltinSection`、按页整理，详情没写时的默认顺序）；`source.rs` 播放源数据（`SourceItem`、`SourceDetail`、`PlayLine`、`Episode` 带 `headers`，按 22 种视频容器/光盘扩展名及 `.m3u8`/`.mpd` 推断可播放、可播放线路排前）；`subtitle.rs` 外挂字幕（选集与换来的地址带的 `subtitles`：只认 http(s) 与 smb，按扩展名或格式别名推断 9 种格式 `srt`/`ass`/`vtt`/`sup`/`sub`/`idx`/`smi`/`ttml`/`lrc`，VobSub `.idx`+`.sub` 对自动去重、按地址去重、最多 20 条）；`resolve.rs`；`theme.rs`；`naming/` 片名识别（`parse_name`：文件名、文件夹名 → 片名、别名、年份、季集、分段、版本、是否花絮；`classify`：一层目录 → 影片（几个版本各一条线路、分集、季文件夹、蓝光 `BDMV` 与 DVD `VIDEO_TS` 原盘；非影视文件在标题为空时回退原始文件名词干不静默丢弃）、要往下走的子目录与字幕文件夹；`covers.rs` 按同名或单片/原盘目录规则零凭据泄露配对 `.jpg`/`.jpeg`/`.png`/`.webp` 伴随封面；`subtitles.rs` 把目录里 9 种格式的字幕配给视频并去重 VobSub `.idx`/`.sub` 对（同名开头、集号、唯一一部电影，字幕文件夹里的文件由插件带上 `folder` 交回），`subtitle_label.rs` 从字幕名末尾的标注认语言与显示名；`words.rs` 是词表，与 `source.rs` 共用 `VIDEO_EXTENSIONS`），经宿主全局 `media` 给存储类播放源插件用。这些类型既导出给 TSX，也是插件返回值的格式，各带整理规则 |
| `application/` | `runtime.rs` 插件运行时：读 `PluginRef` 里源码的清单，检查 `@provides`，按「扩展点.函数名」调用，只交出清单声明过的配置项（按类型转换），两层 `validate`（`Scope::Plugin` 顶层 / `Scope::Instance` 的 `source.validate`），以及各用例共用的返回值读取（`decode`、`array`、`page_parts`：形状不对时报“插件返回的数据无效”）；`catalog.rs`、`source.rs`、`resolver.rs`、`theme.rs` 各扩展点用例（调用并整理返回值，单个无效条目丢弃）；`web_meta.rs`（`Resolvers.fetchPageMeta` / `Resolvers.cancel`）安全网页元数据抓取器（仅限 `http(s)` 并阻断 SSRF、最多 5 次逐跳重定向校验、`HEAD` 媒体/播放列表短路、512 KiB 正文上限、UTF-8/GBK 解码与 `og:`/`twitter:`/`title`/`image_src` 提取）；`builtins.rs` 内置插件 |
| `infrastructure/script/` | QuickJS 沙箱（见下节）：`mod.rs` 运行时池、执行、限制与 JS ↔ Rust JSON 桥（`to_js` / `from_js_json`），`bytecode.rs` 按内容哈希缓存字节码与已解析清单，`cancel.rs` 取消，`host/` 宿主能力（`http`、`http_cache`、`ttl_cache`、`util`、`html`、`crypto`、`storage`、`memo`、`console`、`config`、`smb`：列 SMB 目录，经 `Services.shares`，另开线程调 ntv-smb，主机按 `@hosts` 检查；`media`：认片，转调 `domain/naming`，只做计算） |
| `infrastructure/worker.rs`、`host_limit.rs` | 插件线程池：调用在 2～4 个专用线程上并行执行，网络与计时经通道回到引擎线程（`http.rs`：nsh 的 `fetch`、`timer`；`host_limit.rs`：同一站点同时最多 6 个请求，多出的排队，排队的不等了就让给下一个） |
| `infrastructure/http.rs`、`atomic_io.rs` | `http.rs` 基于 nsh `fetch` 与 `timer`（`engine()`）：统一 UA 与 15 秒超时，`send_once` 任意方法、不跟随重定向（由运行时逐跳检查域名）；`charset.rs` 推断正文编码；`atomic_io.rs` 提供 `LibraryFiles` 与插件存储共用的临时文件原子写入（Windows 瞬态访问拒绝 / 共享冲突时短退避重试最多 3 次）及后台合并写入器 `BackgroundWriter` |
| `library_files.rs` | `LibraryFiles`：片库索引文件的读出与整个写入（`<应用数据目录>/library/index.json`；没有应用数据目录时只在内存里），直接读取 `nsh_core::data_dir()`；`save` 把临时文件加原子改名落盘交给单个合并写入的后台线程（`ntv-file-io`），数 MB 写入不阻塞界面线程，同时 `load` 优先读取待写 / 在途快照再退回磁盘保持线性一致，同步 `flushAll` 在桌面端关窗 / 退出时一并刷清片库索引与插件存储 |
| `stremio/` | Stremio Protocol v3 客户端与豆瓣→IMDb 桥接（[stremio.md](stremio.md)）：`mod.rs`（`#[module] pub struct Stremio` 入口与协作取消）、`types.rs`（Manifest/Catalog/Meta/Stream/Subtitle/AddonCatalog 序列化模型）、`url.rs`（`stremio://` 规范化、RFC 3986 `extra` 与配置编码、`redact_url` 密钥脱敏，及按平台区分的 SSRF 策略：桌面端允许本地回环插件、Android 保持阻断、全平台禁止远端重定向跳转至回环）、`client.rs`（有界 HTTP + `host_limit` + `cacheMaxAge` TTL 缓存）、`mapper.rs`（Meta/Stream 分类及 `credits_cast`/`credits_crew` 头像映射）与 `bridge.rs`（Cinemeta/TMDB 豆瓣→IMDb 解析器） |
| `backup/` | 加密备份封装、本地下载目录导出与 WebDAV 同步客户端（`#[module] pub struct Backup`）：`crypto.rs`（PBKDF2-HMAC-SHA256 20 万次迭代 + AES-256-GCM `.ntvbak` 封装）、`webdav.rs`（`PROPFIND` 测试、`MKCOL` 建目录、`GET`、带 `If-Match` 冲突检测的条件 `PUT` 与协作取消；Windows 通过 `SHGetKnownFolderPath(FOLDERID_Downloads)` 解析下载目录，并在引擎线程捕获 `data_dir` 作为回退）及 `mod.rs`（桌面端下载目录原子写入） |
| `cli.rs`、`infrastructure/cli_net.rs`、`bin/ntv-plugin.rs` | 命令行插件运行器（`--features cli`，应用不打开）：与应用相同的用例与沙箱，网络换成 `ureq`（每个请求一个线程）与按地址指定的本地样本，结果按 TSX 看到的字段名输出 JSON（领域类型为此带 `Serialize`） |
| `lib.rs` | 导出模块 `Plugins`（`builtins`、`manifest`、`validate` 插件级、`cancel`、`hostAllowed`、`clearStorage`）、`Catalog`、`Sources`（含实例级 `validate`）、`Resolvers`、`Themes`、`Stremio` 与 `Backup`，错误按当前语言格式化 |

插件作者用的东西都在 `plugin-sdk/`，不在应用的构建范围内：类型定义 `ntv-plugin.d.ts`（手写，与宿主一起维护），以及 SDK——它是独立的 npm 包，`ntvp` 命令负责生成工程、打包、检查与测试插件（[docs_zh/plugins/sdk.md](plugins/sdk.md)）。应用的 `tsconfig.json` 排除了 `plugin-sdk`（插件的全局对象不能混进应用），`plugin-sdk/tsconfig.json` 单独检查示例与内置插件（`tools/check-plugins.mjs`）。SDK 用上面那个命令行运行器跑插件，并把它按平台发布成 npm 包 `ntv-plugin-<平台>`；SDK 自己的测试会逐字核对它用 JavaScript 镜像的清单规则与宿主是否一致。

`tests/fixtures/` 是真实接口样本：豆瓣、TMDB、18 份苹果 CMS 资源站响应（6 个站，按文件名前缀称 lz、ff、bf、hn、kk、gs，域名已换成保留的 `.example` 名字）。内置插件各有测试（`application/catalog/`、`application/source/` 的 `maccms_tests.rs`、`webdav_tests.rs`、`smb_tests.rs`，`builtins.rs`）；`plugin-sdk/examples/quark/src/index.js`（唯一的示例插件，夸克网盘）经插件 SDK 端到端检查与测试（`plugin-sdk/examples/quark/test/quark.test.mjs` 与 `plugin-sdk/test/example-quark.test.mjs`）。

### 插件运行时

- **引擎**：`quickjs-jit`（nsh 运行 TSX 用的 QuickJS，版本与 nsh 锁定一致，打开 `disable-assertions` 与 release thin-LTO），整个应用只有一份引擎代码。原先用 Boa，换掉后一次豆瓣榜单调用 4.1 ms → 1.1 ms（桌面 release），APK 83.0 MB → 65.2 MB。
- **池化运行时，每次调用全新上下文**：每个插件工作线程维护一个线程局部的 `AsyncRuntime` 池（每线程最多保留 2 个空闲运行时），复用 C `JSRuntime` 与标准 atom 初始化，同时**每次调用仍运行在全新的 `AsyncContext::full` 中**（模块顶层每次都执行，插件之间、调用之间互不影响）。归还池前先检查 `is_job_pending()`（仍有未完成微任务或孤立 future 的直接丢弃），跑一次 `run_gc()` 回收循环引用，GC 后 `malloc_size` 仍超过 4 MiB 的也直接丢弃，防止 QuickJS 不会收缩的 atom 表长期占住全局预算。单次调用限额不变：内存 64 MB（QuickJS 自己记账）；同时运行的调用合计 256 MB（`script/memory.rs`：插件的运行时用一个记全局账的分配器，在 Rust 全局分配器之上先记账，合计超出总额就拒绝这次分配、不记，只有那次调用失败，同时运行的其他调用不受影响；打开了 `quickjs-jit` 的 `allocator` 特性，未打开会改掉所有运行时默认分配器的 `rust-alloc`，nsh 运行界面的运行时不受影响）；栈 1 MB、执行量按 QuickJS 的中断计数限制（约 4 亿条指令，等待网络不计，由复用的 `InterruptState` 按次装载），死循环报“执行太久，已中断”。
- **字节码与清单缓存**（`bytecode.rs`）：同一份源码的编译字节码（`Arc<[u8]>`）与默认语言的已解析清单（`Arc<PluginManifest>`）各只编译 / 解析一次，按 `(len, fnv1a_64)` 分桶并核对原文相等（最多 64 份，最久没用的先丢），所有插件工作线程共用。
- **时限与取消**：一次调用最多 30 秒（网络等待算在内，按真实时间：不用 nsh 的计时器，无头测试的手动时钟也跳不过去）。TSX 给调用带上取消凭据（`PluginRef.cancel`，`lib/cancel.ts`：resource 的 `signal`、分页与播放源搜索的“只有最新一次算数”，以及添加、编辑播放源时的连接测试随离开页面取消（结果已不算数）；插件配置的测试会跑完，因为它整理出的值要存下），中止时 `Plugins.cancel`：等待中的网络与 `util.sleep` 立即放弃，正在执行的脚本在下一次中断检查时停下，调用以“已取消”结束——即使脚本接住了异常照常返回也一样。
- **JS ↔ Rust JSON 桥**（`script/mod.rs`）：调用参数与返回值直接经 QuickJS 原生 C 的 `JSON.parse` / `JSON.stringify`（`to_js` / `from_js_json`）在 Rust 与 JS 间转换，保持标准 JSON 语义（`toJSON()`、对象属性略去 `undefined` / 函数 / symbol、顶层非 JSON 返回值转为 `null`）。
- **宿主能力**（[plugins/host-api.md](plugins/host-api.md)）：
  - `http.get` / `http.request`：只能访问 `@hosts` 内的域名（WHATWG URL 解析后比对，检查与请求用同一个结果），重定向由运行时逐跳跟随、每跳重新检查，最多 5 次，Fetch 规范的 303 / POST 降级，跳到别的源（协议、主机或端口不同）时去掉 `Authorization`、`Cookie`、`Proxy-Authorization`；`request` 支持任意方法、请求体、响应头与 `Set-Cookie`、手动重定向、Base64 正文；
  - 写了 `cache: 秒数` 的请求在有效期内直接用缓存的响应（`host/http_cache.rs`：挂在每个 `Services` 上的 `HttpCache` 实例——应用内所有插件线程共用一份，单元测试各自新建互不干扰——底层是 O(1) 侵入式链表 `TtlCache`，按插件隔开，只缓存 2xx、合计 16 MB、单条最多 2 MB，同一时刻同样的可缓存请求单飞去重，并在 `CachedResponse` 上用 `OnceLock<Arc<str>>` 懒缓存解码后的 UTF-8 正文，命中缓存时不再重复解码）；
  - 文本正文按编码解码（`charset.rs`：BOM → `Content-Type` 的 charset → XML 声明 → 合法 UTF-8 → GB18030），GBK 的老站点也能直接拿到文字；
  - `util`：Base64、md5/sha1/sha256 与 HMAC、不丢大整数精度的 JSON 解析（`parseJson`：没有 16 位以上的数字时直接走原生 `JSON.parse`）、XML → 元素树（roxmltree，用预留 `Atom` 单遍直接建成 JS 对象，不经 JSON 文本中转）、拼接地址、`sleep`；
  - `html`（`host/html.rs`，scraper / html5ever）：按浏览器规则解析网页、CSS 选择器查找（简单标签 / `.class` / `#id` / `tag.class` 走快路径，复合选择器带线程局部的 `Selector` LRU 缓存，节点通过 `Object::new_proto` 和缓存的 `"__node"` `Atom` 直接构造）；树在 Rust 里，JS 节点是共用原型上取值成员的句柄（原型的闭包只持有 Rust 数据，不与 JS 对象成环）；树不在 QuickJS 的账上，所以每份活着的文档都记进一次调用的 128 MB 与 256 MB 的总额：解析前按标签数（标签洪水在占内存前就拒绝），解析后按节点、属性与文字；输入按 16 KB 一段交给 html5ever，段与段之间检查调用是否取消、是否到了时限以及 5 秒的解析上限（刻意构造的标记会让 html5ever 的工作量随输入的平方增长，而 Rust 函数不会被停止脚本的中断打断）；
  - `crypto`（`host/crypto.rs`）：AES（ECB / CBC / CTR / GCM）、DES、3DES 加解密（RustCrypto），RSA 公钥加密（PKCS#1 v1.5、OAEP；密钥用 `spki` / `pkcs1` 读，运算用 `num-bigint` 自己做：RustCrypto 的 `rsa` 0.10 的依赖与 nsh 生成的工作区解析冲突，而公钥运算没有需保密的数据，不需要常数时间实现），随机字节，utf8 / hex / base64 / latin1 编码转换；`util.hash` / `hmac` 另有 sha384、sha512 与编码选项；
  - `cache`（`host/memo.rs`）：插件的内存缓存，带有效期，按插件 id 与当前界面语言隔开，所有插件合计 8 MB（每项在键与值之外另计 256 字节开销，几百万个小项也占不了几百 MB），底层为 O(1) 侵入式链表 `TtlCache`（满时 O(1) 淘汰最久未用直到九成，不排序），查找经 `Borrow<dyn MemoLookup>` 零分配；经 `Services` 传入（插件线程池共用一份，测试里各自新建）；
  - `storage`：按插件 id 隔开的持久化键值，256 KB，`<应用数据目录>/plugin-storage/<id>.json`，所有插件线程共用一份内存数据（读写只锁一下），一次调用里的写入先合并在内存，调用结束时由懒启动的后台写盘线程（`ntv-storage-io`，等待时只持 `Weak` 引用、释放时刷盘并干净退出，起线程失败时回退同步刷盘；先写临时文件再改名）异步落盘，卸载插件时删除；
  - `console`：写应用日志，前缀 `ntv.plugin[id]`；
  - `config`：冻结的只读对象，按类型给出（开关为布尔值）。
- **错误**：给用户的只有异常消息（“插件的 catalog.list 出错：…”），完整信息与脚本调用栈写日志。
- **线程**（`worker.rs`）：插件在专用的插件线程池上执行，不占用 TSX 界面所在的引擎线程：插件再重的计算（解析大页面、被中断前一两秒的死循环）也不会让界面卡。线程数为 CPU 核数减一、限制在 2～4 个；每个线程是一个 `futures` 的 `LocalPool`，上面的多个调用在等网络时互相让出；新调用交给手上调用最少的线程（QuickJS 运行时不能跨线程，一次调用从头到尾在同一个线程上）。几个播放源的响应同时到达时解析真正并行（8 个苹果 CMS 搜索：1 个线程 21 ms，4 个线程 5.6 ms），一个算得慢的插件也只挡住同一个线程上的调用。线程之间共用插件存储、字节码缓存与 HTTP 响应缓存，各自加锁、只在内存操作时持锁。每次调用记下排队时间、计算时间（占用插件线程、不含等网络）与总时间，写进调试日志，排队或计算超过 100 ms 的写成警告（`ntv.plugin: <插件> <调用> 排队 … ms，计算 … ms，共 … ms`）。nsh 的 `fetch` 与 `timer` 只能在引擎任务里用，所以每次调用在引擎这一侧有一个对应的 future：把作业交给插件线程，替它做网络与计时（经通道往返），直到结果交回；插件那边放弃的请求，引擎这边也随之丢弃。一个调用 panic 只丢这一次。

### 内置的 WebDAV、SMB 插件

`plugins/webdav.js`、`plugins/smb.js`：协议的接入，不针对哪一家服务，所以内置（夸克这类私有接口随时会变，只作为示例）。每个目录（共享）是一个实例，账号各填各的，几台 NAS、几个账号可以同时用（SMB 的连接池按“服务器 + 用户名”各开一条）。两个插件结构相同，只是列目录（PROPFIND / `smb.list`）与选集的请求头不同：

- 认片、配字幕交给 `media.classify`；字幕文件夹在 `detail` 时并发列出（`Promise.all`）再归类一次；
- 找片：存储没有搜索接口，从根目录往下一层层列（最多 3 层、24 个目录，同一层并发），名字对得上的文件夹展开归类（最多 5 个），列表缓存 5 分钟（WebDAV 另用 HTTP 层单飞 `PROPFIND` 缓存、单次调用内缓存凭据、单遍 XML 属性提取与 `origin + href` 快路径拼接）；
- 用户名可不填（公开的 WebDAV、SMB 访客），不带认证头；WebDAV 只接受 Digest 的服务器报明原因；SMB 的 Windows 写法（`\\主机\共享`）在测试连接时整理成 `smb://`；
- 测试在 `application/source/webdav_tests.rs`（假的 WebDAV 服务器）与 `smb_tests.rs`（假的共享）。

### 内置的苹果 CMS 插件

`plugins/maccms.js`：和第三方插件一样的脚本（`@hosts *`、`@field api url 接口地址`），导出 `source.validate`、`source.search`、`source.detail`。它原先是 Rust 实现的“原生插件”，改写成脚本后在同一批真实样本上跑同一套测试（`application/source/maccms_tests.rs`），原生路径随之删掉：应用里只有一种插件，内置插件能做的第三方插件也能做。`search` 把原始播放串懒存在 `cache`（600 秒）里不立即拆分，`detail` 只为真正要看的那部片展开线路（87 KB JSON 搜索约 1 ms，相对网络延迟可以忽略；同理 `douban.js` 的 `detail` 用 1 RTT 并行请求主体、演职员与剧照）。

兼容性（实测影视站长圈列出的 15 个资源站、41 个接口地址的 `ac=list` / `detail` / `videolist` 全部能解析）：

- **地址**：`at/xml`、`at/xmlsea`、`at/seaxml`、`at/josn` 等格式声明一律去掉（响应格式按内容识别），保留 `from/<线路>`；`api.php/provide/vod`、`provide/vod`、`api/provide/vod`、`xinlangapi.php/provide/vod`、`api.php/seacms/vod` 等路径原样保留。
- **编码**：宿主的 `http` 按 `charset.rs` 解码（老站点的 GBK / GB2312 也是正确的文字）；雪花 id 用 `util.parseJson` 解析，不丢精度。
- **响应**：JSON（字段可能是数字或字符串、雪花 id 不丢精度）、XML（含海洋 CMS 的 `集名$地址$线路`、CDATA）；网页（首页、防火墙页、404 页）报“不是苹果 CMS 接口的响应”，不当成格式损坏的 XML。
- **查询**：详情与搜索先用 V10 的 `ac=detail`；返回网页、非接口内容或 HTTP 错误时改用 `ac=videolist`（V8、马克斯）再试一次，并把该站记为 V8 缓存 1 小时以跳过白跑的 `ac=detail` 往返；超时、网络错误与接口明确返回的错误不重试。
- **测试连接**：分类列表能解析，并试一次按片名搜索；禁止关键字搜索的站（茅台、影剧：`code 1002`）找不到片子，添加时就拒绝并说明原因。
- **播放地址**：省略协议的 `//host/…` 补成 https。详情接口忽略 `ids` 返回一整页时只认 id 相同的那一部，没有就当作没有，不拿别的片子充数。

播放串：线路间 `$$$`、集间 `#`、集内取**最后一个含 `://` 的段**为地址（兼容 `集名$地址$线路名` 与集名含 `$`）。`/share/`、`/play/`、`.html` 等网页播放页线路标为不可直接播放（装了能解析它的 `resolver` 插件时仍可播放）。

## TSX 侧

### 插件的状态（`store/`）

| 模块 | 存储键 | 内容 |
|---|---|---|
| `persist.ts` | — | 共享持久化辅助：同一同步轮次注册的启动期 `Storage.getItem` 合并为一次 `Promise.all` + 单次 `batch()` 恢复；写入按微任务合并，未变化的 JSON 跳过写盘；维护键注册表（`snapshotPersistedMap` / `restorePersistedMap`），让备份与同步直接复用各 store 校验器并在单次 `batch()` 内更新实时信号 |
| `plugins.ts` | — | 记忆化注册表快照，仅在语言或订阅变化时重建：内置插件（`Plugins.builtins(language)`）按语言懒缓存 + 订阅插件（`id` / `source` / `url` 相同即复用原 `Plugin` 对象，并提供基于 `WeakMap` 的 `pluginIdentity` 让同版本粘贴修改也能失效下游缓存）；O(1) `pluginById`、`refererFor`、`pluginsProviding(扩展点)` |
| `subscriptions.ts` | `ntv.plugins.v1` | 第三方插件（按插件 id 认）：地址（粘贴脚本添加的为 null）、源码、检查时间、待确认的版本；按订阅对象做 `WeakMap` 清单记忆化（另配每语言 64 条有界原文缓存）；按地址订阅的每天以有界并发（4）自动检查更新并单次写盘，粘贴的不检查 |
| `settings.ts` | `ntv.plugin-settings.v1` | 插件级配置项；`refOf(插件, 实例配置项)` 拼出调用用的 `PluginRef` |
| `instances.ts` | `ntv.instances.v1` | 播放源实例（id、插件、名称、实例配置项、是否启用），按列表顺序（用户可调整）；记忆化的 O(1) 查找表与 `activeInstances()`（只含启用且可用的，仅在依赖变化时重建）；没有 `@field` 的播放源插件只有一个实例，装上时自动建好（`addDefaultInstance`，删了之后在插件页的“播放源”一行再建回来） |
| `resolvers.ts` | `ntv.resolvers.v1` | 网页解析插件的优先级与停用的插件（只记调整过的，新装的按安装顺序在后、默认启用）；记忆化的 `activeResolvers()`（启用且配置项填全的，按优先级） |
| `catalog.ts` | `ntv.catalog.v1` | 记忆化的首页来源（`primaryCatalog()`）与首页固定次级 NTV JS 目录（`pinned[]`、固定/取消固定/排序、`secondaryCatalogs()`、卸载时 `forgetCatalog`）；取首页区块、榜单、详情、搜索与相关推荐，经有界 TTL + 在途请求合并缓存（`AsyncTtlCache`：`home` 120 秒、`list` / `search` 60 秒、`detail` / `related` 180 秒，不缓存 `null` 与错误，刷新时支持 `bypass`） |
| `theme.ts` | `ntv.theme.v1` | 当前主题插件（记忆化） |
| `language.ts` | `ntv.language.v1` | 语言：跟随系统（默认）、英文或简体中文，用 `setLocale` 生效（见「语言」） |
| `indexes.ts` | `ntv.plugin-indexes.v1` | 已添加的插件仓库 |
| `uninstall.ts` | — | 卸载：订阅、配置项、实例、网页解析的启用与顺序、存储一并删除，首页来源 / 主题退回默认 |
| `bindings.ts` | `ntv.bindings.v2` | 影视（媒体库插件 + 条目 id，多季的剧加季号）→ 播放源影片（实例 + 影片 id） |
| `history.ts`、`favorites.ts` | `ntv.history.v3`、`ntv.favorites.v3` | 按影视记录（条目是 `snapshot.ts` 的影视快照，`catalog` + `id`），带 O(1) 查找索引与细粒度选择器（`hasHistory()`、`historyCount()`、`favoritesCount()`，避免播放页每 5 秒写历史惊动无关页面）；多季的剧整部一条：历史的快照带最后看的季号，收藏不带 |
| `library.ts` | `ntv.library.v1` | 片库目录（播放源实例 + 目录 path + 显示名 + 包含它的目录 `within` + 按目录独立的 `scrape` 开关，默认 `true`）与上次全部扫完的时间；删目录时连同它扫到的影片一起删，在别的片库目录里面的把影片交给那个目录 |
| `library-index.ts` | 文件 `<应用数据目录>/library/index.json`（ntv-native 的 `LibraryFiles`） | 片库的索引：扫描到的影片（播放源实例 + 影片 id、片名、年份、类型、所在目录、第一次扫到的时间、手动选的匹配）与刮削结果。因规模较大不放 Storage；将 `entries` 与 `scrapes` 拆成独立响应式通道（`entriesState` 对比突发合并的 `scrapesVersion` 与按需创建的每键 `scrapeOf(key)` 信号），配 O(1) 可变 scrapes 映射与 O(1) `rootEntryCount()`；启动时读一次，改动经尾沿防抖（1 秒，批量刮削期间最长 4 秒）交由 `LibraryFiles.save` 后台落盘，并拆分 `entriesDirty` / `scrapesDirty` 标记以安全合并读完前的修改 |
| `player-prefs.ts` | `ntv.player.v1` | 倍速、画面比例、解码模式（`auto` \| `software`）、清晰度偏好、字幕大小与底色、默认音轨/主字幕/副字幕语言偏好、音频夜间模式（`dynaudnorm`）与 HDMI / WASAPI 音频源码直通（`mode`：`off` \| `auto` \| `custom`，已选 `codecs`）（全局）；跳过片头片尾（按影视，多季的剧各季共用，最多 300 部） |
| `tv-mode.ts` | `ntv.tv-mode.v1` | 非桌面 Android 设备的本机「电视模式」覆盖开关（`auto` \| `on` \| `off`），列入 `DEVICE_LOCAL_KEYS` 不参与备份与 WebDAV 同步 |
| `app-update.ts` | `ntv.update.v1` | 应用自身的更新：只存用户跳过的版本/build；启动时检查到的新版本放在内存里（Android 经 `Update`、Windows 打包桌面端经 `nsh/updater` 启动检查一次），下载/安装状态在更新期间实时追踪 |
| `downloads.ts` | —（下载列表在原生的下载数据库里） | 离线下载：一集一个，id 为“影视 + 线路名 + 选集下标”，下载的这一集（`PlayMedia`）与元数据（影视快照、播放源实例与影片、下载时的播放源名、线路、选集、原选集）存在下载里；按 id 缓存已解析的 `DownloadMeta`、对每秒轮询快照做差分避免无变化时通知，并提供记忆化的 O(1) `downloadGroupOf(media)` 与按集 `downloadItemOf(id)` 信号让进度刷新只重绘正在下载的那枚芯片；`downloadForEpisode` / `completedDownloadFor` 按 `(lineName, episodeIndex)` 匹配并校验 `media.key`，避免稠密的 `offlineLines` 下标丢掉 `local=true` 或在稀疏下载间撞下标；分组标题与离线播放写播放源名（还在用现名、删了用下载时名字）；读不了的下载连同已下载数据一起删掉；按影视分组、离线播放的线路（按文件标识读本地缓存）；链接过期的（`renew`）用原选集再解析、`Downloads.renew` 交回新地址。有进行中的下载时，没有页面在看也每 5 秒轮询一次（续期要用） |
| `stremio.ts`、`stremio-catalogs.ts` | `ntv.stremio-addons.v1`、`ntv.stremio-home.v1` | 多实例 Stremio Protocol v3 插件管理（UUID `instanceId`、密钥脱敏 URL、优先级排序、`addonsForResource`）与首页固定目录行（`syncPinnedCatalogsForAddon`、开关、排序） |
| `torrent.ts` | `ntv.torrent-settings.v1` | P2P BitTorrent 与外部 Stremio Streaming Server 偏好设置（`mode`、`cacheMaxMb`、`maxUploadKbps`、`dhtEnabled`、`utpEnabled`、`externalServerUrl`）、`Torrent.configure` 同步（`applyTorrentConfig`）与活跃流句柄 + 1 Hz `TorrentStats` 轮询 |
| `imdb-cache.ts` | `ntv.imdb-bridge.v1` | 有界持久化 LRU 缓存（最多 500 条，命中 30 天 / 未命中 24 小时），支撑豆瓣→IMDb 桥接 |
| `sync.ts` | `ntv.sync.v1` | 仅存本机的 WebDAV 同步配置（`enabled`、`autoSync`、`url`、`username`、`password`、`path`、`includeCredentials`、`encrypted`、`lastSyncAt`、`lastEtag`、`lastError`）与 5 分钟自动同步节流；永不进入备份载荷 |
| `capabilities.ts` | — | 平台能力统一选择器（`canDownloadMedia`、`canCast`、`canPlayDisc`、`canUpdate`），由原生 `Downloads.available()` / `Cast.available()` 与 `canUpdateApp()` 驱动，在不支持的平台上直接隐藏入口而非显示禁用占位 |

存储键带版本号；结构变了就换新键，旧键不再读，存的数据坏了就丢弃回默认值，不做迁移。

**季**：媒体库把多季的剧作为一个条目时（TMDB，详情的 `seasons`；只有一季的不分季），每一季是单独的“一部”：`MediaKey` 带 `season`，`sameMedia` / `mediaKeyOf` 区分季（播放源绑定、下载、这一季的续播位置），`sameShow` / `showKeyOf` 不区分（收藏、跳过片头片尾、历史的条数）。这一季的快照片名后加季名（“权力的游戏 第 2 季”），海报与年份用这一季的。豆瓣每季本来就是单独的条目，没有季号。

### 插件相关的逻辑（`lib/`）

| 模块 | 内容 |
|---|---|
| `plugin-source.ts` | 订阅地址整理（GitHub 文件页转原始地址）、下载（≤ 512 KB：一超过就停止下载，`read-limit.ts`；20 秒）、粘贴的脚本的识别（`==NTVPlugin==`）与校验、清单校验、更新判定（新增域名要确认）、权限说明文案 |
| `app-update.ts` | 应用更新检查（不持久化）：读取 release 清单（`releases/latest/download/` 下的 `update.json`，用 `read-limit.ts` 限 ≤ 64 KB、20 秒超时），校验后与本 build 比较；每个 APK 的名字按该 release 解析（跑出去的名字丢弃），更新说明取界面语言那一份。下载与安装在 ntv-player 的 `Update` |
| `plugin-install.ts` | 安装：id 冲突检查 → 确认框 → 订阅（添加插件页与仓库页共用）；粘贴的脚本（`installScript`）与已粘贴的插件 id 相同时是更新（新增域名在确认框里列出） |
| `plugin-index.ts` | 插件仓库（`ntvPluginIndex: 2`）解析：相对地址换成绝对地址，每个插件的 `provides` 只认识的（用于按功能筛选） |
| `config-fields.ts` | 配置项的取值规则（与 Rust `domain/config.rs` 一致）：必填与可选、开关与选项的默认值、要存下的完整配置 |
| `order.ts` | 列表排序（移到最前、上移、下移），播放源与网页解析的优先级共用 |
| `playability.ts` | 能否播放：可直接播放，或由播放源自己换地址（`resolve`），或有 `resolver` 的 `@match` 匹配（按协议 + 域名缓存匹配结果）；`playUrlOf` 播放前换出地址与请求头（`resolve` 的交给这个播放源实例的 `Sources.resolve`，其余交给网页解析），换来的带上过期时间（`expiresAt`）；`renewDue` 判断快到期（提前 1 分钟） |
| `cache.ts`、`source-cache.ts` | 面向 QuickJS 的有界缓存：`GenerationalCache`（两代 O(1) 缓存，热命中零写入）与 `AsyncTtlCache`（有界 TTL + 带引用计数 `AbortController` 的在途请求合并，不缓存错误）；`source-cache.ts` 为 `Sources.search` 与 `Sources.detail` 提供 60 秒 TTL 与在途合并（自动匹配与手动选源共用） |
| `playback-source.ts` | 播放源匹配（见下） |
| `match/` | 匹配的纯函数：`target.ts` 从影视详情取匹配目标；`title.ts` 片名解析（带 `GenerationalCache` 与 ASCII 快路径）；`score.ts` 打分、年份早拒、懒别名解析、`topRankItems` 与分档；`keywords.ts` 搜索关键词（见下） |
| `source-search.ts` | 以有界并发（源 × 关键词最多 6 个并发）在所有实例上搜索一组关键词，每个实例的结果合并去重，并暴露按实例的 `resultOf(instanceId)` 信号（“选择播放源”页） |
| `library/scan.ts`、`library/walk.ts` | 片库扫描：从选定的目录往下一层层 `Sources.browse`（每层有界并发广度优先，每层最多 6 并发，最多 8 层、2000 个目录，同一个目录只列一次），认出的影片并进片库索引（保留第一次扫到的时间与手动选的匹配；列全时以这次为准，有子目录列不出时这次没见到的旧影片保留；目录本身列不出时这个目录记为失败、影片不动），再刮削没刮过的。停用的播放源不扫，已删除的连目录带影片清掉。添加目录后扫它，启动时距上次扫完超过一天全部扫一遍（否则只补刮），片库页的刷新钮手动扫。嵌套的目录：同一个播放源的别的片库目录扫描时跳过（由它自己扫），记下它在谁里面（`within`）；删掉这样的子目录时影片交给上面的目录（保留添加时间与手动选的影视）并重扫它（`removeLibraryRoot`）。目录 path 是插件的写法（夸克是文件夹 id），看不出上下级，所以上下级只靠扫描时遇到、选目录时一路点进来的路径认。纯逻辑（`walk`、`merged`）在 `walk.ts`，单独测 |
| `library/wall.ts`、`library/open-unscraped.ts` | 媒体墙：已匹配影片按 `catalog + id + season` 聚成一张海报（`scraped: true`）；未刮削影片按规范化片名 + 年份 + 类型（`movie \| tv \| other`，`scraped: false`）聚合并保留伴随/源海报，按最近添加排序。`open-unscraped.ts` 处理未刮削卡片点按（单集直播、多集进 `MediaDetail`、多源先选来源） |
| `non-catalog.ts`、`covers.ts`、`direct-link.ts` | 非目录条目与 Batch 2 桥接：`non-catalog.ts` 负责 `source:<instanceId>` 与自包含 `direct`（`url:`、`page:`、`torrent:`、`magnet:`）标识分类及 SHA-256 安全封面键与 `ntv-cover://<key>` URI；`covers.ts` 编排四层封面引擎（带版本号的 `ntv-cover://` 响应式失效、可见项懒提取与 `AbortController` 清理、经原生 `Covers` 相册选图与自定义/重置封面）；`direct-link.ts` 分类并探测直链视频/播放列表及网页链接（`Resolvers.fetchPageMeta` + 已安装 `resolver` 插件） |
| `library/scrape.ts` | 刮削：播放源上的一部片（片名、年份、类型）→ 首页来源里的条目（海报、评分等）。在媒体库里搜片名（不行再搜主名），候选反过来用播放源匹配的打分比对（候选当目标、这部片当播放源影片），强匹配直接用、否则最好的弱匹配；片名里写着季号时按那一季比、记下季号。结果（找不到的也记）存在片库索引里，按“媒体库插件 + 规范化片名 + 年份 + 类型”认；同时最多 2 个在刮，同一部只刮一次。一次刮削从头到尾用入队时的首页来源；排队期间换了来源的，轮到时直接放弃（不记），由换来源后的 `scrapePending` 按新来源重刮，搜到的条目不会记到别的来源名下。“选择播放源”页给没有海报的片子补海报、片库的海报墙都用它 |
| `recommend.ts` | 猜你喜欢：几份相关推荐轮流取、去重、去掉看过与收藏的 |
| `read-limit.ts` | 按大小上限读取响应体（`readAtMost`）：声明的长度超过上限直接拒绝，读到超过上限的那一块就停下并取消请求。插件与插件仓库的下载、带 Referer 加载的图片都用它，所以对方一直发送时，代价是这个上限，而不是 nsh 兜底的上限（64 MiB，`tools/nsh-patches/0001-response-bodies-at-most-64-mib.patch`；nsh 0.8.0 上整段读这么多会让 Native Heap 从 66 MB 涨到 240 MB） |
| `i18n.ts` | 应用的文字：nsh 的 `t()`（按 `locales/` 加了类型）、取单复数的 `tn()`、`uiLanguage()`（见「语言」） |
| `theme.ts` | 套用主题：颜色叠在 `theme.json` 对应深浅的色板上、圆角写进 token，`setTheme`；深浅 `setColorScheme`（`darkWhile()` 让播放页在时保持深色）；玻璃交给 `ui/glass`；失败回到默认 |
| `stremio-match.ts`、`stremio-catalog.ts`、`stremio-meta.ts`、`stremio-playback.ts`、`stremio-subtitles.ts` | Stremio 领域与编排（[stremio.md](stremio.md)）：资源/`idPrefixes` 路由与 `stremio://` / `/manifest.json` 识别；目录分页与并行搜索扇出；跨插件回退详情解析；双管线目标解析、并发选流、直链/P2P/YouTube/外链调度与 `bingeGroup` 自动连播；运行时字幕扇出与 `onVideoHash` `addSubtitles` 加载器 |
| `direct-torrent.ts` | 直链磁力与 `.torrent` 播放领域：多文件季包自然顺序排序、有界 LRU 元数据注册表（`ntv-torrent://<infoHash>/<fileIdx>`）、`Player` 路由构建及供 `lib/playability.ts` 调用的流解析器 |
| `backup-envelope.ts`、`backup-merge.ts`、`backup.ts` | 备份与 WebDAV 同步领域：带版本封装与密钥剥离（`stripBackupSecrets`），保留 `LibraryRoot.scrape` 并对 `ntv.catalog.v1` 的 `pinned[]` 做交换律/幂等合并（`mergeCatalogConfig`），确定性合并（历史按剧最新、收藏并集 + 90 天删除墓碑、按键合并跳过/绑定/手动匹配、插件/实例/Stremio 插件并集、标量偏好 LWW）、平台导出路由（Android `BackupExport` → 桌面 `Backup.exportLocalFile` → 剪贴板）、带单次 412 冲突重试的 WebDAV 拉取-合并-推送，以及接入 `App.tsx` 的节流 `maybeAutoSync` |
| `open-external.ts`、`desktop-commands.ts`、`native-flush.ts` | 桌面端壳层辅助：`open-external.ts` 对不可信命令行参数、单实例二次拉起与文件拖拽路径做分类（`stremio://`、`magnet:`、`.torrent`、本地媒体文件、`file://` URI）并构造本地视频播放路由；`desktop-commands.ts` 注册共享桌面 `keymap` 快捷键并构建响应式原生应用菜单（`Menu.setApplicationMenu`）；`native-flush.ts` 在关窗与退出时冲刷原生后台写盘队列（`LibraryFiles.flushAll()`） |

### 页面

| 页面 | 内容 |
|---|---|
| `Main.tsx` | 手机：四个 Tab（首页、片库、搜索、我的）；平板：`main/TabletHome.tsx`（首页铺满，顶上浮着搜索框、片库、下载与“我的”；搜索框原地展开、首页淡出，结果在下面，取消或返回键收回）；Android TV：`main/TvShell.tsx`（208pt 遥控器左侧导航栏与根页缓存、48pt 安全边距、逐级返回至首页）；桌面端：`main/DesktopShell.tsx`（常驻 216–240 点左侧栏复用 `SidebarItem`/`mineGroups`、44 点隐藏式可拖拽标题栏、只在首页、片库与搜索结果页显示的搜索框（搜索是 `paneStack` 正式路由）、`paneStack` 导航、鼠标侧键返回 `onAuxClick`、全局快捷键与原生应用菜单）。首页来源、配置项与订阅都读完后才加载首页与搜索（换来源或改配置项时整页重建）；后台检查订阅更新；套用当前主题 |
| `Home.tsx`、`CatalogBrowse.tsx` | `Home.tsx` 按 `catalog.home()` 绘制区块（`components/sections/`）、「继续观看」、「猜你喜欢」（`lib/recommend.ts`）、次级 NTV JS 目录频道快捷芯片、首页固定 NTV JS 目录块（`components/PinnedCatalogBlock.tsx`）与 Stremio 固定目录行；`CatalogBrowse.tsx`（`catalog-browse` 路由）是任意已安装 NTV JS 目录插件的独立频道浏览页。下拉时绕过缓存，更新区块与各榜单第一页；桌面端和开启读屏时保留顶栏刷新按钮 |
| `MediaList.tsx` | 一个榜单的海报网格（`components/PosterGrid.tsx`：手机 3 列，平板按网格宽度约 3～8 列），分页加载 |
| `Search.tsx` | 搜索 Tab（手机）：统一并行搜索扇出（`components/SearchResults.tsx`），同时搜索主 NTV JS 目录、已配置的次级 NTV JS 目录与支持搜索的 Stremio 目录，带按来源分页与 `AbortController`/`Plugins.cancel` 取消，平板首页搜索框共用 |
| `MediaDetail.tsx` | 大背景图、右上角收藏星标、片名（Logo）、元信息与评分、只显示支持操作的播放区（`components/playback/`：`controller.ts` 同时支持预解析直链/来源流，跳过跨源匹配）。兼容 NTV 目录、Stremio 插件以及非目录 `source:<instanceId>`、`direct`（`url:`、`page:`、`torrent:`、`magnet:`）条目（直查 `Sources.detail`、`inspectDirectLink`、重启后重新探测种子、收藏、手动匹配影视信息与自定义/重置封面）；竖排与平板横放侧栏两种版式，正文按 `sections` 排布 |
| `Library.tsx` | 片库媒体墙（`lib/library/wall`）：添加目录后显示「全部 / 电影 / 剧集 / 其他」分段筛选和目录按钮，海报墙下拉可重扫；「其他」或全未刮削片墙自动将 `PosterGrid`/`PosterTile` 切为 16:9 横版，并驱动仅针对可见项的四层封面懒提取（含 `AbortController` 清理）。已匹配点按带 `prefer` 进 `MediaDetail`，未刮削经 `openUnscrapedTile` 处理（单集直播、多集进详情）；长按（`HoldMenu`）支持选源、查看详情、手动匹配与自定义/重置封面 |
| `LibraryFolders.tsx`、`LibraryPick.tsx` | 片库目录：提供「重新扫描」，按播放源分组，每行显示扫到部数、扫描中转圈、失败原因、按目录独立的「刮削信息」`Toggle` 开关与移除操作；添加时逐级调用 `Sources.browse` 并阻止重复添加已包含的子目录 |
| `LibraryMatch.tsx` | 片库里的一部片手动选影视：在首页来源里搜（默认片名，可改），选中的写进这部片在各播放源上每一份的 `manual`（优先于刮削，只在同一个首页来源时有效） |
| `Match.tsx` | 手动选择播放源：用匹配的关键词搜索，结果按实例分组（`components/SourceResults.tsx`），默认只列对得上的（按把握排序），可切到全部结果 |
| `Player.tsx` | 播放（见下） |
| `History.tsx`、`Favorites.tsx` | 海报网格，可编辑删除 |
| `Downloads.tsx`、`DownloadDetail.tsx` | 下载：按影视分组的海报网格（“已下载 3 集 · 下载中 2”），可编辑删除；一部影视的下载按线路列出选集，已下载的点按离线播放（线路只含下载完的集，从历史续播），下载中可暂停、暂停或失败的可继续（失败的是 Media3 的终态，清掉停止原因不会重新开始，`Downloads.setPaused` 对它重新加一次请求，已下的部分按缓存标识接着用），每集可删除，删光后返回 |
| `Plugins.tsx` | 插件列表：一个插件一行（副标题写提供的功能、来源与播放源数量，徽章：使用中 / 需要配置 / 有更新），按功能筛选（一体插件在每个对应的筛选里都出现）；插件仓库、添加插件 |
| `PluginDetail.tsx` | 说明与可访问域名；插件级配置项（`components/ConfigForm.tsx` 按清单生成：文本类输入框，开关与选项行；保存时调顶层 `validate` 测试）；“功能”一组列出每种功能和用到了没有，点按进对应的选用页；“播放源”一行：还没有播放源时点按直接添加这个插件的播放源（配置项没填全时标“需要配置”、点不了），有了进播放源页；订阅的：地址、检查更新（新增域名要确认）、删除；粘贴的（标“本地”）：粘贴新版本（同一个 id 才更新）、删除 |
| `Catalogs.tsx`、`Themes.tsx` | 首页来源（含次级 NTV JS 目录的固定/取消固定、上移/下移与 `HoldMenu` 排序及直达 `CatalogBrowse` 浏览）与主题选择：当前的打勾，点按即换（主题先套用，成功才记下，失败写出原因）；必填配置项没填全的标“需要配置”，点按进插件页（`components/ChoiceMark.tsx`） |
| `Resolvers.tsx` | 网页解析插件：按优先级列出，开关启用，长按调整顺序（`ui/sheet.tsx` 的 `HoldMenu`，`lib/order.ts`） |
| `PluginAdd.tsx` | 一个输入框：插件地址、插件仓库地址、直接粘贴的脚本或 Stremio 插件地址（自动识别 `stremio://` 与 `/manifest.json` 并直达 `StremioInstall`），“粘贴”钮从剪贴板取 |
| `PluginIndex.tsx` | 插件仓库：列出插件，已装的标出，其余逐个添加；删除仓库 |
| `StremioAddons.tsx`、`StremioInstall.tsx`、`StremioAddonDetail.tsx`、`StremioConfigureWeb.tsx`、`StremioAddonCatalog.tsx`、`StremioDiscover.tsx`、`TorrentSettings.tsx`、`TorrentOpen.tsx` | Stremio Protocol v3、P2P 与打开链接界面（[stremio.md](stremio.md)）：多实例插件管理与一键预设、密钥脱敏安装预览（`UrlScheme` `stremio://`）、插件详情与原生 `manifest.config[]` 表单（`components/stremio/StremioConfigForm.tsx`）、应用内 `<WebView>` `/configure` 拦截、远程 `addon_catalog` 插件目录、发现网格（类型/目录/分类 + `skip` 分页）、内置/外部 P2P 种子设置以及统一打开链接页（`TorrentOpen`：支持 `magnet:`、`.torrent`、直链视频/播放列表与网页链接，结合 `og:title`/`og:image` 与网页解析插件提供预览卡、选流、播放、详情与一键收藏，亦由「我的 → 打开链接」、`magnet:` 深度链接与 `.torrent` `openFiles` 拉起） |
| `BackupSync.tsx` | 本地备份导出/导入（明文 `.json` / 加密 `.ntvbak`、包含凭据时强制口令、合并/覆盖确认面板）与 WebDAV 跨设备同步设置（`PROPFIND` 测试、手动同步、可选自动同步） |
| `Sources.tsx`、`SourceAdd.tsx`、`SourceEdit.tsx` | 播放源实例：列表（不可用的标出，缺插件级登录凭据的标“需要登录”，开关启用，长按调整顺序）；添加（先选插件，只有一个能添加的时直接用它，只能有一个播放源、已经有了的标“已添加”、点不了；表单按 `@field` 生成，加名称（没有实例配置项的插件默认用插件名，第一个配置项是选项时默认用选中项的显示名，`lib/config-fields.ts` 的 `defaultInstanceName`），`source.validate` 测试并整理配置项，重复的不加；凭据是实例级的可扫码登录，登录后接着测试并保存）；改名、改开关与选项、重新扫码换凭据（测试通过才换）、删除 |
| `Mine.tsx`、`Settings.tsx` | “我的”：播放历史、收藏、下载；“功能”：首页来源（写名称）、播放源与网页解析（写启用数；网页解析只在装了这类插件时列出）、主题（写名称）、插件（写数量）；关于（写版本）。入口清单在 `mine/entries.ts`：手机的 `Mine.tsx` 画成分组列表；平板的 `Settings.tsx` 是左右分栏（左栏 `ui/sidebar.tsx`：粗标题的分组列表，选中项衬底；右栏是 `paneStack`，第一页是左栏选中的项、不显示返回钮——`ui/page.tsx` 的 `PaneLevel` 提供在右栏导航栈外，`Page` 按创建时右栏的页数判断） |
| `About.tsx` | 关于：logo、名称、版本（取自构建时的 `nsh.json`）、应用更新入口、开源许可的入口 |
| `Licenses.tsx` | 开源许可：应用分发的每个第三方组件（`lib/licenses.ts` 读一次生成的 `assets/licenses.json`），分原生库、Android 库、Rust 库放在虚拟列表里；点开一项显示它的许可证全文 |

### 播放源匹配（找片与播放的衔接）

打开详情时不查找；点「播放」时 `components/playback/controller.ts` 才找（`lib/playback-source.ts`），找到后直接播放。已记住播放源的影视打开时就加载那一个源（列出选集、显示「继续播放」）；没有可用的播放源时立即给出「添加播放源」：

1. 有记住的绑定且那部片仍有能播的线路 → 直接用；
2. 否则在所有启用且可用的实例上同时查找（下面的 2a～2c），按实例的列表顺序（用户可调整）定：排在前面的找到**强匹配**就用它，不等后面的；都没有强匹配时用排在最前的**弱匹配**；
3. 找到后写入绑定；找不到时按钮变为“选择播放源”，所有实例都失败时为“重新查找播放源”。

一个实例上的查找：

- **2a 关键词**（`lib/match/keywords.ts`）：片名原样 → 去掉季号、括号与版本标注 → 冒号前的主标题 → 带汉字的又名；包含前一个的不搜，最多 3 个。资源站的片名是中文，所以片名里没有汉字时（片库按英文显示）先用第一个带汉字的又名，以上几步从它开始，原片名排在其余又名之后。依次搜，找到强匹配就停；第一个关键词就失败时这个实例算失败。
- **2b 打分**（`lib/match/score.ts`）：媒体库详情给出匹配目标（`lib/match/target.ts`：片名、原名、又名、年份、电影或剧集、外部 id、导演与前 15 位主演），与每部影片比：外部 id（豆瓣 id 等）相同 +100、不同 −30；片名（`lib/match/title.ts` 解析：`exact` 只抹平写法与季号写法，`loose` 再去掉括号、版本标注与末尾年份）一致 60 / 50、写法不同 40 / 30、一方是另一方的开头 15，季号不同不算；年份相同 +20、差一年 +5、不知道 +10、差两年以上 −40；演职员重合两位 +20、一位 +10。片名对不上、年份差两年以上（都在没有相同 id 时）、电影与剧集对不上、不是正片（`extra`）的排除。≥ 70 为强匹配，50～69 为弱匹配；年份差两年以上或 id 不同的最多算弱。
- **2c 详情**：对得上的按分数排序，前 3 部的 `detail` 同时取，用第一部有能播放线路的。

多季的剧按选中的季匹配（`matchTargetOf(detail, season)`）：片名里没写季号的当作这一季，年份用这一季的，外部 id 是整部剧的、认不出季，不用；第 2 季以后先搜“片名第N季”（中文数字）。

媒体库不同，能给的信息不同：豆瓣有中文片名、又名与豆瓣 id（资源站多带着豆瓣 id，最准）；TMDB 有原名、各地区中文译名与 tmdb / imdb id；第三方媒体库可能只有片名。有什么比什么，缺的项不扣分；只有片名、没有年份时片名一致仍是强匹配（与按片名找的老行为一致）。

“选择播放源”页（`pages/Match.tsx`）用同样的关键词搜（每个实例几个关键词同时搜、结果合并去重），“匹配”里只列对得上的、按把握排序；总是列出当前绑定的那部（即使对不上，排在最前，海报右上角对勾），“自动匹配”删掉绑定（`removeBinding`），回详情后点播放重新自动匹配：手动选错了也能撤回。

“能播放”见 `lib/playability.ts`：可直接播放，或由播放源自己换地址（`resolve: true`），或地址在某个 `resolver` 插件的 `@match` 内。

### 播放页要点（`pages/Player.tsx`）

- 选集交给播放器前经 `playUrlOf`，得到这一集的 `PlayMedia`（地址、请求头、文件标识 `key`、连接数、能否续期）：可直接播放的原样用（带选集的 `headers`）；否则交给第一个匹配的 `resolver`，请求头合并（解析结果优先），解析出的能续期；解析失败与播放出错一样显示在错误层，可重试（重新解析）。播放器报 `expired`（分段传输的直链过期）时再解析一次（`resource.refetch`），新地址交回同一个 `key`，播放器原处接着拉、不重新加载（见 [transfer.md](transfer.md)）。
- 播放页的组件在 `components/player/`：
  - `session.ts` “正在播放”的状态与规则（不画界面，与详情页的 `components/playback/controller.ts` 同一种分工）：当前线路与选集、解析出的地址与请求头（对已下载完成的 HLS 选集优先直接使用下载时存下的 `PlayMedia`，确保离线播放与投屏命中本地 `SimpleCache` 键，并在在线解析失败时回退到它）、进度与时长、缓冲与加载圈、错误与重试、续播与跳过片头片尾、记历史、播完换下一集、换线路停在同一集；原生播放器的事件（`onLoad`、`onProgress`、`onBuffer`、`onError`、`onEnd`、`onTracks`）与投屏时电视的进度（`castProgress`、结束投屏后的 `resumeAt`）都交给它。`Player.tsx` 只管版式、控制层的显示与各部分的接线。
  - `PlayerControls.tsx`、`TimeBar.tsx` 控制层：上下渐变遮罩；返回、片名与“播放源名 · 集名”（资源站的线路名多是 lzm3u8 这类代号，只在几条能播的线路时才加上）、下一集、选集（全屏时）、播放设置；左侧居中锁屏（仅手机/平板全屏，桌面端隐藏）；后退 10 秒、播放/暂停（缓冲时为加载圈）、前进 10 秒（手机/平板居中，桌面端放在底栏内联并配静音与音量 `SeekBar`，让视频画面保持可单击/双击）；`TimeBar` 含带章节刻度的 `SeekBar`、当前章节胶囊、上/下一章切换、OP/ED 章节在未设手动跳过时弹出的一键跳过片头/片尾胶囊、剩余时间，最右是全屏 / 退出全屏。3 秒无操作自动隐藏；拖动、暂停、桌面端悬停控制条、出错、面板打开时保持显示；隐藏时保持挂载并门控进度更新、时间文案按整秒量化。锁屏后只剩解锁钮。
  - `PlayerGestures.tsx` / `PlayerPointer.tsx` 触控手势与桌面指针层：手机/平板使用 `PlayerGestures`（`PanResponder`，铺在视频上、控制层之下，控制层是 `box-none`，空白处的触摸落到它），支持轻点、双击、0.5 秒长按加速、横滑进度与左右半屏竖滑亮度/音量（锁屏仅认轻点）。桌面端替换为 `PlayerPointer`：单击暂停（250 ms 双击消歧）、双击真实窗口全屏（`Window.setMode("fullScreen")` 与 `"modeChange"` 双向同步）、滚轮调音量（`wheelVolumeDelta`）、鼠标移动唤醒控制层与全屏空闲隐藏光标（`cursor: "none"`）。
  - `gesture-state.ts` 把相对变化换成目标值（起点在手势开始时取一次），对拖动进度与亮度/音量做量化以减少 HUD 重绘和原生 IPC，并驱动 `GestureHud.tsx`（进度“目标 / 时长”与增量、亮度 / 音量条、加速倍数）；手势中控制层收起，只留提示，松手后提示再留 0.6 秒。
  - `PlayerSettings.tsx` 播放设置：倍速（0.5～3）、清晰度（片源有几档时：“自动”后面写正在播的那一档，其余按档名列出，`components/player/quality.ts`）、画面（适应 / 填充 / 16:9 / 4:3）、解码（自动 / 软解）、跳过片头片尾（“设为当前”取当前位置，片尾取剩余时长）、章节列表（含内嵌章节时）、音轨（多于一条时）、音频夜间模式（`dynaudnorm`）、默认音轨语言与音频延迟、主字幕与纯文本副字幕（`secondary-sid`，含冲突/关闭联动）、主/副字幕语言偏好、字幕大小（小 / 标准 / 大 / 特大）、字幕底色（描边 / 半透明底）与字幕延迟，最后是“信息”（`components/player/stream-info.ts`：画面尺寸与帧率，视频编码、动态范围、位深、码率，视频解码器，音频编码、声道、采样率，音频解码器，丢帧，屏幕支持的 HDR）。
  - `EpisodePanel.tsx` 线路与选集：非全屏时在视频下方（`variant="page"`，页面的分区标题），全屏时在右侧面板里（`variant="panel"`，面板的小标题）。
  - `NowPlaying.tsx` 视频下方的影视封面（海报）、片名、“播放源名 · 集名”与资料行（有详情时年份、地区、类型、评分）；`AmbientBackdrop` 是铺在页面后面的氛围背景（剧照模糊 40、半透明，往下渐隐到底色；`Artwork` 的 `blur`）。
  - `DownloadPanel.tsx` 下载（播放页与详情页共用）：当前线路的选集芯片写下载状态，点按加入（失败的重新下载），分区标题右侧“全部下载”。
  - `CastPanel.tsx` 投屏：“设备”分区右侧搜索中为加载圈、搜完为重新搜索钮，设备是整宽行。
  - `player-keys.ts` 实体键盘（`keymap.bind`）：空格 / K 播放暂停、← / → 进退 10 秒（桌面端另含 J / L）、↑ / ↓ 音量（按住连续）、M 静音、N / Shift+N 下一集、`0`–`9` 百分比跳转、`[` / `]` 上/下一章节、F 全屏（`F11` 由 nsh 原生处理）；只在没有面板且没出错时绑定（投屏中安全路由到电视），面板里的方向键与空格留给面板。
  - `media-actions.ts` 通知栏、锁屏、耳机按键上的操作（播放器的 `media` 事件）：播放页按是否在投屏给出对象（本地播放器或电视），这里换成对它的调用，跳转限定在本集范围内。
  - 面板用 `ui/sheet.tsx` 的 `Panel`：全屏时与平板上从右侧滑出（不挡视频），手机竖屏时从底部（顶端拖动条，可下滑关闭）；点背景、返回键关闭，不放关闭钮。
- 字幕延迟与音频延迟（`components/player/delay.ts` → `ext/ntv-player/src/mpv/engine/`）：直接映射到 `libmpv` 原生的 `sub-delay` 与 `audio-delay` 属性，对文字、位图与 ASS 字幕统一生效，无需额外的渲染器包装或原地跳转。按 0.1 / 0.5 秒调、±10 秒；只在播放页里保留（换集后保持，离开清零），不记住：字幕不同步多是那一份片源的问题。
- 清晰度记的是偏好而不是某一档：选最高一档记 `highest`（以后有更高的档也取最高），选其余一档记它的高度（以后取不超过它的最高一档，都更高时取最低一档），“自动”为自适应。Rust 的 `libmpv` 层在 `ext/ntv-player/src/mpv/tracks.rs` 中实现（`choose_video_track_id` 从 `libmpv` 的 `track-list` 按分辨率和 `demux-bitrate` 选中对应 `vid`，自动时保持 `vid=auto`），换集后照样生效。
- 倍速、画面比例、解码模式、清晰度与字幕样式全局记住，跳过片头片尾按影视记住（`store/player-prefs.ts`）：设了片头的从片头之后开始（续播位置在片头之后时照常续播）；播到“剩余 ≤ 片尾”时直接进下一集（只跳一次，最后一集不跳）。
- 字幕由 `libmpv` 原生渲染到视频 `SurfaceView`：内置的 `libass` 绘制 ASS / SSA（特效、动画、位置）与带样式的文字字幕，位图字幕（蓝光 PGS、DVD VobSub、DVB）直接按原始坐标与比例叠加。创建视图时 `NtvPlayerView` 会把 Android 系统的 CJK 与 Latin 字体符号链接到应用缓存目录并作为 `sub-fonts-dir` 传给 `libmpv`，让 `libass` 无需 fontconfig 就能立刻正确渲染中日韩字形。TSX 只提供 `subtitleInset`（控制层显示时 56 点，在 `mpv/state.rs` 里换算为 mpv 720p 虚拟画布上的 `sub-margin-y`，下限 22）与 `subtitleStyle`（`sub-scale`、`sub-border-style`、`sub-back-color`、`sub-border-size`）。外挂字幕（插件在选集或 `resolve` / `resolver` 的结果里给的 `subtitles`，经 `domain/subtitle.rs` 整理：只认 `http(s)` 与 `smb`，支持 9 种格式——`srt`、`ass`/`ssa`、`vtt`、`sup`、`sub`、`idx`、`smi`/`sami`、`ttml`/`dfxp`、`lrc`——自动去重 VobSub `.idx`+`.sub` 对、最多 20 条，换来的优先）交给 `MpvEngine` 并以稳定的 `ext:<下标>` ID 列出。外挂字幕在**选中时才在后台线程（`ntv-sub-fetch`）懒加载**，经 `StreamBridge` 带上本集请求头或 SMB 凭据拉取（拉取或解析失败只写日志，绝不打断播放）：文本格式在 Rust（`ext/ntv-player/src/mpv/subtitle.rs`，基于 `encoding_rs`）里自动检测编码并转为 UTF-8（先判 UTF-8/UTF-16 BOM 与无 BOM UTF-16 周期特征，再对 GB18030/GBK、Big5、Shift-JIS、EUC-KR、Windows-1252 打分）再调用 `sub-add`，确保预编和 CI 自编 AAR 下中日韩字幕都不会乱码；VobSub `.idx` 会自动拉取同路径同伴 `.sub` 放进同一缓存目录（`sub_cache_dir`，换集与销毁时清空）。下载不缓存外挂字幕文件，投屏不带。
- 本集加载出时长之前，控制层只有上面一条、中间的加载圈与右下角的全屏钮；开播后缓冲持续 0.6 秒才显示加载圈。
- 手机上非全屏锁竖屏、全屏锁横屏；平板不限制方向。非全屏时都是上下排，不分左右栏：视频、封面与片名（资料行写年份、地区、类型、评分；文字与封面垂直居中）、简介、线路与选集、演职员（简介与演职员取媒体库插件的详情，加载失败时不显示）。整页是一个滚动视图，视频是它的第一块：竖排时视频贴顶整宽、整页不滚（`scrollable` 只在平板横放时打开），下面的内容放在自己的滚动视图里填满视频下方（不用 `position: sticky`：nsh 的内容裁剪按没钉住时的位置判断 sticky 里面的视图，页面滚远后新出现的控制层建不出来；视频与内容重叠时手势层也挡不住底下选集的原生按压）；平板横放时视频是页边距之间的大圆角块（宽度占满页边距之间，高度按 16:9、不超过第一屏扣掉状态栏、顶上间距与露出的一截），随页面滚动；全屏时这一块铺满整屏、页面回到顶上且 `scrollable` 关掉。几种版式只改尺寸、类名与样式，视频始终是同一个节点，旋转、进出全屏不重新加载。返回钮：平板非全屏时一直显示，竖放、横放都钉在视频左上角（控制层在那里留空位），不用先点视频；手机上与全屏时在控制层里，点视频显示控制层时才出现（不挡画面）。平板横放、非全屏时视频占了第一屏的大半，在视频上竖滑是滚动页面：手势层不拦原生滚动（`onShouldBlockNativeResponder` 返回 false），竖向拖动由页面接走，亮度与音量只在全屏时竖滑调；其余版式手势层一旦开始就不让给页面的滚动（`onPanResponderTerminationRequest`），亮度与音量按按下的位置在视频里的左右半边分。
- 续播与重试都用「本集加载完成后跳转一次」（`pendingSeek`）；本集加载前不记录历史。剩余不到 15 秒视为看完，续播从下一集开头开始。换线路时尽量停在同一集。

## ntv-smb（`ext/ntv-smb`）

SMB 客户端，ntv-native（插件的 `smb.list`）与 ntv-player（播放器读文件）都依赖它，链接进应用的只有一份、连接池也只有一个。协议由纯 Rust 的 [smb2](https://crates.io/crates/smb2) 实现（SMB 2/3、签名与加密、NTLM，不支持 SMB1），跑在 smol 运行时上，对外是同步函数（`futures::executor::block_on`），调用方放在自己的线程上。

| 文件 | 内容 |
|---|---|
| `address.rs` | `smb://主机[:端口]/共享名/路径`：百分号解码、主机小写，地址里写账号密码的不收（会进历史与下载记录） |
| `credentials.rs` | 账号：选集的 `Authorization: Basic` 请求头或插件给的用户名密码，没有时为访客；`Debug` 不打密码 |
| `client.rs` | 连接池：每个“服务器 + 账号”（用户名与密码：会话只给自己也登录得上的调用方复用；单飞异步登录合并并发请求且不阻塞执行器线程，登录被拒后记 10 分钟、期间不联网直接报登录失败，密码错的播放源不会把账号锁住）一个 `Session`，持有无锁的 `Connection`、已连上的共享 `Arc<Tree>`（单飞连接共享），以及只用于首次连共享和 DFS 转介（`STATUS_PATH_NOT_COVERED`）的异步锁 `SmbClient`。列目录与打开文件经 `Connection::clone()` + `Arc<Tree>`（`Tree::open_directory_reader`、`Tree::open_file_reader`）**无锁并行**执行；列目录经 `DirectoryReader` 分批流式读取并在达到 `MAX_ENTRIES`（10,000）时立即关闭句柄；smb2 自己重连（只重放读、列目录），断线或句柄失效时剔除旧会话/共享并重试一次 |
| `reader.rs` | 高吞吐按位置读取器（`SmbFile`）：两层优化——单次调用内并发拆块读取（超出协商的 `MaxReadSize` 时单波最多 16 个并发 SMB2 READ）与带 epoch 守卫的自适应顺序滑动窗口后台预读（512 KiB 块，最多 4 个在途 / 3 MiB 窗口 / 4 MiB 缓存；随机探测零预读开销，按完整块可用性门控派发以防小步解复用读取切碎，跳转递增 epoch 立即取消陈旧预读） |
| `error.rs` | 出错原因（中文）：登录失败、没有权限、找不到、文件 / 目录不对、连不上（可重连再试）、其他 |
| `live_tests.rs`、`mock_tests.rs` | 对着真服务器的测试（`live_tests.rs`，设了 `NTV_SMB_TEST` 才跑）与本地假 SMB2 服务器集成测试（`mock_tests.rs`，见 testing.md） |

## ntv-torrent（`ext/ntv-torrent`）

独立的 P2P BitTorrent（`librqbit 9.1`）与外部 Stremio Streaming Server 原生模块，作为 `Torrent` 导出给 TSX（[stremio.md](stremio.md)），将 Tokio/DHT/uTP/`aws-lc-rs` 依赖树与 `ntv-native`、`ntv-player` 隔离。其 Tokio 运行时与 `librqbit::Session` 仅在首次播流或探测外部服务时懒初始化，应用启动调用 `Torrent.configure` 不起线程；`Torrent.configure` 在 NSH 引擎线程一次性解析缓存目录并存入 `ACTIVE_CONFIG`（默认 `<nsh_core::cache_dir()>/torrent-cache`、`data_dir` 回退，避免 Tokio 工作线程读不到线程局部目录或占用漫游配置目录）；TLS 初始化前幂等安装 `rustls::crypto::ring::default_provider()` 以确保 `ring` 与 `aws-lc-rs` 安全共存。`SanitizingStorageFactory`（`storage.rs`）包装 `librqbit` 的 `FilesystemStorageFactory`，将 Windows 非法种子文件名（`: ? * " < > |`、控制字符、末尾点/空格、DOS 保留设备名及大小写冲突）确定性映射为安全的落盘路径，同时保留原生稀疏文件 I/O 与原始展示名。内置模式经仅绑定回环的 HTTP/1.1 Range 服务端（`127.0.0.1:0`，每会话 128 位随机 URL 令牌，支持 `200`/`206`/`416`/`403`）流式读取 `FileStream`，LRU 淘汰时先从 `librqbit::Session` 移除种子释放句柄再删目录（`cache.rs`）；`App.tsx` 监听 `lifecycle()`，切入 `"background"` 且未处于播放或投屏状态时自动暂停内置句柄。

## ntv-player（`ext/ntv-player`）

Android 与 Windows 播放统一由 Rust 中严格非 GPL（LGPL）的 `libmpv` 引擎驱动（`ext/ntv-player/src/mpv/`），Android 上通过 `dlopen` 动态加载 `android/mpv/ntv-libmpv.aar` 中的 `libmpv.so`，Windows 上通过受限 `LoadLibraryExW` 动态加载 `libmpv-2.dll`。Media3 **不再用于视频播放**，在 Android 上仅保留用于离线 `DownloadManager`、`SimpleCache` 与 `DataSource` 管道（`OkHttpDataSource`、`TransferDataSource`、`SmbDataSource`、`DiscDataSource`）。

Rust 在 Android 上经 `ext/ntv-player/src/android/` 用 `#[native_components(android)]` 注册组件 `ntv.player`（创建 `com.ntv.player.NtvPlayerView`：`SurfaceView` + 包装 `MpvEngine` 与 `AndroidPlayerHost` 的 `AndroidEngine`），在 Windows 上经 `ext/ntv-player/src/windows/` 用 `#[native_components(windows)]` 注册 `ntv.player`（以 DirectComposition 合成模式实现 `nsh_platform_windows::NativeComponent`，配合 `MpvEngine`、`WindowsPlayerHost` 与 `crate::gateway`）。`MpvEngine` 发出的事件（JSON）统一投递到平台 UI/引擎线程原样交给 NSH。`Downloads.available()` 与 `Cast.available()` 暴露平台可用性（Android 为 `true`，v1 桌面端为 `false`）。

| 属性 | 类型 | 说明 |
|---|---|---|
| `media` | object \| null | 这一集（`PlayMedia`，`src/media.rs`）：`{ url, headers, key, connections, renewable, expiresAt, subtitles, streamHint?, live? }`，null 停止。单文件（HTTP/HTTPS、WebDAV、`TransferHub` 网盘、SMB2/3、`SimpleCache` 离线下载、蓝光/DVD 原盘、回环 `ntv-torrent` 流）经自定义 `ntv://<id>/<hint>` 协议直连 `libmpv`（`StreamBridge.java` + `mpv_stream_cb_add_ro`，直接向 `DirectByteBuffer` 写入，并对 `seek(0)` 探针零开销返回 0），优先按 `key` 命中 `SimpleCache`，需要多连接或可续期时走分段并发传输。直连协议（`rtmp://`、`rtsp://`、`rtsps://`、`ftp://`、`ftps://`）直接交由 `libmpv`；无扩展名 HTTP(S) 在 `streamHint: "auto"` 下探测前 512 字节与 `Content-Type` 区分 HLS/DASH 与渐进式单文件。HLS（`.m3u8`）与 DASH（`.mpd`）经仅监听回环的 `LocalMediaProxy.java`（`127.0.0.1:0`）桥接，保留 Rust HLS 去广告（`ads::strip`）、RFC 3986 键对齐的 `SimpleCache` 离线命中、重定向后地址（`exo_redir`/30x）、跨源凭据剥离、精确 `Content-Range` 总长解析与 keep-alive 安全约束、2 次瞬时上游重试以及有界点播 HLS 分片预取（`SegmentPrefetcher`：提前 2 片、单片上限 4 MiB、单会话上限 8 MiB）。同一个 `key` 只换了地址或请求头时是续期：`NtvPlayerView` 原地通知 `TransferHub.renew`，不重载 `libmpv` |
| `paused` | boolean | 默认 `false` |
| `rate` | number | 播放速度（限 0.25～4.0），默认 1；换集后保持 |
| `decoderMode` | string | `"auto"`（默认：`hwdec=mediacodec,mediacodec-copy` + `vd-lavc-software-fallback=yes`，三级回退：对 H.264/HEVC/VP8/VP9/AV1/MPEG-2 优先走 Android NDK `AImageReader` EGL 零拷贝 `mediacodec`，不可用时回退帧拷贝 `mediacodec-copy`，硬件不支持规格或编码时再自动回退 FFmpeg/`dav1d` CPU 软解）或 `"software"`（`hwdec=no`，纯 CPU FFmpeg + `dav1d` 软解）；支持实时切换并全局记住 |
| `subtitleDelay`、`audioDelay` | number | 字幕延迟、音频延迟（秒，正数为晚出现，限 ±10），默认 0，直接映射到 `libmpv` 的 `sub-delay` / `audio-delay`；换集后保持 |
| `quality` | string \| number | 清晰度偏好：`auto`（默认）、`highest` 或高度（如 720），由 `mpv/tracks.rs` 映射到 `libmpv` 的 `vid` |
| `subtitleStyle` | object | `{ scale, box }`：文字字幕的字号倍数（`sub-scale`，0.5～2）与半透明底盒（`sub-border-style=background-box` / `sub-back-color`）或黑描边；位图字幕与带样式的 ASS 保持原脚本样式 |
| `subtitleInset` | number | 字幕距组件底边要让出的高度（点），默认 0；在 `mpv/state.rs` 中换算为 mpv 720p 虚拟画布上的 `sub-margin-y`（下限 22） |
| `resizeMode` | string | `fit`（`panscan=0`、`video-aspect-override=-1`）、`fill`（`panscan=1`，在 SurfaceView 内等比铺满裁切）、`16:9` / `4:3`（`panscan=0`、`video-aspect-override="16:9"\|"4:3"`） |
| `audioNightMode` | boolean | 在 `af` 上启用 FFmpeg `dynaudnorm` 动态范围压缩（`audio-spdif` 源码直通激活时自动旁路） |
| `audioPassthrough` | object | `{ mode: "off" \| "auto" \| "custom", codecs: ("ac3" \| "eac3" \| "dts" \| "dts-hd" \| "truehd")[] }`：跨平台 `libmpv` `audio-spdif` 源码直通（`mpv/state.rs` `resolve_audio_spdif` + 运行时 `audio-reload`）。Android 端经 `AudioPassthroughProbe.java` 监听 `AudioDeviceCallback` 实时上报 HDMI/ARC/eARC 功放能力（`HostPassthroughSupport::Probed`），Windows 端由 WASAPI 协商透传（`HostPassthroughSupport::NegotiatedByAo`）；非 `1×` 倍速自动回退 PCM；实时直通状态（`audio-out-params` `spdif-*`）与探测能力经 `info` 上报 |
| `session` | object \| null | 正在播放的信息 `{ title, subtitle, hasNext }`：给了就接系统的媒体会话与后台播放服务（见下面“后台播放”），null 收起 |
| `cast` | object \| null | 投屏中电视的状态 `{ state, position, duration, deviceName }`：媒体会话改为显示、控制电视；null 为本地播放 |

命令：`seek(seconds)`；`selectTrack({ type: "audio" | "text", id })`（字幕 id 为空即设 `sid=no`）；`addSubtitles(subtitles)`（播放中途动态追加去重后的外挂字幕，如带 `isolateHeaders: true` 与 gzip + `format: "auto"` 嗅探的 Stremio/OpenSubtitles 字幕，不重载视频）；`captureCover(key)`（经 `MpvEngine::capture_cover` `screenshot-to-file` 截取当前视频帧并由 `CoverExtractor.finalizeCapturedCover` 持久化为自定义封面，完成后触发 `coverCaptured`）；`brightness(0～1)`（只改本窗口，负数恢复跟随系统，离开播放页时自动恢复）；`volume(0～1)`（系统媒体音量）。事件：`loadStart`、`load`（`{ duration, size }`）、`progress`（`{ currentTime, duration }`，500 ms 节流）、`buffer`（`{ isBuffering }`）、`error`（`{ message, code, status?, reason? }`：`mpv/errors.rs` 优先保留来自 `StreamBridge` / `LocalMediaProxy` 的结构化诊断以带出 HTTP 状态码、SMB 与光盘原因，其余把 `libmpv` 错误归类到 `lib/playback-error.ts` 认识的 `ERROR_CODE_*`）、`end`、`tracks`（`{ audio, text, textOff, video }`，轨道 id 为本集内有效的 `a:<aid>`、`s:<sid>`、`ext:<index>`；`video` 为能选的各档高度从高到低，只有一档时为空）、`info`（由 `mpv/tracks.rs` 的 `InfoEmitter` 汇总：有 `container_fps > 0` 时忽略 `estimated-vf-fps`，码率与估算帧率节流至 ≥ 2 秒、编码/HDR/解码器等结构变化立即上报并去重 JSON：分辨率、帧率、编码、HDR 动态范围、位深、码率、解码器名（`MediaCodec (mediacodec)`、`MediaCodec (mediacodec-copy)`、`D3D11VA (d3d11va)`、`DXVA2 (...)`、`NVDEC (...)`、`Vulkan (...)`、`FFmpeg (<codec>)`、`dav1d (SW)`）、丢帧（`decoder-frame-drop-count` + `frame-drop-count`）及 Android `Display.HdrCapabilities` 报告的屏幕 HDR 能力）、`videoHash`（`{ hash, size }`：对可跳转单文件异步计算的 OpenSubtitles 64 KiB 头尾哈希）、`coverCaptured`（`{ key, ok, error? }`）、`levels`（`{ brightness, volume }`，100 ms 合并）、`media`（`{ action: "play" | "pause" | "next" }`、`{ action: "seek", position }`、`{ action: "skip", delta }`）、`expired`（这一集分段传输的链接过期，等 TSX 交回新地址）。播放中保持亮屏。

**四层封面引擎（`ext/ntv-player/src/covers.rs` + `CoverExtractor.java`）**：以 `Covers` 模块导出给 TSX 并经 `ntv-cover://<key>` 全局渲染（`lib/covers.ts` + `lib/remote-image.ts`）。采用双层落盘（`<cacheDir>/ntv-covers/` 下 128 MiB LRU 淘汰的自动缓存层与 `<filesDir>/ntv-covers/` 下永不淘汰的自定义层，强制校验 `[a-zA-Z0-9_-]{1,128}` 键名、文件魔数与体积上限，并受控于有界后台工作池；桌面宿主在派发到工作池前于引擎线程同步捕获 `nsh_core::cache_dir()` 与 `nsh_core::data_dir()`）：第 1 层通过 SMB 或带跨源凭据剥离的 OkHttp 拉取伴随封面，第 2/3 层通过 Android `MediaMetadataRetriever` 与 Media3 `DataSourceMediaDataSource` 读取内嵌 `attached_pic` 或提取 12% 进度缩放关键帧（`finally` 中严格释放 retriever 与 DataSource），第 4 层将相册选图与播放页 `captureCover` 截图按 EXIF 方向规范化为 ≤ 640px JPEG（q82）自定义封面。

**渲染、JVM 契约与格式覆盖**：
- **JVM 注册（软解模式也必须调用）**：首次 `mpv_initialize` 之前，`mpv/ffi.rs` 必须调用 `av_jni_set_java_vm(JavaVM*, null)`——`mpv` 的 Android 视频输出（`vo_android_init` 经 `ANativeWindow_fromSurface` 转换 `wid`）、`ao_audiotrack` 与 MediaCodec 都依赖已注册的 `JavaVM*`。
- **`SurfaceView` 生命周期**：视频经 `SurfaceView` 输出，使用 `vo=gpu-next,gpu`、`gpu-context=android`、`opengl-es=yes`（CI 自编 AAR 自动启用 `libplacebo` `gpu-next` 与内置杜比视界 P5/P7/P8 IPT-PQ 重塑；`v1.1.11` 预编 AAR 透明回退到 OpenGL ES `vo=gpu` + BT.2390 HDR→SDR 色调映射；开启 `target-colorspace-hint=yes`）。`surfaceCreated` 时 `MpvEngine` 为 `android.view.Surface` 创建 JNI `GlobalRef` 作为 `wid`（`int64`，不是 `ANativeWindow*`）；`surfaceChanged` 更新 `android-surface-size`；`surfaceDestroyed` 必须同步执行 `vo=null` 与 `wid=0` **之后**才释放 `GlobalRef`，确保 EGL 不会往已销毁的 Surface 绘制，且息屏后后台音频照常播放。
- **完整非 GPL FFmpeg + `dav1d` 解码（`ao=audiotrack,opensles`）**：覆盖网易爆米花（Filmly）同级格式——22 种视频容器/光盘格式与完整 LGPL FFmpeg + `dav1d` 软解（H.264 8/10-bit/Hi10P、HEVC 8/10/12-bit、AV1（`dav1d`）、VP6/8/9、VC-1、WMV1/2/3、RealVideo RV10–40、MPEG-1/2/4、ProRes、Theora，CI 自编的 FFmpeg 7.1 另含 VVC/H.266 与 Enhanced-FLV；TrueHD/MLP、DTS/DTS-HD、AC-3、E-AC-3、LPCM、RealAudio Cook/Sipro、WMA、FLAC、ALAC、Opus、Vorbis、AAC、MP3）。`auto` 模式下（`hwdec=mediacodec,mediacodec-copy`）MediaCodec 对 H.264/HEVC/VP8/VP9/AV1/MPEG-2 优先启用 `AImageReader` 零拷贝硬解（`mediacodec`），不可用时回退帧拷贝硬解（`mediacodec-copy`），遇到硬件不支持的编码或规格再经 `vd-lavc-software-fallback=yes` 自动回退 CPU 软解；`software` 模式强制 `hwdec=no`。音轨名带编码与声道（`mpv/tracks.rs`，如 `"英语 · TrueHD 7.1"`）。

**Rust `mpv` 模块（`ext/ntv-player/src/mpv/`）与平台适配层**：整个播放引擎核心保持平台无关并在所有目标上编译与单测，经 `PlayerHost` 端口（`host.rs`：平台 mpv 选项、自动 `hwdec` 策略、视频目标绑定/缩放/解绑/复位、事件/进度/状态分发、流注册与取消、外挂字幕拉取、上游错误诊断、封面落盘）与各操作系统适配层解耦：
- `engine/`（平台无关核心）：`mod.rs`（`MpvEngine` 门面、属性/命令接口及确定性幂等关闭 + `Drop`）、`shared.rs`（`EngineState`、`MpvCallGate`/`MpvCallGuard` 排空门控、选项/请求头/字幕样式辅助）、`events.rs`（`ntv-mpv-events` 事件循环与属性观察）、`subtitles.rs`（后台 `ntv-sub-fetch` 懒加载与缓存清理）、`cover.rs`（后台 `screenshot-to-file` 截帧）。
- `ffi.rs`：平台无关的 `libmpv` 2.2+ C ABI 与 `mpv_node` 转换，按平台动态加载——Android 通过 `dlopen("libmpv.so")` 加载并注册 `av_jni_set_java_vm`；Windows 通过 `libloading` 调用受限 `LoadLibraryExW`（`LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32`）按 `NTV_LIBMPV_PATH` → `<exe_dir>\libmpv-2.dll` →（仅 debug 构建）`<cwd>\.nsh\mpv-windows\libmpv-2.dll` 查找，发行版绝不搜索 `PATH` 或当前工作目录。
- 领域与协议模块：`mod.rs`（`ntv://` URI 解析）、`state.rs`（属性/边距换算及 `ANDROID_AUTO_HWDEC` / `WINDOWS_AUTO_HWDEC`）、`subtitle.rs`（CJK 编码检测 + UTF-8 转码 + VobSub 同伴地址推导）、`tracks.rs`（轨道菜单/清晰度/章节/遥测）、`errors.rs`（错误归类）、`stream.rs`（OpenSubtitles 64 位哈希 + Android `StreamContext` `mpv_stream_cb_add_ro` 自定义 `ntv://` 桥，单次 JNI 读取限 256 KiB 以迅速响应取消）。
- Android 适配层（`ext/ntv-player/src/android/`，`cfg(target_os = "android")`）：`mod.rs`（`#[native_components(android)]` 注册与 `NativeComponent` 属性/命令分发）、`host.rs`（实现 `PlayerHost` 的 `AndroidPlayerHost` 与管理 `Surface` `GlobalRef` 生命周期的 `AndroidEngine`）、`jni_player.rs`（`NtvPlayerView` JNI 入口）、`jni_bridges.rs`（`AdFilter`、`CastProxy`、`Smb` JNI 入口）。
- Windows 适配层（`ext/ntv-player/src/windows/`，`cfg(target_os = "windows")`）：`mod.rs`（`#[native_components(windows)]` 注册、以 DirectComposition 合成模式实现 `nsh_platform_windows::NativeComponent` 的 `WindowsPlayer`，在首次非零 `placed()` 时延迟初始化 `MpvEngine`，经后台 `ntv-media-load` 线程接入 `crate::gateway`，支持每显示器 DPI `subtitleInset` 换算、`volume`/`mute` 命令与无竞态销毁序列）、`visual.rs`（复用 NSH `Portal` 模式的 `outer -> inner` 裁剪/圆角/透明度视觉树与显式 COM `IUnknown` 引用计数管理，确保 TSX 控制层/菜单/弹窗无 Win32 airspace 遮挡地叠在视频之上）、`host.rs`（`WindowsPlayerHost`：`vo=gpu-next,gpu`、`gpu-context=d3d11`、`d3d11-output-mode=composition`、`d3d11-composition-size`、`hwdec=auto-safe` 启用零拷贝 `d3d11va`、`ao=wasapi`、观察 `display-swapchain`/`vo-configured` 并在 `MPV_FORMAT_NONE` 或未配置时清零、经 `gateway::fetch_subtitle` 拉取外挂字幕，以及经 `CoverStore` 落盘截取封面）、`dirs.rs`（在 `Texts::set_language` 捕获引擎线程的缓存/数据目录以对齐 `covers.rs` 路径）与 `protocol.rs`（TSX 属性/命令解析、字幕队列合并与请求头隔离）。需 `libmpv` `v0.41.0+` 以支持 `d3d11-output-mode=composition` 与 `display-swapchain`。

**Java 胶水（`ext/ntv-player/android/java/com/ntv/player/`）**：`NtvPlayerView`（SurfaceView 生命周期、属性/命令/事件、libass 系统 CJK/Latin 字体符号链接、`PlaybackSession.StateSource`）、`StreamBridge`（基于 `Http.cachedReadOnly` + `DiscDataSource` 的 `ntv://` JNI 回调、64 KiB 小幅前跳排空与外挂字幕字节拉取）、`LocalMediaProxy`（仅回环 `127.0.0.1:0` 的 HTTP/1.1 本地桥，负责本地 HLS 去广告改写与 DASH 分片代理并命中 `SimpleCache`）、`AudioFocusGuard`（Android 音频焦点与 `ACTION_AUDIO_BECOMING_NOISY` 处理）、`PlaybackSession` / `NtvPlaybackService`（媒体会话、前台服务与唤醒/Wi-Fi 锁，经 `StateSource` 与具体播放器引擎解耦）、`Levels`（亮度与音量）、`AdFilter`（HLS 去广告 JNI 入口）、`Downloads` / `NtvDownloadJob` / `NtvDownloadService` / `DownloadNotice` / `AdFreeDataSource`（Media3 离线下载）、`CastProxy` / `ByteRange`（DLNA 投屏代理与组播锁）、`Http`（共享 OkHttp 客户端与只读 `CacheDataSource` 工厂）、`Media`（选集与外挂字幕 JSON 解析）、`Smb` / `SmbDataSource`（SMB2/3 共享）、`Updater` / `NtvInstallReceiver`（应用内 APK 更新）、`Texts`（Java 侧多语言文案）、`NtvInit`（启动 Context、后台缓存/下载预热、Activity 可见性）、`disc/`（蓝光与 DVD 光盘）、`transfer/`（分段并发传输）。

HTTP 一律走 OkHttp（`media3-datasource-okhttp`，`StreamBridge`、`LocalMediaProxy`、`Downloads`、`CastProxy` 与 `Updater` 共用 `Http.CLIENT` 与 16 连接池、空闲保活 2 分钟）：重定向跳到别的源（协议、主机或端口与最初的地址不同）时，网络拦截器去掉 `Authorization`、`Cookie`、`Proxy-Authorization`，网盘的凭据不会随重定向带到 CDN 或别的站；同源的照常带，http 与 https 之间的重定向照常跟随。没给 User-Agent 时用系统的（`http.agent`）；TLS 先用现代套件，握不上时退到兼容套件（老资源站）。`libmpv` 在 ART Java 堆之外独立管理原生解复用缓冲（`demuxer-max-bytes=64MiB`、`demuxer-max-back-bytes=32MiB`、`demuxer-readahead-secs=50`、`cache-pause-wait=2` 与 `demuxer-lavf-o` 分片重试/重连选项）。

**SMB**：一集的地址是 `smb://` 时，`Http.network` 把网络这一层换成 `SmbDataSource`（凭据取选集的 `Authorization: Basic`，没有时为访客），于是播放（经 `StreamBridge`）、外挂字幕拉取、下载与投屏中转（`smb://` 一律经代理，电视不认）都读得到，光盘层照常套在外面。`SmbDataSource` 经 JNI（`Smb.nativeReadDirect` → `src/smb.rs` → `ntv-smb`）向可复用的 1 MiB `DirectByteBuffer` 直接写入（Rust 侧通过 `GetDirectBufferAddress` 零拷贝落缓冲），去掉中间 Rust 堆分配与 JNI `SetByteArrayRegion` 拷贝，同时把 SMB2 流水线与自适应顺序预读交给 `ntv-smb`。出错时 Rust 抛 `Smb.SmbException`（按应用语言写的原因），`StreamBridge` 把它放进 `error` 事件的 `reason`，播放页直接显示。

**分段并发传输**（[transfer.md](transfer.md)，`com.ntv.player.transfer`）：网盘按单条连接限速，单个文件要多条连接（`connections > 1`）或能续期时，`Http.network` 把网络这一层换成 `TransferDataSource` → `TransferHub`：文件切成池化的 2 MiB `byte[]` 块（`BlockPool`），几条 HTTP/1.1 连接在 `Stream.lock` 外把 socket 数据直接写进独占块，读者在钉住的块上无锁快读，带慢启动与 level-0 有界探测夹紧、重定向后 CDN 地址缓存（`urlVersion`）、跳转后让出连接、读者走开后暂留 10 秒、断线续传、429/5xx 限流退避与加法恢复，内存按 Java 堆上限定预算（1/4，32～64 MiB）；同一个文件的播放、下载与投屏中转共用拉回的块。不支持分段的站退回普通读取。直链过期时停下等续期（最多 30 秒）。不依赖 Android，桌面 JVM 上有测试（`android/test-transfer.mjs`）。

### 蓝光与 DVD 光盘（`android/java/com/ntv/player/disc/`）

蓝光原盘（散放的 `.m2ts`、`BDMV` 文件夹、UDF ISO 镜像）与未加密 DVD 原盘（`VIDEO_TS` 文件夹、UDF / ISO-9660 ISO 镜像）统一在数据源层处理（`StreamBridge` 里的 `DiscDataSource`），让缓存、分段并发传输、下载与续期始终工作在原始镜像的字节区间上：

- **共享 `SectorCache`**（`SectorCache.java`）：256 KiB 对齐 LRU 窗口缓存（最多 8 个窗口 / 2 MiB 内存，按文件总长夹紧绝不越过 EOF），由 `Udf`、`Iso9660` 与 `Mpls` 共用，把跨 HTTP/SMB 的几十到几百次串行 2 KiB 描述符读取合并成寥寥数次大块区间读取。
- **M2TS**（`M2ts`）：每个 192 字节的蓝光源包是 4 字节 `TP_extra_header` 到达时间戳加 188 字节 TS 包。`DiscDataSource` 按包号换算位置，并用 `M2ts.Stripper`（65,280 字节 / 340 个源包的缓冲剥离器）在内存中剥掉 4 字节头，向上呈现标准可跳转的 188 字节 MPEG-TS，而底层数据源始终只见原文件区间。
- **蓝光 ISO 与 `.mpls` 播放列表**（`Udf`、`Mpls`、`DiscLayout`）：自研只读 UDF 解析器（ECMA-167 / OSTA UDF，含蓝光 2.50 元数据分区、普通与扩展文件条目、短 / 长 / 扩展分配描述符、内嵌数据与续接描述符）配合自研 Apache-2.0 蓝光 `.mpls` 二进制解析器（`Mpls.java`：`MPLS0100`/`0200`/`0300`）。`DiscLayout` 扫描 `BDMV/PLAYLIST/*.mpls`，选取总时长最长的播放列表（45 kHz `IN_time`/`OUT_time` 滴答，跳过多视角重复），将无缝分支的多段 `.m2ts` 按 192 字节包对齐无缝拼接成一条虚拟流，并提取 `STN_table` 流元数据（视频、主/次音频、PGS/TextST 字幕的 MPEG-TS PID 与 3 字母 ISO 639-2 语言码，经 `DiscDataSource.Probe` → `StreamBridge.trackLanguages` → `mpv/tracks.rs` 按 `demux-id == PID` 为缺少语言标签的内嵌音轨与字幕自动补齐语言名）；无播放列表或损坏时优雅回退到最大的 `BDMV/STREAM/*.m2ts`。加密的蓝光原盘（AACS，解密前源包无 TS 同步字节）报 `DiscException`（`disc.encrypted`）。
- **未加密 DVD ISO 与 ISO-9660 回退**（`Udf`、`Iso9660`、`DiscLayout`、`Kind.DVD`）：先经 UDF（1.02+）查找 `VIDEO_TS`，在缺少 UDF 描述符或混合桥接镜像 UDF 损坏时自动回退到自研 Apache-2.0 **ISO-9660（ECMA-119）** 解析器（`Iso9660.java`：第 16 扇区主卷描述符 PVD、扇区边界零填充、`;1` 版本后缀剥离、Level-3 多区段合并）。将最大主标题集（`VTS_XX_[1-9].VOB`，跳过 `VIDEO_TS.VOB` / `VTS_XX_0.VOB` 菜单，无标题集时回退最大 `.vob`）拼接为单条可跳转的原始 MPEG-PS 字节流。所有镜像描述符均按不可信输入处理：长度与块号按无符号读出并校验，损坏时只报 `DiscException`。
- **认格式**：可识别的非光盘容器扩展名（22 种视频/音频/播放列表扩展名，`.iso`、`.m2ts`、`.mts` 除外）不探测；`.m2ts` / `.mts` / `.iso` 或无扩展名地址（如网盘 `fid:`）在首次打开时读开头 **64 KiB**（`DiscLayout.PROBE_BYTES`，32 个光盘扇区，完整覆盖混合 ISO-9660 + Joliet + UDF 桥接镜像的第 16～31 扇区卷识别序列），同一集共用 `DiscDataSource.Probe` 结果。无扩展名文件从偏移 0 首次打开（未限定长度或 ≥ 64 KiB）时直接复用上游流探测，若为普通文件则保持上游打开并重放已读的 64 KiB，省掉重复 HTTP/SMB 打开。
- **流解码**：`libmpv` / FFmpeg 原生解复用并解码全部蓝光 HDMV 流（TrueHD、DTS-HD、E-AC-3、LPCM、PGS、VC-1、H.264、HEVC）与 DVD 流（MPEG-2、AC-3、LPCM、VobSub），无需自定义提取器（`StreamBridge` 为 `.iso` 生成 `ntv://` URI 时不带 `.iso` 后缀提示，让 FFmpeg 直接按魔数区分 MPEG-TS 与 MPEG-PS）。
- **原盘文件夹与投屏**：`media.classify` 将含 `BDMV` 或 `VIDEO_TS` 的目录标为 `disc: true`；内置 WebDAV 与 SMB 插件把 `BDMV/STREAM` 解析为最大 `.m2ts`，把 `VIDEO_TS` 解析为最大主标题集的 `VTS_XX_[1-9].VOB`。投屏拒绝 `.iso` 镜像（电视不认 UDF/ISO-9660），`.m2ts` 与 `.vob` 交由电视解码。

测试：`test-disc.mjs`（桌面 JVM，针对轻量内存 Media3/Uri 桩编译 `DiscDataSource`，样本在 `tests/fixtures/disc`：`main.m2ts`、`bd.iso`、`dvd.iso`）；真机验证见 [testing.md](testing.md#蓝光与-dvd)。

### Android 库清单（`ext/ntv-player/android/AndroidManifest.xml`）

nsh.json 只能配权限，声明不了服务；但 nsh 打包时会把 AAR 里清单的 `<service>`、`<provider>`、权限合并进应用清单。所以 Java 胶水打成 AAR（`android/build-glue.mjs` 生成 `glue/ntv-player-glue.aar`），清单里有：

- `NtvInit`（ContentProvider，`${applicationId}.ntv-init`）：NSH 应用不跑库的 Application 类，库在进程启动时靠它拿 Context；顺带在后台打开下载缓存，并登记 Activity 生命周期记下应用是否可见（前台服务、用户发起的作业只能在可见时启动）；
- `NtvPlaybackService`（`foregroundServiceType="mediaPlayback"`、`stopWithTask`）与 `FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`WAKE_LOCK` 权限：后台播放与投屏；
- `NtvDownloadJob`（`BIND_JOB_SERVICE`）与 `RUN_USER_INITIATED_JOBS` 权限：Android 14 起的下载；
- `NtvDownloadService`（`foregroundServiceType="dataSync"`）与 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC` 权限：Android 13 及以下的下载。

改不了的：nsh 的 `AppActivity` 的属性（如画中画的 `supportsPictureInPicture`）。nsh 自己合并清单，只收权限与 `<service>`、`<provider>` 等组件，不改已有 Activity 的属性，所以画中画做不了（系统要求 Activity 在清单里声明支持），要等 nsh 能在 `nsh.json` 里配置。

### 后台播放（`PlaybackSession` + `NtvPlaybackService` + `AudioFocusGuard`）

- **媒体会话**：每个播放视图一个系统的 `MediaSession`（平台 API，不引入 media3-session：它带资源文件，nsh 打包不编译 AAR 资源），通过 `PlaybackSession.StateSource` 与任何具体播放器引擎解耦（由 `NtvPlayerView` 基于 `MpvEngine` 的状态快照实现）。TSX 给了 `session` 就激活，通知栏、锁屏、耳机按键可控制；Android 13 起媒体控制的按钮取自会话的 `PlaybackState`（播放 / 暂停、拖动进度、下一集，后退 / 前进 10 秒是自定义动作），之前的版本用通知上的按钮。媒体通知不需要通知权限。
- **前台服务**：会话激活时启动 `mediaPlayback` 前台服务（那时用户刚打开播放页，应用可见），挂媒体通知，让进程在后台、息屏时不被冻结；引擎线程照常跑，播完自动下一集、记历史、投屏轮询都继续。暂停时也保持前台（之后从通知恢复不必从后台再启动前台服务，Android 12 起不允许），离开播放页才停；划掉任务时随之停止，本地播放暂停。
- **唯一来源**：通知与会话上的操作、以及音频焦点被长期拿走或拔耳机时，都作为 `media` 事件交给 TSX，播放页按本地或投屏去做（`components/player/media-actions.ts`），播放状态只由 TSX 的 `paused` 决定。
- **音频焦点与唤醒锁**：`AudioFocusGuard` 管理 Android `AudioFocusRequest` 与 `ACTION_AUDIO_BECOMING_NOISY`（拔出耳机/断开蓝牙）：永久失焦或拔耳机时向 TSX 发 `pause` 的 `media` 事件；短暂失焦时在 `MpvEngine` 内暂停（`transient_paused`）或压低音量（`volume=20`），不改动 TSX 的 `paused` 属性。`PlaybackSession` 在本地播放或投屏活跃期间持有 `PARTIAL_WAKE_LOCK` 与 `WIFI_MODE_FULL_HIGH_PERF` 锁（`ntv:playback`），暂停或停止时释放。
- **投屏**：本地播放器暂停着（并放弃音频焦点），会话改为显示与控制电视；电视在连接、加载、播放时持有唤醒锁与 Wi-Fi 锁（息屏时轮询电视、播完续投、需要中转的分片都靠它们；电视暂停或停下时放开）。

### 下载（`Downloads` 模块，`src/downloads.rs` + Java `Downloads`）

- **框架**：Media3 的 `DownloadManager` + `HlsDownloader` / `DashDownloader` / `ProgressiveDownloader`（断点续传、8 个分片工作线程配合 `Http.CLIENT` 的 16 连接池、同时 2 个下载）。管理器由 `Downloads` 自己持有（进程内唯一，建好即恢复下载），加入、暂停、删除都在主线程直接操作它。
- **保活**（`Downloads.keepAlive`）：有排队或下载中的下载、且应用可见时启动：Android 14 起安排**用户发起的数据传输作业**（`NtvDownloadJob`，`setUserInitiated`，要求有网络），之前用 dataSync 前台服务（`NtvDownloadService`）。不用 dataSync 前台服务的原因：Android 15 起它在后台 24 小时内最多跑 6 小时，大批量下载会被叫停；作业没有这个限制。作业只管保活与通知（`DownloadNotice`，进度每秒刷新），连续 3 秒没有要下的就结束；断网时系统停掉作业并在网络恢复后重排；进程被系统回收后作业还在，系统重新拉起进程，管理器建好后接着下。删除不保活（很快；没删完进程就没了时管理器下次启动接着删）。
- **重启后接着下**：`NtvInit` 在应用每次回到可见时建好管理器（读出上次的下载，没下完的接着下）并保活。
- **缓存**：`getExternalFilesDir()/downloads` 的 `SimpleCache`（不需要存储权限，卸载随应用删除），`NoOpCacheEvictor` 不自动清理；下载与播放共用这一个实例。
- **去广告**：Media3 下载器只认它自己那个 final 的列表解析器，所以在数据源这一层做：`AdFreeDataSource` 识别播放列表（Content-Type 含 mpegurl、`.m3u8`、或开头是 `#EXTM3U`），整份读出经 `ads::strip` 过滤再交出。缓存里存的是去过广告的列表，下载器不取广告分片，离线播放也干净（实测 lz 站一集 706 片 → 692 片）。
- **这一集**：TSX 先经 `playUrlOf` 解析出 `PlayMedia`（网页播放页线路也能下），连同元数据（JSON）存在 `DownloadRequest.data`；下载器按它建数据源（要多条连接或能续期的经分段并发传输）。单个文件的 `customCacheKey` 是 `key`：直链换了，下了一半的接着下、在线播放也读本地。
- **续期**：链接过期时传输引擎通知 `Downloads`，快照里这一项 `renew` 为真；TSX 用原选集再解析，`Downloads.renew` 交回新地址：正在下的从断开处接着下，没在下的换上新地址重新排队。
- **TSX ↔ Java**：Rust 模块经 `src/jvm.rs` 调 Java 静态方法（引擎线程上 `FindClass` 找不到应用的类，用主线程的上下文 ClassLoader 加载并缓存类与 JNI 方法 ID；`NtvInit` 在后台初始化 SharedPreferences 并提前调用 `Downloads.warmUp(app)` 预热）。`add` 先请求通知权限（拒绝也照常下载）。`Downloads` 启动时读一次 SQLite（冷启动期的 `Downloads.list()` 用 `CountDownLatch` 守卫，避免初始化完成前过早返回空列表），之后只在内存中按条目增量更新并维护预序列化的 `snapshotJson`（有下载进行时每秒刷新），所以 `list` 不会在 UI 线程读 SQLite 或重复序列化未变列表；TSX 轮询 `list`（`store/downloads.ts`：有页面在看时，进行中每秒、否则每 5 秒）。应用内更新走同一座桥：`Update`（`src/update.rs` → `Updater.java`）报告设备 ABI，在后台线程把 release 的 APK 下到缓存并边收边校验 SHA-256（共用的 OkHttp 客户端），再经 `PackageInstaller` 会话安装，其状态接收器（`NtvInstallReceiver`）弹出系统确认；下载或安装确认进行时 `store/app-update.ts` 轮询 `status`。
- 其他平台没有下载：`list` 为空，其余报错。

### 投屏（`Cast` 模块，`src/cast/` + Java `CastProxy`）

DLNA / UPnP（国内电视与盒子基本都支持；Chromecast 依赖 Google Play 服务，国内用不了，不做）。

- **发现**（`ssdp.rs`、`device.rs`）：向 `239.255.255.250:1900` 发 M-SEARCH（媒体渲染器与 AVTransport 各两次），4 秒内收应答（局域网里谁都能应答：一个地址最多取 4 个描述文档，合计最多 64 个），并发取描述文档，留下有 AVTransport 的设备（内嵌设备里的服务也找）；搜索期间持有 Wi-Fi 组播锁（`CHANGE_WIFI_MULTICAST_STATE`）。
- **控制**（`soap.rs`、`http.rs`）：局域网里只有 http，用一个最小的 HTTP/1.1 客户端（Content-Length / chunked）；一个响应整个限时 10 秒、合计最多约 1 MB，一点点往外挤字节或发一行没完的设备拖不住搜索，也撑不爆内存。`SetAVTransportURI` 带 DIDL-Lite 元数据（有的电视没有元数据不播），同时按 `url` 与 `media.key` 识别容器 MIME，并在可跳转单文件的 `protocolInfo` 中声明 `DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=...`（自适应清单保持通配符 `*`），之后 `Play`；开播后才 `Seek` 到起播位置（很多电视加载中不接受跳转）。应答 XML 不规范（前缀没声明）时按文本取字段。
- **会话**（`session.rs`）：一个线程，每秒取 `GetTransportInfo` + `GetPositionInfo`，命令（播放、暂停、跳转、音量、结束）经通道发来；连续 5 次取不到状态视为电视失联。模块函数只发命令、读快照，不阻塞引擎线程。换集时新的一集与上一集共用同一个代理服务（只换代理会话）：代理只在投屏真正结束时关，上一集的会话线程退出时若已被新的一集接替就不关；打开代理、接替与关代理都在同一把锁里。同一台电视换集时上一集的会话只退出（`Leave`），不再给电视发 `Stop`：新会话自己先停再设地址，上一集那次 `Stop` 若卡在一次慢请求（最长 5 秒）后才到，会把刚开播的新一集停掉；换了电视时才让上一台停（`Stop`）。新的一集投不了（设备已不在、ISO、要中转的 DASH）时上一集照样停下，不让电视接着放上一集、手机却把它的进度记成新一集。
- **高性能代理**：HLS 交给电视的是手机上 `CastProxy`（Java，`ServerSocket` + 线程池，支持 HTTP/1.1 keep-alive、`TCP_NODELAY`、256 KiB 发送缓冲、池化 128 KiB 中转缓冲，以及 origin-form 与 HTTP/1.1 absolute-form 请求目标解析）的地址，带随机 session id 与清晰的容器路径扩展名（`/{sid}/m.m3u8?u=...`、`/{sid}/s.<ext>?u=...`），方便按路径后缀识别格式的电视渲染器。`CastProxy.readAll()` 读取原始播放列表（先查 `SimpleCache`），并保留其**重定向后的实际地址**（`source.getUri()`，命中缓存时从 `SimpleCache` 恢复 `exo_redir`、走网络时取 HTTP 30x 终址）作为改写基址，经单次打包 `byte[]` JNI 交给 `cast::rewrite`。改写后的点播列表（`#EXT-X-ENDLIST`，最多 16 份）会被缓存，让电视 `HEAD`+`GET` 与跳转跳过上游拉取与 JNI：主列表的子列表换成代理地址；媒体列表先去广告，再把分片、密钥与初始化分段换成**直连 CDN 地址**（经 WHATWG `Url::join` 做百分号编码以兼容电视客户端），或在需要请求头、本地已下载时换成**代理中转地址**，并使用**对齐 Media3 `UriUtil.resolve` 的 RFC 3986 规范化**解析，确保非 ASCII UTF-8 路径、显式默认端口（`:80`/`:443`）与大写主机名逐位命中 `SimpleCache` 缓存键。单个文件在需要请求头、本地已下载（`local=true`，由 `completedDownloadFor` 按 `(lineName, episodeIndex)` 加 `media.key` 校验在在线线路与稠密 `offlineLines` 中可靠匹配，已下载的 HLS 在 `session.ts` 中优先用下载时保存的 `PlayMedia`）、`smb://` 或需分段并发 / 续期时经代理中转（与本地播放共用 `TransferHub`）。`CastProxy.relay()` 严格遵循 **RFC 9110 Range 语义**：先从 `SimpleCache` 的 `ContentMetadata` 解析完整实体长度（会话内缓存），在打开 `CacheDataSource` **之前**校验并夹紧有界（`bytes=a-b`、`bytes=a-`）与后缀（`bytes=-n`）范围，返回按 `url` 与 `media.key` 识别的容器 MIME、`transferMode.dlna.org: Streaming`、`contentFeatures.dlna.org` 与精确的 `Content-Length` / `Content-Range`（越界返回 **`416 Range Not Satisfiable`** 与 `Content-Range: bytes */<total>`），并把实际写出字节严格封顶到声明的 `Content-Length`，未缓存上游同样推断总长与 `416`；不支持的 Range 头回退 200 给整个文件。不需要请求头且未下载的 MP4 直接交原地址。DASH 只能直连（`application/dash+xml`），需要请求头或已下载的 DASH 报“不能投屏”。**只放行自己交出去的地址**：会话维护放行清单（起始为本集地址，随后纳入 `cast::rewrite` 返回的 `targets`），其余一律 403。
- **播放页**（`components/player/cast-control.ts`、`CastPanel.tsx`、`CastOverlay.tsx`）：投屏时本地播放器暂停（保留地址），画面换成投屏控制；投放只在一处发生——当前这一集解析出的地址与上次投出去的不同就投（开始投屏、手动换集、自动下一集都走这里）；电视的进度照常记历史；电视停下时位置离结尾不到 20 秒算播完，投下一集；结束投屏后在手机上从电视的位置接着播；离开播放页即结束投屏（没有别处能控制它）。投不了（`Cast.start` 报错）时 `store/cast.ts` 把状态记成 `error`、原因写进 `error`，投屏层直接显示，不抛给调用方（调用处都是 `void startCast(...)`）。退到后台、息屏时由后台播放服务保住进程（见“后台播放”），通知栏与锁屏控制的是电视。

**错误文案在 TSX**：`lib/playback-error.ts` 把 `code` / `status` 转成中文；原始信息只写日志。

### 去广告（`ext/ntv-player/src/ads/`）

资源站常在 HLS 点播列表里插一段固定广告（实测 lz、bf、ff 三个站每集 1～3 处，每处 17～40 秒），特征各不相同：lz、bf 把广告放在别的目录；ff 与正片同目录同名，但按 30 帧切片（正片 25 帧）；lz 的部分片源与正片同目录同名、编号却是另一套；也有不写分隔直接混进来、或用 SCTE-35 `CUE-OUT/IN` 标出的。

- **接入点**：本地 HLS 播放经 `LocalMediaProxy` 去广告（委托 `CastProxy.rewritePlaylist` → `cast::rewrite` → `ads::strip`），离线下载在数据源层经 `AdFreeDataSource` 去广告（`AdFilter.strip` 把原始播放列表 `byte[]` 经 JNI 交给 `ads::strip`，单遍零分配列表解析、RLE 编号扫描、位掩码帧率分析），DLNA 投屏在 `CastProxy` 内去广告。非 HLS 地址不经过它；任何异常都按原样播放。
- **切单元**（`playlist.rs`）：只处理带 `#EXT-X-ENDLIST` 的点播列表。遇到 `#EXT-X-DISCONTINUITY`、同组内分片目录变化、CUE 标记就开新单元，统计时长、目录、域名、文件名格式（数字记 `#`、长哈希记 `H<长度>`）、末尾编号、各分片时长、路径关键字。
- **判定**（`rules.rs`）：时长最长的单元代表正片、一定保留。其余单元比较：短（≤ 60 秒且不到其余内容的 1/4）、异目录 / 异域名、异名、编号错位（与其他单元重复或远离其编号范围）、异帧率（正片时长都在某帧率整帧上，它过半不在）、夹在中间（且短于单元时长中位数的一半、编号不接续）、关键字（`ad`、`adjump`、`guanggao` 等目录）、CUE。有分隔时「短 + 任一异常」即删；没有分隔时要「短 + 异目录 + 异域名或异名 + 夹在中间或异帧率」。规则表见 `rules.rs` 的模块注释。
- **重建**（`rebuild.rs`）：保留全局标签；被删单元里的 `#EXT-X-KEY` / `#EXT-X-MAP` 补到下一个保留的分片前；删除处补分隔。
- **兜底**：要删的超过全片 20% 时视为误判，原样播放（ry 等每 5～10 个分片一个分隔的列表，靠这条与「编号接续」保护）。
- 样本在 `tests/fixtures/ads/`：lz（独立目录、编号跳开）、bf、ff、ry（频繁分隔、无广告）。
- 已知局限：与正片同目录、同名格式、同帧率、无编号（哈希名）且在片头或片尾的广告，仍识别不出。
- 去广告在播放器线程上同步执行，属于性能敏感路径，不开放给插件。

### 桌面端回环媒体网关（`ext/ntv-player/src/gateway/`）

桌面端回环媒体网关仅在 `cfg(not(target_os = "android"))` 下编译（保持 Android 侧 `ntv-player` 不引入 Tokio / reqwest 依赖），以纯 Rust 回环 HTTP/1.1 服务（`127.0.0.1:0`）替代 Android 侧 Java `LocalMediaProxy` 与 `SmbDataSource`，由 `libmpv` 直接打开回环地址。2 线程 Tokio 运行时（`ntv-gateway`）与共享 `reqwest::Client`（`rustls` + `ring` 提供者 + `rustls-platform-verifier`）在首个合法会话打开时懒初始化；最后一个 `GatewaySession` 关闭或释放时自动停止回环监听。

| 文件 | 职责 |
|---|---|
| `mod.rs` | 对外门面（`needs_gateway`、`probe_transport`、`open`、`fetch_subtitle`、`GatewaySession`、`GatewayError`、`SessionKind`）、离线地址/SMB 凭据校验、128 位随机会话令牌（`getrandom`）与懒启动/停服生命周期 |
| `range.rs` | 纯领域 RFC 9110 §14.1.2 单字节范围解析（`bytes=first-last`、`bytes=first-`、`bytes=-suffix`，18 位数字防溢出）、夹紧与 `416` 判定，以及上游 `Content-Range` 解析 |
| `dash.rs` | DASH 回环路由解析（`/{token}/d/{scheme}/{authority}/{path}?{query}`）、IPv6 安全的权威部分规范化与 XML `<BaseURL>` 改写（保留相对地址与注释，正确处理 XML 实体转义） |
| `http_proto.rs` | 有界 HTTP/1.1 请求头读取器（16 KiB 上限、30 秒空闲超时、兼容 origin/absolute-form 请求目标与 `GET`/`HEAD`）、严格 `%XX` 查询参数解码（保留字面 `+`）、响应头防注入清洗/覆写与按扩展名推导 MIME |
| `error.rs` | 将 `GatewayError` / `UpstreamError` 归类为 `mpv/errors.rs` 消费的结构化 JSON（`ERROR_CODE_IO_BAD_HTTP_STATUS`、`ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT`、`ERROR_CODE_IO_NETWORK_CONNECTION_FAILED`、`ERROR_CODE_PARSING_MANIFEST_MALFORMED`，以及带本地化 SMB `reason` 的 `ERROR_CODE_IO_UNSPECIFIED`） |
| `upstream.rs` | 上游 HTTP(S)（`ReqwestUpstream`：15 秒连接/读超时，关闭自动 `Referer` 覆盖以在重定向链中保留选集 `Referer`，并由 `reqwest` 在跨源重定向时剥离 `Authorization`/`Cookie`/`Proxy-Authorization`，`8 MiB` 清单上限与可选 `flate2` gzip 解压）与 SMB（`NtvSmbOpener` 经 `spawn_blocking` 封装 `ntv_smb::SmbFile`）端口与适配器 |
| `prefetch.rs` | 每会话有界点播 HLS 预取器（`PREFETCH_AHEAD = 2`、单片 4 MiB / 单会话 8 MiB 上限并优先淘汰最远分片、在途请求合并、`HEAD` 只读不消费、消费/跳转/切码率/关会话立即中止任务并释放内存；自动跳过直播、主列表、`#EXT-X-BYTERANGE`、0 字节与超大分片） |
| `session.rs` | 会话白名单（上限 50,000 条）、点播列表缓存（最多 16 份）、`watch` 取消广播、原子 `take_last_error` 与单飞懒打开 SMB 文件句柄 |
| `server.rs` | 回环 `TcpListener` 接收循环（`TCP_NODELAY`）、HTTP/1.1 keep-alive 连接循环、路由分发（`m`/`s`/`d`/`smb`/`f`）、可取消重试休眠与不消费预读字节的客户端断连检测 |
| `manifest.rs` | HLS 播放列表（去 BOM、`cast::rewrite` + `ads::strip`、白名单登记与点播缓存/预取注册）与 DASH 清单（`<BaseURL>` 改写、`302 Found` 重定向透传）处理器及发头前瞬时重试 |
| `relay.rs` | HTTP(S) 分片与渐进式字节范围中转：RFC 9110 Range 规划与非 Range 上游模拟、点播预取衔接、发头前重试（250 ms / 750 ms）、`Content-Range: .../*` 禁用 keep-alive 及发头后中断静默关连接（绝不向正文注入 `502`） |
| `smb_handler.rs` | SMB2/3 HTTP Range 处理器：单飞懒打开 `SmbFile`、发头前遇瞬时断网单次重连、256 KiB 分块 `spawn_blocking` 流式读取及发头后中断隔离 |

- **HLS**（`/{token}/m.m3u8?u=...`、`/{token}/s.<ext>?u=...`）：剥离 UTF-8 BOM，以重定向后的有效地址调用 `cast::rewrite::rewrite` 完成去广告（`ads::strip`）与 RFC 3986 改写，按会话白名单放行（未登记目标报 `403`、未知或已关令牌报 `404`），并缓存点播改写列表（含 `#EXT-X-ENDLIST` 且非直播）。
- **DASH**（`/{token}/d/{scheme}/{authority}/{path}?{query}`）：将上游清单重定向以 `302 Found` 传回 FFmpeg 以便相对 `<SegmentTemplate>` 按终址解析，把绝对 `<BaseURL>` 改写进回环路径，并按会话主机白名单校验所有分片请求。
- **SMB**（`/{token}/smb/{safe_name}`）：`open()` 同步校验 `SmbAddress` 与 `Authorization: Basic`（缺省为访客），首次请求时在 `spawn_blocking` 中单飞打开一份 `ntv_smb::SmbFile` 并跨跳转 Range 复用，以 256 KiB 分块流式输出完整 RFC 9110 Range，发头前遇瞬时网络断开自动重连一次，会话关闭时立即释放句柄。
- **传输嗅探与外挂字幕**：`probe_transport` 对无扩展名 HTTP(S) 读取前 512 字节与 `Content-Type` 交 `media::sniff_stream_transport` 判别；`fetch_subtitle` 复用同一 HTTP 与 SMB 传输层按 `max_bytes` 上限拉取桌面端外挂字幕。

## 语言

应用显示英文或简体中文：默认跟随系统语言，也可以在「我的 → 语言」里选。

- **文字**：`locales/<区域>.json`，rust-i18n 的 `_version: 2` 格式，每个键后面跟它的英文和中文（`"mine.title": { "en": "Mine", "zh": "我的" }`）；键以所在文件的区域开头，按用途命名，不用英文原文。nsh 把它们编进应用，由它的 `t()` 查找，并按它们生成键和 `%{名字}` 参数的类型（`.nsh/types/nsh/translations.d.ts`），所以键写错、少了参数，`nsh check` 都会报错。`tools/locales.mjs` 检查 nsh 不管的部分：每个键两种语言都有、参数一致；CI 会跑它。有单复数之分的计数是一对 `x.one` / `x.other`，用 `tn("x", 数量)` 取。
- **显示的语言**：跟随系统时，nsh 取用户首选语言里应用有的第一个（本身或去掉后缀的短标签：`zh-TW`、`zh-HK` 显示简体中文），都没有就用英文。用户选的语言（`store/language.ts`，`ntv.language.v1`）用 `setLocale` 生效，`t()`、`Intl` 与 `locale()` 立即跟着变；`uiLanguage()` 读出 nsh 实际选的语言。首页等读到这个选择才加载，所以第一屏在启动遮罩下面就已是那种语言；换语言时首页与搜索重建（插件返回的内容随语言变）。
- **取文字**：`t()` 会订阅语言，所以在显示的地方调用（组件里、渲染时读的函数里），不要在模块顶层算一次存成常量；列表与查表改成函数（「我的」入口的标题、`pages/Main.tsx` 的 `tabs()`、`capabilityLabel`、`moveLabel`、`originLabel`、`store/player-prefs.ts` 里画面比例与字幕大小的名字）。抛出的错误带翻译后的文字，保留抛出那一刻的语言。
- **Rust 的文字**：各 crate 的报错、标签与名称也来自 `locales/`，各有自己的区域：ntv-native 的 `plugin_error`（运行时的失败）、`host`（沙箱的宿主函数）、`manifest`、`media`（默认线路与选集名、版本标签）、`subtitles`、`library`、`login` 与 `stremio`，ntv-torrent 的 `torrent`，ntv-smb 的 `smb`，ntv-player 的 `cast`、`codec`（由 `mpv/tracks.rs` 格式化音轨名、声道与 HDR 类型）与 `downloads`；能力名取自 TS 那边也在用的 `plugins`。`ext/ntv-i18n` 保存整个进程的语言，并用零 DOM 流式 JSON 扫描器、FNV-1a 哈希与预解析模板片段解析 crate 编进去的区域（在它的 `i18n.rs` 里 `include_str!`）；crate 用 `tr!("smb.login")`（零分配无参快路径）或 `tr!("smb.network", reason = why)` 取文字，哪个线程都行（nsh 的 `t!` 只能在引擎线程上用，而这些文字出自插件、播放、下载与投屏的线程）。应用用 `Texts.setLanguage`（ntv-player）设语言，显示的语言一变就设，首页加载之前就已设好；在那之前是中文，各 crate 的测试按中文写。插件调用不受这个时机影响：`refOf`（`store/settings.ts`）把页面显示的语言放进调用的 `PluginRef`，`invoke` 在这种语言下推进这次调用（`ntv_i18n::in_language`，零分配 pin-projected future，每次 poll 时设好线程局部语言，所以两种语言的调用可以共用一个插件线程）：调用的文字、它的 `i18n.language` 和它看到的 `cache` 都是发起调用的那个页面的，刚切换语言时也一样。文字按当时的语言生成，所以已经显示的消息保留原来的语言。`tools/locales.mjs` 检查每个 `tr!` 调用：键存在，参数正是文字里的 `%{名字}`。
- **Java 的文字**：播放器的 Java 部分（通知、更新失败提示、屏幕 HDR 能力名与光盘失败原因）用 `Texts.get("disc.encrypted")`、`Texts.get("notice.casting_to", "device", name)` 取文字。它不能找 Rust 要：只为下载作业启动的进程可能根本不加载原生库；而是由 `Texts.setLanguage` 把 ntv-player 的区域（`codec`、`disc`、`notice`、`update` 与它自己的）按新语言交给它（`NtvInit.texts`），`NtvInit` 把它们存进 SharedPreferences，这样的进程显示的就是上次选的语言。通知渠道每次都重新创建，名称也跟着变。`Texts` 是纯 Java（光盘代码在桌面 JVM 上测试）：没有文字时用键和参数代替，光盘测试断言的就是它。`tools/locales.mjs` 像检查 `tr!` 一样检查 `Texts.get` 调用，并检查它们的键在 ntv-player 交出去的区域里。
- **仍是中文的**：`lib/match/` 里识别中文片名的规则（季的写法、版本标注、中文数字）和发给播放源的搜索词是数据，不是界面文字。快照（历史、收藏）保留拍下时的片名，包括季名。
- **内置插件**：豆瓣、TMDB、苹果 CMS、WebDAV、SMB 与夸克示例都写了 `@name:en` 等，自己的文字（区块标题、资料、备注、报错）用 `i18n.pick` 取。TMDB 按显示的语言请求接口，中文专用的表（类型、国家、语言、状态、亿/万的金额）只在中文下用，两种语言下都把各地区的中文片名放进又名，原片名在 `originalTitle`，所以英文片库也能匹配中文资源站。
- **数字**：评分、大小、码率、延迟用 `toFixed` 加国际通用单位（MB、Mbps、fps、kHz）写出；英文和中文写法一样，所以不经过 `Intl`。要加用小数逗号的语言时，再把这些换成 `Intl.NumberFormat`。

## 界面

- **默认深色**：`nsh.json` 的 `appearance: "dark"`；`theme.json` 另有一套浅色色板（iOS 浅色模式的系统色），主题插件 `appearance: "light"` 时用它打底，播放页始终深色。圆角两个 token：`radius`（卡片、输入框、横版卡、分类方块，12）与 `radius-artwork`（海报、剧照，10）。深色色板：深石墨底（`#0E0F13`，带一点冷调，比纯黑柔和；播放器背后仍是纯黑）、`#1B1C21` 分组卡片、浅灰胶囊主按钮配黑字；柔和蓝 `#4C8DFF`（`highlight`）是唯一强调色。主题插件可以改任意颜色 token 与两个圆角。
- **原生液态玻璃与 Android 渲染补丁**（`ui/glass.tsx`、`tools/nsh-patches/`）：可交互的浮层控件（手机底部导航胶囊、`Button` / `IconButton` 的 `variant="glass"`、平板悬浮搜索胶囊）直接在容器自身上应用 `glassSurfaceClass()` + `glassSurfaceStyle({ interactive: true })`，调用 NSH 0.10.0 原生 `glassEffect`（默认 `"clear interactive"`，主题插件可配置 `"clear"` / `"regular"` / `"none"`、可选 `glassTintColor` 及配套 `backdropFilter` 模糊）。Android 13+（API 33+）由 NSH 在 `RenderThread` 用原生 AGSL `RuntimeShaderEffect` 绘制折射、高光斜边与按压膨胀/跟手微光（零 GPU→CPU 回读；iOS / macOS 26+ 使用系统液态玻璃），这些平台上容器不叠 `bg-glass` 与平直边框以免遮盖原生玻璃高光边（底部导航胶囊下方也仅保留最底端手势条的轻量暗角，让海报色彩直接穿透并折射）；Android ≤ 12、Windows 或 `"none"` 主题自动回退 `backdropFilter` + `bg-glass` + `glass-border`。卡片上成排出现的播放钮保持 `<GlassBackdrop frosted />`（纯毛玻璃模糊，避免同屏分配十几个液态玻璃离屏层），视频上方的控件保持 `<GlassTint />`（避免 `SurfaceView` 采样偏移）。`tools/nsh-patches/` 保留 3 个 Android 运行时补丁（`0001` 64 MiB 响应上限、`0002` 大模糊解码降采样、`0003` `Glass.java` 暗色亮度自适应液态玻璃校准，见 [development.md](development.md#nsh-补丁)）。底部导航的选中胶囊使用半透明 `glass-active`（深色默认 `#ffffff26`）。
- **文字层级**：分区标题 22 粗体，可点的标题右侧带箭头（`SectionHeader`）、正文 17、卡片标题 15、说明 13。Tab 根页面不放页面大标题。
- **面板**（`ui/sheet.tsx`）：底部面板上沿 20 圆角、顶端拖动条、17 号粗体标题；面板里的分区用 `PanelSection`（13 号灰色小标题，右侧可放一个操作），内容与标题同一条 16 点左边距。多选一的选项列表、长按菜单共用 `BOTTOM_SHEET` / `SHEET_BACKDROP`。
- **选择类控件**：开关（`ui/choice.tsx` 的 `Toggle`，iOS 式，开时为 `success` 绿色）、“多选一”行（`SelectRow`，点按从底部弹出选项）、长按菜单（`ui/sheet.tsx` 的 `HoldMenu`，排序等）。配置项表单、播放源与网页解析的启用都用它们。
- **区块**（`components/sections/`）：首页与详情页按插件给的排布画：`SectionBlock` 按排布分派，影视排布给了榜单时按需加载，点标题查看完整榜单；海报与横版行（`components/MediaRow.tsx`）、分类方块 / 人物 / 图片（`rows.tsx`）、资料与文字（`text.tsx`）。
- **页面骨架**（`ui/page.tsx`）：隐藏系统标题栏，纯色页面用无底色的中性前景 `ghost` 按钮，叠在图片上时用玻璃按钮；`bar="overlay"` 时内容铺到状态栏下；`bar="bare"` 什么都不加，内容自己避开状态栏（“我的”分栏页：Android 上每个导航栈页面都按整屏报告状态栏的高度，右栏里的页面会自己留，外层再留就重复了）。列表、表单、说明类页面的正文用 `PageBody`（可滚动，平板上居中成最宽 720 的一栏）。
- **平板适配**（`ui/layout.ts`，页面与组件只从这里取，不各自判断设备）：
  - `TABLET`：`platform.idiom === "pad"`（Android 上最短边 ≥ 600dp），运行期间不变；`wideLayout()`：平板横放，随旋转变化（`windowSize` 订阅）。
  - 页边距 `GUTTER_X` / `GUTTER_MX`：手机 16、平板 48。分区标题、横向滚动行的 `contentClass`、正文、海报网格（`PosterGrid` 的内边距加格子间距）都用它，内容左缘对齐成一条线。
  - 可读宽度 `READABLE`（最宽 720、居中）：`PageBody`、正文与资料卡片的最大行宽；底部面板（`BOTTOM_SHEET`）最宽 600 居中（`mx-auto`：nsh 的底部面板忽略 `self-center`）。
  - 尺寸大一档：海报行 w-36、小横版卡 w-72、分类方块 w-44 × h-24、头像 w-24、剧照 w-80；首页大横版卡按屏宽扣掉页边距横放排 2.2 张、竖放 1.25 张。
  - 海报网格的列数（`posterColumns`）按网格量出来的宽度（`onLayout`），每列至少 128、至少 3 列；窄于 600 的网格（竖放的“我的”右栏）边距按手机（`compactGrid`）；旋转后列数变了重建列表。
  - “我的”左栏宽度（`sidebarWidth()`）：屏宽的 36%，在 300～340 之间。
  - 宽屏版式：详情页侧栏。版式只是不同的摆放，状态（播放区、播放器）在页面上，旋转不丢。
- **平板顶栏与搜索**（`pages/main/TabletHome.tsx`、`ui/search-field.tsx`）：顶栏浮在首页上（背后从底色到透明的渐变），首页的第一排从它下面开始。搜索框一直是同一个输入框：获得焦点（或直接打字）时展开，宽度变化用 `ViewRef.animateLayout` 的弹簧（原生布局动画，被推开的按钮随之移动；减少动效时直接到位），宽度不是 CSS 过渡能动的属性。搜索与首页直接切换，不叠加整页动画；首页一直挂着，收回后滚动位置不变。返回键在搜索展开且首页在最上面时收起搜索（`BackHandler`）。
- **Tab 导航**（`ui/tab-layout.tsx`，手机）：单层悬浮液态玻璃胶囊，只有图标。每个 `TabPane` 在首次激活时懒挂载（减轻冷启动开销），之后切换走只隐藏不卸载以保留滚动位置与状态；同时按 Tab 活跃度门控后台工作（如 `Mine` 的下载轮询与 `Library` 的海报墙重建）。内部采用唯一常驻滑动指示胶囊（`tab-active-pill`，无嵌套 `Backdrop`，彻底消除 Android 切页闪烁）：点按页签时经 `Animated.spring` 平滑滑移；在胶囊上横向按住拖动时平滑放大（`scale 1.12`）成带亮边与阴影的跟手浮起气泡，带边缘阻尼回弹（`rubberClamp`）、跨项触觉反馈（`Haptics.selection()`）与图标微抬，松手后弹簧落位（`BottomBar` 用 `createSelector` 做 O(1) 选中态更新）。内容原位切换，不再缩放或用底色遮盖。
- **细粒度界面选择器**（`ui/selector.ts`）：`createSelector(source)` 在选中键变化时只通知上一个与新选中的两个订阅者（O(1) 而非 O(N) 扇出），用于 `BottomBar`、`EpisodePanel`、`EpisodeRows`、`Library` 筛选、`SourceSection` 与 `PlayerSettings`。页面与组件配合细粒度 store 选择器（`hasHistory`、`historyCount`、`favoritesCount`、`rootEntryCount`、`scrapeOf`、`downloadGroupOf`、`downloadItemOf`、`resultOf`）及记忆化的 `PosterGrid` / 派生状态，使播放进度、1 Hz 下载轮询与批量刮削只更新真正受影响的节点。
- **页面末尾留白**（`ui/layout.ts` 的 `PAGE_END`）：可滚动页面的最后一块在安全区之上再留 24 点（`PageBody`、海报网格、详情页、播放页、选择播放源页、平板“我的”左栏都用它）；只写安全区不够，三键导航与没有手势条的设备上它是 0。底部面板在安全区之上留 12 点。
- **稳定的加载与反馈**：按钮在操作开始时立即阻止重复点击，等待超过 150 毫秒才在原位置覆盖加载圈，操作结束立即恢复。页面内提示（`ui/feedback.tsx`）不占正文空间；普通消息显示 3 秒，带详情或错误的消息显示 6 秒，后来的消息原位替换前一条。表单校验仍在原处显示。
- **频道刷新**：同一来源按区块 ID、布局、榜单 ID 和首图位置复用原来的行。刷新失败时仍可浏览旧内容，首次加载失败才显示重试页。横版卡片骨架预留两行文字高度。
- **不显示滚动条**：所有竖向 `Scroll` / `List` 都写 `scrollbar={false}`。
- **观看进度**（`ui/spinner.tsx` 的 `ProgressRing`）：环形进度画在圆形玻璃播放钮的外圈。
- **启动画面**：系统启动屏只有深石墨底色（`android.launchScreen.image` 是透明的 `assets/launch/blank.png`；不放图片时 Android 12+ 会显示启动器图标）。应用挂上后由启动遮罩（`ui/launch-cover.tsx`）在同样的底色上立即以完全不透明画出正中 96dp 的应用 logo（`assets/launch/logo@3x.png`），首页第一屏就绪时 logo 微微放大、遮罩淡出（插件太慢时 1.5 秒后也退场）。系统启动屏不画 logo 是因为它在应用第一帧就撤掉，而遮罩要等 JS 挂上，中间会空几帧，logo 会消失再出现；nsh 没有拖住系统启动屏的办法。
- **影视图片**（`ui/artwork.tsx` + `lib/remote-image.ts`）：插件声明了 `@imageReferer` 时用 `fetch` 带 Referer 下载成 blob URL；同时最多下载 6 张（由 O(1) 头指针 FIFO 队列调度），瞬时失败重试一次（非 429 的 4xx 与超过 16 MiB 的直接失败不重试：下载在那里就停了，`lib/read-limit.ts`），LRU 缓存同时按条数（300 张）与解码后字节总量（64 MiB）双上限控制（已解析的地址经 `cachedImageSource` 同步复用，避免共享边界过渡首帧空白）。`Artwork` 把 resource 的 `AbortSignal` 传给 `imageSource`，滚出视口或复用的单元格会立即取消排队中或无人共享的拉取。
- **剧照灯箱**（`ui/lightbox.tsx` 与纯物理/窗口计算模块 `ui/lightbox-carousel.ts`，`LightboxHost` 挂在 `App.tsx` 根节点、`ToastHost` 旁）：点按剧照（`ImageRow` 中的 `LightboxImage`）经 nsh 的 `sharedBounds`（使用临界阻尼 `SPRING.reflow`，大面积不回弹）将位置与圆角平滑过渡到全屏 `Overlay` 并淡入 `bg-player` 遮罩；在灯箱内切换图片采用原生 UI 线程连续横向轮播（`pan={{ x: trackX }}` 配合原生 `interpolate` 边界阻尼与临界阻尼 `SPRING.slide` 速度衔接弹簧，拖拽与滑动全程零 JS 帧开销，减少动效时直达），通过稳定按索引复用的窗口预先挂载并全尺寸解码相邻剧照（`±1` 及快速连切时受限保留离场滑页），再叠加可取消的前瞻预取（按浏览方向预热 `±2` / `+3`），使滑动、点按切换、方向键 / `Home` / `End` 与桌面滚轮切换无空白闪烁、不丢失当前图；每张滑页独立持有自身比例盒、仅当前页生效的延迟加载圈与失败重试钮。缩略图同步使用 O(1) `createSelector` 通知，并在不透明遮罩后静默将当前所看剧照的缩略图滚入 `ImageRow` 可见区，使关闭（点按背景、关闭按钮——桌面端为左上角、让出标题栏区域的返回箭头，不与原生窗口按钮重叠——Escape 或 Android 返回键，由 `Overlay.onCancel` 接管）始终飞回屏幕内的原位，不受横向滚动裁剪、也不被导航栏遮挡。
- **Markdown 渲染**（`ui/markdown.tsx`）：封装 `nsh/base` 原生 `TextView`（基于 `markdown-rs`，支持 CommonMark + GFM + CJK 友好加粗），统一使用 NTV 主题 token（行内代码、代码块与表头使用 `secondary` 以避免深色模式下 `muted === card` 导致与卡片融为一体，链接使用 `highlight`）、适合卡片内嵌的标题层级、关闭 `math` 以免更新日志中的 `$` 被误解析为公式、开启 `preserveLineBreaks` 兼容 GitHub Release 与多行纯文本，提供 `hasMarkdownContent` 过滤空白或纯 HTML 注释内容，并仅允许安全的 `http(s)` 链接经 `openUrl` 打开（用于 `pages/AppUpdate.tsx`）。

## 关键决定

| 决定 | 原因 |
|---|---|
| 一切业务都走插件，内置的也是 | 框架只留通用部分；内置插件走同一份约定，等于随时在验证约定够不够用 |
| 插件不画界面，只给描述（区块与排布、主题 token 与原生玻璃质感） | release 构建禁止执行字符串代码，TSX 侧跑不了插件的界面；签名包要我们签名、还得自己嵌原生视图，第三方用不了。描述式既能定制，又保证外观统一 |
| 插件引擎用 nsh 自带的 QuickJS（`quickjs-jit` 同版本） | 同一个 crate 在构建图里只有一份，不重复链接 C 库；比 Boa 快 3～5 倍，APK 小 17.8 MB |
| 池化运行时、每次调用全新上下文，状态放 `storage` | 每次调用在全新的 `AsyncContext` 中执行，插件与调用间仍完全隔离、限额按次计；同时每个工作线程复用最多 2 个干净的空闲 `AsyncRuntime`，省掉重复创建 C 运行时与标准 atom 的开销 |
| 只有脚本插件，没有原生插件 | 第三方插件不可能是原生代码（运行时不能加载别人的原生代码），内置插件也用脚本，才能证明插件机制本身够用、并让内置插件随订阅单独更新。重活（编码、JSON、XML、哈希）由宿主做成原生能力交给脚本调用 |
| 分段并发在播放器里做，插件只声明 `connections` | 插件沙箱没有流式通道（单个请求 15 秒、正文是文本或 Base64、一次调用 64 MB），视频数据不该从插件里过；放在数据源这一层，播放、下载、投屏都受益，插件写一个数字就够 |
| 插件可以直接粘贴脚本添加 | 一个插件就是一个文件；不放到网上也能装，写插件时改完粘贴新版本即可。没有地址的不自动更新，按 id 认同一个插件 |
| WebDAV、SMB 是内置插件，夸克只是示例；示例插件只留夸克这一个 | WebDAV、SMB 是协议，不依赖哪一家服务、几乎不变，用户最常用（NAS、OpenList 挂载），内置后不用订阅；夸克是抓包得来的私有接口，随时会变、也有合规风险，只作为“网盘插件怎么写”的示例。别的扩展点的真实例子就是内置插件（豆瓣、TMDB、苹果 CMS、液态玻璃），再留一份玩具示例只会两份代码各改各的；文档里的片段直接可用 |
| 嵌套的片库目录：选目录时不让在已添加的目录下面再加；先加子目录再加上层的，上层扫描时跳过子目录，删子目录时影片交给上层 | 重复扫同一批目录会让网盘请求翻倍（两个目录同时扫，缓存也帮不上），部数也对不上；目录 path 是插件的写法，看不出上下级，只能靠选目录时一路点进来的路径与扫描时遇到。子目录保留为独立的目录（不自动并进上层），手动选过的影视不丢 |
| 播放源是“插件 + 实例” | 资源站只差接口地址；一个插件多个实例，表单由 `@field` 生成，不用为每种播放源写页面 |
| 解析插件用 `@match` 声明范围，与 `@hosts` 分开 | “哪些地址交给我”与“我能访问哪里”是两回事；按域名匹配，结果可缓存 |
| 播放源自己的地址由它自己换（`source.resolve`），网页解析只做跨播放源的网页 | 网盘的签名直链、要登录状态的地址只有那个播放源懂：交给它自己，不出现在用户的设置里、也不会被误停用，地址可以是插件自己定的写法；网页播放页（官方平台、分享页）与播放源无关、解析服务常换，才做成用户选装、排序的独立插件 |
| 压在视频上的按钮与手势提示不用玻璃（`variant="video"`、`GlassTint`：同样的半透明底与细边，不取背后的画面） | 玻璃取背后的画面时会把视频的 SurfaceView 画进自己的图层，Android 按那个图层的变换重新摆放视频：按钮按下一缩放、拖动时手势提示一出现，整个视频就缩一下。玻璃本来也取不到 SurfaceView 里的视频（只剩半透明底），换掉看不出差别 |
| 统一 LGPL `libmpv` 播放引擎（Media3 仅保留用于离线下载、`SimpleCache` 与 `DataSource` 管道） | 用一套统一的原生播放引擎替代原有的分散式播放、自定义 HDMV 提取器与独立音频/ASS 扩展，达到网易爆米花（Filmly）同级格式覆盖（22 种容器、完整非 GPL FFmpeg + `dav1d` 音视频软解回退、内置 `libass`、原生蓝光 HDMV 与 DVD MPEG-PS/VobSub 解码、`vo=gpu-next,gpu` HDR 与杜比视界重塑），保持与 Apache-2.0 兼容的严格 LGPL 许可，并通过 `ntv://`（`StreamBridge`）与回环 `LocalMediaProxy` 完整保留 `TransferHub`、`SmbDataSource`、`DiscDataSource`、`SimpleCache` 与 HLS 去广告 |
| 外挂字幕的配对（同名、集号、字幕文件夹、语言标注）也放在宿主（`domain/naming/subtitles.rs`），结果随 `classify` 给出，不另开函数 | 原来只有 SMB 插件自己写了“同名开头”，夸克、WebDAV 没有；规则与认片一样各插件共用。配对要看整层目录（哪部是唯一的电影、几部剧时比片名），与 `classify` 的输入相同，一起算最省事。字幕文件夹要多列一个目录，只在 `detail` 时由插件列（`search` 与片库扫描不需要字幕） |
| 认片（文件名、文件夹名 → 影片）放在宿主（`domain/naming`，插件经 `media.parseName` / `media.classify` 调用），不写在插件里；自己写，不用 hunch（guessit 的 Rust 移植） | 夸克、WebDAV、SMB 三个插件原来各抄一份正则，遇到新写法要改三处，第三方插件还得自己再写。hunch 认英文发布名很好，但试了国内网盘常见的写法：网站广告前缀（“[电影天堂www…]沙丘2”认成“电影天堂”）、字幕组方括号（认成“国漫”）、“请回答1988”（1988 当年份）、中英混写都认错，还是要自己再包一层中文规则；它已进入维护模式。自己写的按“切词 + 词表”，规则与测试都在一处 |
| SMB 用纯 Rust 的 smb2，不用 smbj、不用 `smb` crate | smbj（Java）依赖的 BouncyCastle 一个 jar 就 10 MB，nsh 打包不裁剪；`smb` crate 依赖的 sspi 锁死了一串预发布版加密库（pkcs1、p256……），与 nsh 自带的 QuickJS 标准库要的正式版冲突，应用链接不起来。smb2 的 NTLM 自己实现、依赖都是正式版，按位置读支持并发、自动重连，每个 ABI 约 1.4 MB |
| SMB 列目录给插件、读文件在播放器里 | 与 HTTP 的分工一样：插件只找片、给地址与凭据，视频数据不从插件沙箱过；凭据放请求头不进地址，历史与下载记录里没有密码 |
| 去广告不开放给插件 | 在播放器线程上同步执行，起播延迟敏感 |
| 存储键换新、不做迁移 | 约定：不保留向后兼容 |
| Tab 导航自绘，不用系统 `TabBar` | 图标是 Canvas 画的；悬浮玻璃胶囊只能自绘 |
| 选择播放源的结果按实例分组、不按片名合并 | 同名不同片、译名不同时合并容易出错 |
| 播放历史与收藏按影视记录，不按播放源影片 | 换播放源后进度与收藏不丢 |
| 平板判断用 `platform.idiom` | 手机横屏宽度也有 640dp |
| 平板不用 Tab，“我的”做成分栏页 | 大屏上底栏或侧栏为三个入口占一条边不划算；搜索只是首页上的一个动作，原地展开比切页连贯；“我的”全是设置与列表，iPad 设置的分栏让左栏常驻、右栏切换，少一层进出 |
| “我的”分栏用两个导航栈，不用 nsh 的 `SplitView` | Android 上 `SplitView` 是可拖动宽度的停靠区，外观与行为都不是要的；两个 `NavStack` 并排，返回键由 nsh 交给最里层能退的栈，正好是分栏的行为 |
| 平板的宽屏版式按方向（横放）切换，不按宽度断点 | 平板竖放也有 600～800dp，按宽度会在大平板竖放时也切到侧栏，左栏太窄；方向与“横放才有富余的横向空间”一致 |
