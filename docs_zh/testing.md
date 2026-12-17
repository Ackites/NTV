# 测试

## 自动测试

`nsh test` 先跑三个 crate（`ntv-native`、`ntv-player`、`ntv-torrent`）的 `cargo test`，再跑 `*.test.tsx`：

| 位置 | 覆盖 |
|---|---|
| `ext/ntv-native/src/domain/` | 插件清单的解析与校验（必填项、API 版本、扩展点、配置项、`@match`）；媒体库、播放源（按 22 种视频容器/光盘扩展名及 `.m3u8`/`.mpd` 推断可播放、线路排序、请求头整理）、外挂字幕（`subtitle.rs`：9 种格式 `srt`/`ass`/`vtt`/`sup`/`sub`/`idx`/`smi`/`ttml`/`lrc`、格式别名、VobSub `.idx`+`.sub` 对去重、上限 20）、解析结果、主题数据的整理；片名识别（`naming/parse_tests.rs`：发布名的中英拆分、片名里的数字不当年份、只有年份与画质的文件名、各种季集写法、字幕组方括号、网站广告、首字母前缀、防屏蔽的点、书名号、粘在一起的标注、全角数字、分段与花絮；`naming/classify_tests.rs`：用户网盘里的真实目录——文件名没有片名用文件夹名、一部片几个版本各一条线路且 HDR10 在杜比视界前、文件夹名更像片名时用它、发布文件夹里写法不同的同一年电影并成一部（合集按年份分开）、收纳用的文件夹不当片名、季文件夹交给插件再列且英文分集归到中文片名下、光秃秃的集号、分段合成一条、样片按大小认、同样画质的版本加片源或序号区分、蓝光 `BDMV` 与 DVD `VIDEO_TS` 原盘目录、标识稳定、收纳几千部电影的目录归类不随条目数平方变慢；`naming/subtitles_tests.rs`：9 种外挂字幕格式配对与 VobSub `.idx`/`.sub` 去重——同名开头要在分隔处断开且取最长的视频名、名字不同按季集号配且几个版本的同一集都配、别的季不配、光秃秃的集号、几部剧散放时片名要对得上、字幕文件夹不往下走且里面的字幕配给唯一一部电影、合集与分段电影不乱配、原盘不配，字幕名与语言（简繁、zh-CN / zh-TW、双语、说明词、序号）） |
| `ext/ntv-native/src/infrastructure/script/` | QuickJS 沙箱：同步与 async 导出、线程局部 `AsyncRuntime` 复用池（有未完成作业或 GC 后 `malloc_size > 4 MiB` 时丢弃）、JS ↔ Rust JSON 桥（`toJSON()` / `Date`、略去不可序列化属性、getter 异常消息）、域名白名单（按标准解析、不被特殊写法绕过、`*`）、重定向逐跳检查与上限、死循环中断、一次调用的内存上限（挡住的是它自己的 64 MB、报清楚的原因、之后照常）与全局总额的记账（`memory.rs`，被拒的一次不会让别的线程跟着失败）、只读配置项、语法错误与缺少导出、取消（等待中的请求、接住了异常、死算的脚本、开始前）、超时、字节码与清单缓存；`host_limit.rs`：同一站点超过上限的排队、完成一个放一个、排队的不等了时顺延、名额还清后不留记录；`worker.rs`：插件在插件线程上执行而网络在调用方线程上做、同时的调用交给不同的线程、调用结束时改过的存储异步写盘、跨线程取消、一次调用 panic 不影响之后的；`library_files.rs`：合并写入后台线程、立即可读的线性一致性与临时文件原子改名；宿主能力（`host_tests.rs`）：`http.request` 任意方法与请求体、响应头与 Set-Cookie、303 降级与手动重定向、跳到别的源时不带凭据（同源的照常带）、Base64 正文、GBK 正文按编码解码、按 `Services` 隔离的 `HttpCache`（有效期内只发一次、同时发出的同样请求只联网一次、领头的放弃时等着的重来、按插件隔开、只缓存 2xx、懒解码正文、超出总量丢最久没用的）、`util`（含不丢精度的 `parseJson`，`parseXml` 建 10 万层嵌套不爆栈、不收实体声明与属性太多的元素、单有 DOCTYPE 照常解析）、`html`（残缺标签、子选择器与 `:scope`、`<script>` 原文、选择器无效与 `this` 不是节点时的原因、文档的内存记账：留着三份时第四份被拒、标签洪水在解析前就拒、放手后能再解析；分段解析与整份解析结果一致、刻意构造的嵌套到上限就放弃、取消的调用在下一段之前停下）、`crypto`（各算法加密后能解回、与已知密文一致、参数不对时给出当前语言的原因、几种写法的 RSA 公钥、过长的密钥与指数不收、PKCS#1 v1.5 与 OAEP 填充用测试私钥解回原文）、`storage` 跨调用保留且按插件隔开（`host/storage.rs`：写入在 flush 时才落盘、`flush_async` 持久化并在释放时干净退出、重新打开能读回、上限按字节合计、多个线程同时写不丢）、`cache` 跨调用保留、过期、按插件隔开、值与有效期不对时的原因（`host/ttl_cache.rs`：O(1) 侵入式链表 LRU、有效期只认有限的正数，过大的按一天、不会溢出，满了一次丢到九成；4 万个一字节的项不会都留下）、`JSON.parse`、沙箱里有哪些全局、`storage.get` / `cache.get` / `attr` 取不到时是 `null`（不是 `undefined`） |
| `ext/ntv-native/src/application/` | 插件运行时（`@provides` 检查、按「扩展点.函数名」调用、只交出声明过的配置项并按类型转换、插件级与实例级 validate 分开）；内置苹果 CMS 插件（`source/maccms_tests.rs`：基于 `tests/fixtures/maccms` 真实样本的 JSON/XML/xmlsea 解析、GBK 与雪花 id、接口地址规范化、`ac=videolist` 回退、播放串容错、禁止搜索的站、搜索结果带着线路时紧接着的详情不再请求且与真的请求一致、多个资源站不混用、搜索结果带着匹配用的类型 / 豆瓣 id / 又名 / 演职员，花絮、预告、解说分类是 extra）；首页与详情页区块的整理；内置豆瓣、TMDB 插件跑在真实接口样本上；播放源、网页解析、主题用例（一个插件几个扩展点的同名函数各归各的、浅色、圆角与原生 `glassEffect` 质感/色调/纯毛玻璃配置）；内置 WebDAV 插件（`source/webdav_tests.rs`，假的 WebDAV 服务器：测试连接整理地址，密码不对、没填账号、目录不存在、地址不是 http、只接受 Digest 各有原因；目录自己的 href 没编码也认得出；从根目录往下几层找片（分类文件夹下面的剧集与原盘）、列表走缓存（按账号分开：没登录、密码不对的实例不用别的账号列过的目录）、找不到不报错；详情带认证头、连接数默认 1 条与选 4 条、同名字幕与字幕文件夹里按集号配的字幕、原盘正片；片库逐层、字幕文件夹不往下走；公开目录不带认证头） |
| `ext/ntv-native/src/cli.rs`、`infrastructure/cli_net.rs` | 命令行插件运行器：参数解析，离线跑豆瓣插件在本地样本上（整理后与原始返回值、离线时缺样本的原因、缺参数、没声明的扩展点），整套录制样本（`--fixtures`，索引里指向的文件缺失时报出路径），不进沙箱打印清单（`manifest`，以及按语言），按给定语言运行调用（`--language`：插件的 `i18n.pick` 与宿主文案），录制器只保留回放时结果不变的响应——成功响应、带目标地址的重定向、带响应体的 404 这类错误——而不录服务器错误、超时、限流，同一 URL 的成功响应替换之前的错误并沿用编号，损坏的索引被拒绝而不是覆盖（`--record`），离线时跟随录下的重定向，还有经 `login.start` 和 `login.poll` 的扫码登录（完成后整理声明的配置项，没交回时报错） |
| `ext/ntv-player/android/test-transfer.mjs`（桌面 JVM，不在 `nsh test` 里，改了 `transfer/` 就跑） | 分段并发传输（见 [transfer.md](transfer.md#测试)）：对着本机按单条连接限速的假网盘，字节逐个正确、4 条连接提速（约 3.5～3.8 倍）、慢启动、随机区间与越界、两个读者共用一个流、关闭后附近重开不重复拉取、断线续传、不支持分段、过期与续期（不能续期、读到一半续期、续期超时、续期后旧地址换成新的、提前续期经 `urlVersion` 不被旧在途请求污染）、重定向后 CDN 地址缓存与回退、level-0 有界探测不超拉且无缝续读、并发关流不释放使用中的池化 `byte[]` 块、打断等待、内存预算、跳转后让出连接 |
| `ext/ntv-player/android/test-disc.mjs`（桌面 JVM，不在 `nsh test` 里，改了 `disc/`、`Texts.java` 或 `ByteRange.java` 就跑） | 蓝光与 DVD 光盘（`DiscTest` + `DiscDataSourceTest`）：M2TS 认得出、位置换算（源包头、跨包、不完整的最后一包）、缓冲剥离器 `M2ts.Stripper` 处理任意分块与跳转；UDF 1.02 / 2.50（元数据分区）找得到 `BDMV/STREAM`、播放列表与 `VIDEO_TS`、不分大小写、不存在为 null、`SectorCache` 按文件长度夹紧（绝不越过 EOF）；蓝光 `.mpls` 解析（PlayItem、多视角跳过、STN 轨道语言、最长多片段 MPLS 选择、损坏 MPLS 回退最大 `.m2ts`）；未加密 DVD ISO（`VIDEO_TS` 最大主标题集 `VTS_XX_[1-9].VOB` 跳过菜单、无标题集时回退最大 `.vob`）与自研 ISO-9660 回退（扇区边界零填充、`;1` 版本后缀剥离、Level-3 多区段合并、损坏 UDF 桥接回退）；加密蓝光原盘报 `disc.encrypted`；不完整镜像干净报错；解析时随机改坏描述符字节 3000 轮只报 `DiscException`（不漏出越界异常）；`DiscDataSourceTest` 验证跨 VOB 的 DVD 与跨片段 MPLS 无缝读写与跳转、片段间不完整尾包对齐及无扩展名普通文件 64 KiB 头部复用；`TextsTest` 检查 `Texts` 填 `%{名字}` 与无文案代替；`ByteRangeTest` 检查 `CastProxy` 的 `Range` 解析（`bytes=a-b`、`bytes=a-`、`bytes=-n` 与拒绝非法/多段头）；`AudioPassthroughProbeTest` 检查 Android HDMI / eARC / 光纤编码探测、蓝牙/耳机回退与 `ENCODING_IEC61937` 处理 |
| `ext/ntv-player/android/mpv/pack-aar.mjs --check`（重编或更新 `ntv-libmpv.aar` 后运行） | `ext/ntv-player/android/mpv/ntv-libmpv.aar` 的二进制与许可合规审计：全部三种 ABI（`arm64-v8a`、`armeabi-v7a`、`x86_64`）、合法的 `META-INF/ntv-mpv-metadata.json`、16 KB ELF `PT_LOAD` 页对齐（`>= 0x4000`）、`SONAME: libmpv.so`、仅依赖 Android 系统库的 `DT_NEEDED`、必需的 `libmpv` API 与 `av_jni_set_java_vm` / `mpv_lavc_set_java_vm` 导出符号、零 GPL 标记 |
| `tools/check-plugins.mjs`（不在 `nsh test` 里，单独跑） | 示例与内置插件按 `plugin-sdk/ntv-plugin.d.ts` 做类型检查：导出对象的形状、宿主函数的参数、可能为 `null` 的值 |
| `plugin-sdk/test/`（不在 `nsh test` 里：`cd plugin-sdk && npm ci && npm test`，另一个运行时用 `bun test`） | 插件 SDK：它用 JavaScript 镜像的清单规则在一组清单上与宿主逐字一致（`manifest-conformance`）、把清单与代码对照的检查以内置插件为不得误报的样本（`lint`）并且每条规则各有一个必须报出的插件（`lint-rules`）、构建只拒绝应用确实加载不了的插件——计算出模块名的 `import()`、Node 模块、超过 512 KB——且文本不被转义（`build`）、命令行的参数解析、拼错的选项报错而不是吞掉下一个参数、用法文本列全每个命令的选项（`cli`）、开发服务器只监听回环地址、端口被占用给出提示、中断能退出（`dev`）、引擎查找与平台包生成（`engine`）、发布包的内容以及从应用和宿主镜像过来的数字（`package`、`mirrors`）、按应用自己的规则读得通的插件仓库索引，带上清单里的每种语言，且坏掉的索引会被拒绝而不是覆盖（`publish`）、沙箱报错的调用栈映射回 TypeScript 源码，包括嵌套目录、匿名箭头函数和模块求值期抛错（`stack`），对着本地服务器录制重定向、404 和服务器错误再离线回放整个调用、storage 跨运行保留、调用按给定语言运行直到宿主自己的报错措辞、清单没声明的配置项名会被拒绝、以及扫码登录轮询到完成（`record-storage`、`config`），以及每个模板加夸克示例的端到端生成、检查与测试（`templates`、`example-quark`） |
| `plugin-sdk/tools/packed-smoke.mjs`（不在 `nsh test` 里，改动 SDK 发布内容或引擎查找方式后跑） | 用户拿到的那个 SDK：打包、装进仓库外的工程（没有 Rust、没有 `NTV_ENGINE`），然后在里面跑 `ntvp new`、`check`、`test`，引擎来自平台包 |
| `tests/*.test.tsx`（手机形态的流程，按功能分文件：`home`、`history`、`sources`、`player`、`plugins`、`navigation`；共用的假数据与替身在 `tests/fixtures.ts`；`openApp()` 默认以 `zh-CN` 打开应用，用例按中文写，要别的语言就传 `locale`） | 语言：`zh-TW` 设备显示简体中文、应用没有的语言显示英文、选了语言立即生效且重启后保留；英文下的历史、收藏与播放页； 媒体库首页（按插件的区块排布）与详情（插件的资料、文字、按需加载的海报行进榜单页、加载失败的区块收起）、搜索、播放源自动匹配与手动选择（多个实例，一个 500；排在前面的找到了不等后面的慢站；前面只有弱匹配时用后面的强匹配、都弱时用前面的；片名搜不到时换豆瓣又名再搜并按豆瓣 id 选中；多季的剧打开最后看的季、先搜“片名第二季”、绑定按季分开、收藏按整部剧；手动选的不同名影片标为已选中，“自动匹配”撤回）、停用的播放源不参与匹配、长按调整顺序后按新顺序匹配、播放中换线路、实体键盘切全屏（面板开着时不响应）、详情页下载（先查找再弹面板）、读不了的旧下载连同数据删掉、播放源删了以后下载页与离线播放仍写下载时的播放源名、网页解析插件解锁网页播放页线路与解析失败提示、解析出的地址能续期（下载的文件标识是原选集地址，链接过期后再解析一次、新地址交回原生下载）、停用解析插件后线路又不能播、播放历史与收藏、插件（在首页来源页填 TMDB 令牌后选用、订阅与确认、没有 `@field` 的播放源插件装上就建好播放源（删了以后在插件页的“播放源”一行再建回来）、播放源自己换地址（`resolve` 的选集能匹配、播放、下载，链接过期后由它再换；写了过期时间的下载在到期前就换、30 秒内不反复换）、扫码登录（插件级：二维码、等待与已扫码、登录前标“需要登录”、确认后令牌写进配置项并测试连接；实例级：按选的网盘扫码、名称默认用选中项、两个播放源各有凭据、编辑时重新扫码换凭据）、没装网页解析插件时“我的”里没有它的入口、粘贴脚本添加（本地、不检查更新、粘贴新版本即更新并列出新增域名、同一份脚本、无效脚本、与内置或订阅的重名）、重名/非插件/API 版本太新或太旧/下载失败、自动更新、新增域名需确认、删除后退回豆瓣）、按功能筛选插件（一体插件在每个筛选里都出现）、第三方播放源插件（插件级 validate 测令牌、开关与多选一的实例配置项、先填插件配置再按字段添加实例、删除插件时删掉实例、配置不全时不可用）、苹果 CMS 播放源管理（规范化后去重、改名、删除）、主题（在我的 → 主题选用液态玻璃与浅色主题、插件页改选项后重新套用、出错时不选用）、插件仓库（按功能筛选、逐个添加、删除仓库） |
| `tests/perf-ui.test.tsx` | 无头界面性能与响应式回归套件：`TabPane` 懒挂载与重新激活、`Mine` / `Library` 的 Tab 活跃门控、`createSelector` O(1) 通知与清理、`PlayerControls` 隐藏门控、手势量化、`Artwork` 变更/卸载中止、细粒度 store 选择器（`hasHistory`、`historyCount`、`rootEntryCount`、`scrapeOf`、`resultOf`）及 `DownloadPanel` 线路名精确匹配 |
| `tests/desktop.test.tsx`、`tests/desktop-player.test.tsx` | Windows 桌面端流程测试套件，共用 `tests/fixtures.ts` 中的 `DESKTOP`（`platform: "windows"`、`1280×800`）与 `DESKTOP_MIN`（`920×600`）夹具：无分割线极简浏览侧栏（`216–240pt`）与底部固定设置（带更新徽章）、`DesktopSidebar` 与 `DesktopSettings` 的共享 `SidebarRail` 滑动高亮胶囊（含 `reducedMotion` 瞬切与零闪烁根页常驻）、自适应宽度 `SegmentedControl` / `CapabilityFilter` 滑动胶囊、单一无底边浮动 `DesktopTitleBar`（历史联动返回钮、`SnapshotGrid` 单色 `edit`/`check`/`trash` 图标操作、无移动端取消按钮）、融入 `paneStack` 的 `{ name: "search" }` 搜索路由（点入详情返回后保留结果，支持清除/返回/`Esc` 退出）、靠左桌面页头与无分割线双栏 `DesktopSettings` 中心（含彩色分类徽章与 `settingsStack` 二级子页返回栈）、全出血 `MediaDetail` 背景图延伸至 `y = 0` 透明顶栏之下及紧凑水平播放/收藏/片源操作栏、播放页铺满全窗、v1 能力门控（隐藏下载与投屏）、最小化/切后台时不暂停种子、关窗时冲刷写盘队列（`LibraryFiles.flushAll`）、外部参数与路径分类（`lib/open-external.ts`）、全局快捷键（`Ctrl+F`/`Ctrl+K`/`Ctrl+1..4`/`Ctrl+O`/`Ctrl+,`/`Ctrl+[`/`Escape`）、右键原生 `Menu.popup`、拖拽 `.torrent` 与本地媒体文件、舒展桌面密度与锚点 `SelectRow` 弹层、横滑行滚轮换算、无缝透明窗口播放顶栏（同行副标题且窗口态隐藏画面重复标题）、避开系统按钮的悬浮圆角右侧面板 `Panel side="right"`、可点击章节胶囊与 `ChapterPanel`、真实原生 `Window` 全屏同步（`F`、按钮、双击、`Esc`）、桌面指针交互（`PlayerPointer` 单击暂停/双击全屏/`wheelVolumeDelta`/悬停暂缓自动隐藏/全屏空闲隐藏光标）、`36pt` 内联播控与静音/音量滑条及扩展快捷键（`Space`/`K`/`J`/`L`/`M`/`N`/`ArrowUp`），以及桌面端鼠标侧键后退（`onAuxClick`） |
| `tests/tv.test.tsx`、`tests/audio-passthrough.test.tsx`、`ui/glass.test.tsx`、`ui/tab-layout.test.tsx` | Android TV 10-foot 大屏界面（`TV` 夹具，`platform.idiom: "tv"`）：`TvShell` 208pt 左侧栏、48pt 安全边距、逐级返回至首页、双栏 `TvSettings`、本机手动「电视模式」热切换与导航栈重建、遥控器全屏播放器（`tv-player-harness.tsx`：5 秒自动隐藏、隐藏控制栏时左右键 ±10 秒 `GestureHud` 快进/退、控制栏或抽屉打开时自动交还原生焦点）；跨平台 HDMI / WASAPI 音频源码直通偏好、`PlayerSettings` 模式/编码芯片与流信息遥测（`components/player/quality.test.tsx`）；NSH 0.10.0 原生 `glassEffect` / `glassTintColor` / `backdropFilter` 单测（`ui/glass.test.tsx`）与底栏滑动液态玻璃透镜物理换算单测（`ui/tab-layout.test.tsx`） |
| `ext/ntv-torrent`（`cargo test` / `nsh test`） | P2P 运行时懒初始化（离线解析不启动 `librqbit`）、本地回环 Range 服务器（`200`/`206`/`416`/`403`/`404` 及客户端断连清理）、Windows 文件名清洗与保护活跃流的 LRU 缓存淘汰，以及单活跃内置流式播放 |
| `tests/desktop-search.test.tsx`、`tests/desktop-chrome.test.tsx`、`tests/desktop-buttons.test.tsx`、`tests/spacing.test.tsx` | 桌面顶栏、间距、搜索与按钮回归套件，共用同一组夹具：统一 44 点 `DesktopTitleBar` 左侧渲染返回钮加语境搜索框（仅在首页、片库与搜索结果页显示 `200px ↔ 300px` 聚焦弹簧伸缩的 `36pt` 搜索框，取代冗余文字标题）或其余页面的标题（`MediaDetail` 隐藏标题），右侧仅放单色图标尾部操作；`Ctrl+F` / `Ctrl+K` 原地聚焦或从其余页面打开并聚焦搜索（`Esc` 与返回回到原页面）；切换侧栏根页保留 `Home` 常驻不重拉不闪骨架屏；主浏览侧栏保持单色 `<Icon>` 而 `DesktopSettings` 分类徽章与活跃桌面 `IconTile` 呈语义 `TILE_BG` 彩色（灰色未配置项保持柔和 `bg-secondary`，手机/平板保留彩色 iOS `IconTile`）；自绘桌面 `confirm()` `<Dialog role="alertdialog">`（`ConfirmDialogHost`）、居中 `Panel side="bottom"` 模态窗、统一无边框 `Feedback` 提示卡与限宽 `360px` 的 `LibraryMatch` 搜索框；桌面端剧照灯箱无关闭/返回按钮（`Esc` 与点击背景关闭，手机保留右上角关闭钮）；桌面单行输入框（`h-9` 36pt）聚焦时加深底色而不画描边；桌面页面级表单/设置 `ButtonRow` 统一左对齐且主操作在前（模态弹窗保持右对齐，手机保持通栏）；`tests/spacing.test.tsx` 校验严格 4pt 格式塔间距、`760px` `READABLE` 栏宽与桌面满宽卡片几何（`pl-14` `56pt` 子行对齐） |
| `lib/*.test.tsx` | 插件地址整理与更新判定、权限说明；插件仓库解析（格式 2、功能只认识的）；播放错误文案；猜你喜欢合成；下载状态文字；`cache.test.tsx`（`GenerationalCache` 与 `AsyncTtlCache` TTL、在途合并及 `AbortSignal` 取消）；`remote-image.test.tsx`（条数/字节双上限 LRU、在途饱和与 `AbortSignal` 取消）。调用文字函数的用例开头先设好要检查的语言（`setLocale("zh-CN")`；nsh 测试默认 `en-US`），旁边配英文用例 |
| `tests/library.test.tsx`、`lib/library/wall.test.tsx` | 刮削：选择播放源页没有海报的片子按片名到豆瓣刮一张、写进片库索引、再进来不重复刮。片库流程：选播放源 → 点进目录 → 添加、扫描、刮成海报墙（刮到的有海报、没刮到的文字海报），再加另一个播放源的目录后同一部聚成“2 个来源”，选从哪个播后进豆瓣详情、绑定是选的那个；没刮到的手动选影视后并进同一张海报、写进索引。纯逻辑：海报墙的聚合（同一影视聚成一张、没刮到的按片名聚、同一来源不重复、按最近添加排、季）、逐层扫描（同一目录只列一次、子目录失败跳过并标为没列全、根目录失败报错、超过层数停下）、并进索引（保留添加时间与手动匹配、列全 / 没列全、别的目录不动）。刮削时片名搜不到再用插件给的又名搜（`tests/library.test.tsx`）。内置 WebDAV、SMB 的 `browse` 测试在 `source/webdav_tests.rs`、`smb_tests.rs`。嵌套的片库目录（`tests/library.test.tsx`）：先加子目录再加根目录时根目录跳过它、各算各的部数、记下 `within`；根目录已添加时点进下面的目录显示“已包含”；删掉子目录后影片交给根目录、重扫后部数合在一起；`walk` 遇到别的片库目录时跳过、记在 `skipped`、不算没列全（`wall.test.tsx`） |
| `store/*.test.tsx` | 影视键与快照（多季的剧每季单独、整部剧的键、季名与这一季的海报年份）；播放历史（多季的剧整部一条、最后看的季）；`contracts.test.tsx`（记忆化注册表、同版本粘贴修改的 `pluginIdentity` 失效、拆分的 `library-index` 脏标记、下载快照差分与细粒度选择器） |
| `lib/match/*.test.tsx` | 片名解析（零宽字符、季号的各种写法与中文数字、括号与版本标注、末尾年份、不当季号的数字）；匹配打分（强弱分档、季号 / 年份 / 类型冲突、豆瓣 id、共用 id 的重制版排后、又名与译名、开头相同）；搜索关键词 |
| `components/player/media-actions.test.tsx` | 通知栏、锁屏操作落到本地播放器或电视：播放、暂停、跳转限定在本集范围内，时长未知时不前后跳，没有下一集时不换集 |
| `ext/ntv-smb`（`cargo test`） | SMB：地址解析（端口、中文与空格解码、主机小写、根目录、不收写了账号密码的与 `..`，含编码的 `/` 里藏着的）、`Authorization: Basic` 取账号（密码里有冒号、没有为访客、调试输出不带密码）、出错原因、连接池按密码也分开、登录被拒后 10 分钟内不联网直接报登录失败。`mock_tests.rs` 起一台本地假 SMB2 服务器，验证达到 `MAX_ENTRIES` 提前关闭的流式列目录、无锁并发列目录、流水线读取、小步顺序读避免切碎与跳转取消旧 epoch 预读。`live_tests.rs` 对着真服务器：设 `NTV_SMB_TEST=smb://主机[:端口]/共享/目录`（里面要有一个非空文件，只读）与 `NTV_SMB_TEST_USER`、`NTV_SMB_TEST_PASSWORD` 后跑，列目录、一次读满（跨好几个请求块）与分段读一致、读到末尾与越过末尾、同一条连接再列、文件当目录 / 目录当文件、找不到、密码错误；没设时跳过 |
| `ext/ntv-native` 的 `host_tests.rs`、`source/smb_tests.rs` | `media.parseName` / `media.classify`：给插件的字段、条目缺字段与大小写成字符串也行、季文件夹带 `folder` 与 `context`、配上的字幕与字幕文件夹（`folder` 下标的条目只配字幕）、参数不对的原因。`smb.list`：凭据与访客、地址里的中文编码、端口不影响 `@hosts`、没声明的主机与写了账号密码的地址不联网、出错原因原样给插件；内置 SMB 插件在假共享上：测试连接并整理地址（含 Windows 写法 `\\主机\共享`）、找片（含分类文件夹下面的剧）、电影与剧集详情（地址编码、凭据进 `Authorization`、宿主配的字幕带语言、按集号排）、原盘正片、片库逐层、列表走缓存且按账号分开、访客不带凭据 |
| `ext/ntv-player/src/downloads.rs`、`media.rs` | 下载状态按 Java 写出的名字读出，不认识的当作排队；这一集与续期标记；读不了的一项单独跳过；`PlayMedia` 的缺省值、9 种 `MediaSubtitleFormat` 往返序列化与是否走分段传输 |
| `ext/ntv-player/src/mpv/` | 桌面宿主可单测的 `libmpv` 领域逻辑：`ntv://` 流 ID 解析（`mod.rs`）、`decoderMode` / `resizeMode` / `quality` / `subtitleStyle` 与 `sub-margin-y` 映射（`state.rs`）、外挂字幕 UTF-8 / UTF-16 有无 BOM / GB18030 / Big5 / Shift-JIS / EUC-KR / Windows-1252 编码检测与 VobSub `.idx` → `.sub` 同伴地址推导（`subtitle.rs`）、轨道菜单生成 / 蓝光 MPLS PID 语言补齐 / 清晰度选档 / HDR、位深与解码器遥测（`tracks.rs`），以及桥接/FFmpeg/mpv 错误归类（`errors.rs`） |
| `ext/ntv-player/src/cast/` | 投屏：SSDP 应答、描述文档（内嵌设备、URLBase、相对地址）、SOAP 请求与应答（转义、不规范 XML、时间格式、DIDL-Lite `DLNA.ORG_OP=01`）、HTTP 响应（长度 / 分块 / 读到关闭、接近整数上限的分块长度、没完的一行、一点点挤过时限的响应）、一台设备用大量地址灌满搜索、按 `url` 与 `key` 识别容器 MIME、`prepare` 裁剪地址空白、列表改写（主列表走代理、直连 CDN 走 WHATWG `Url::join` 而代理中转走对齐 Media3 的 RFC 3986 解析以保留非 ASCII UTF-8 路径/默认端口/大写主机名、先去广告、清晰 `/m.m3u8` 与 `/s.<ext>` 路径后缀）、本机假电视上的完整会话、换投下一集时上一集的会话只退出不让电视停。投不了时投屏层写明原因（`tests/player.test.tsx`） |
| `ext/ntv-player/src/ads/` | 去广告：lz（独立目录、同目录编号跳开）/bf/ff/ry（频繁分隔不误删）几个站的真实列表；帧率指纹、文件名格式、编号重来、无分隔混入、正片换目录不误删、CUE 标记、关键字目录、删太多视为误判、直播不处理、UTF-8 与尾部边界 `#EXT-X-ENDLIST` 扫描、密钥补回 |

无头测试可用 `open({ storage, network })` 预置存储（插件订阅 `ntv.plugins.v1`、配置项 `ntv.plugin-settings.v1`、播放源实例 `ntv.instances.v1` 等，见 [architecture.md](architecture.md#插件的状态store)）和伪造网络响应（键为 `"POST https://…"`，裸地址是 GET）；原生播放器在无头环境中也能挂载。插件的测试写法见 [plugins/debugging.md](plugins/debugging.md#自动测试)。

插件在插件线程上执行，结果比界面的其他更新晚几毫秒到：测试里点插件给出的内容（海报、区块）之前先 `waitFor` 它，等加载完成的状态用 `waitUntil`（如 `app.enabled("role:button[收藏]")`），不要假设 `open` 之后插件的数据已经在屏幕上。

## 真机验证（任意模拟器或手机）

常用 `adb` 命令（设备按 adb 的规则选：只连了一台就用它，否则看 `ANDROID_SERIAL`；这里的命令按 POSIX shell 写，Windows 上用 Git Bash）：

```sh
adb shell am force-stop com.ntv.app && adb shell monkey -p com.ntv.app 1   # 重启应用
adb exec-out screencap -p > .nsh/shot.png                                   # 截图
adb logcat -b crash -d                                                      # 应用崩溃记录
```

注意：

- 播放页控制层 3 秒自动隐藏，而一次 `uiautomator dump` 要一秒多：读进度前先点一下画面，读完立刻做下一步。
- 日志里 `Shutdown thread` 的 `SIGSEGV` 是 `uiautomator` 退出时自己崩的，与应用无关；判断应用崩溃看 `adb logcat -b crash -d`（筛选 `com.ntv.app`）。
- adb 输不了中文，搜索关键词用数字（如「2026」）。
- 手势中途的画面：`input swipe` 进行中截图拿到的是旧画面，看不到手势提示。要按住手指截图，用 `adb shell "input motionevent DOWN x y; input motionevent MOVE …"`，截完再 `input motionevent UP x y`。
- 两次 `input tap` 间隔不到 0.3 秒会被当成双击（播放 / 暂停）。
- 设备上装的是正式签名的包时，调试签名的包装不上（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`）。不想卸载（会清数据）就用发布密钥打到别处：`nsh package --target android --abi x86_64 --out .nsh/devpkg --keystore keys/ntv-release.p12 --key-alias ntv`（密码经 `NSH_KEYSTORE_PASSWORD` 传入，见 `tools/release-android.mjs`），再 `adb install -r`。
- 平板布局：`adb shell wm size 1920x1200; adb shell wm density 240`，测完 `wm size reset; wm density reset`（MuMu 默认的 1080×1920 @280 已是平板，约 617×1097dp）。转屏：`adb shell settings put system accelerometer_rotation 0` 后 `adb shell settings put system user_rotation 1`（横）/ `0`（竖），测完把 `accelerometer_rotation` 改回 1。
- 无头测试默认是手机形态（`FORM === "phone"`）；`tests/tablet.test.tsx` 共用 `TABLET` 夹具（`platform.idiom: "pad"`），`tests/desktop.test.tsx` 与 `tests/desktop-player.test.tsx` 共用 `DESKTOP` 夹具（`platform: "windows"`、`1280×800`、`FORM === "desktop"`——启动时定下，每次 `openApp` 都要给）。Windows 桌面端视觉验证可直接跑 `nsh run --target windows` 或 `nsh test --target windows`（`1280×800` 与最小窗口 `920×600`，深浅双主题），核对标题栏避让窗口控制按钮、侧栏对齐、悬停与 `focus-visible` 状态、右键 `Menu.popup`、文件拖拽高亮及窗口/全屏播放控制条。Android 平板版式与动效只能真机看，每次改界面横竖各过一遍：首页（顶栏的搜索框与下载、我的两枚圆钮、大横版卡露出下一张的边）、搜索（点搜索框弹簧展开、首页淡出，取消收回；`screenrecord` 录下来用 ffmpeg 抽帧看过程）、详情页（横放：背景图铺满、左栏靠左、选集在第一屏底部露出；竖放：居中；旋转后“继续播放”等状态还在）、搜索与历史的网格（左右边缘与分区标题对齐）、“我的”（左右分栏：左栏分组列表、选中项衬底，右栏推进与返回；竖放时右栏的海报网格按手机的边距）、插件 / 播放源等列表页（居中一栏）、播放页（非全屏时上下排：视频、封面与片名、简介、选集、演职员，竖排视频不动、下面的内容自己滚（滚到底后点视频仍能叫出控制层、不会按到底下的选集），横放整页滚动，返回钮一直显示；在视频上竖滑调亮度音量、不带动页面；旋转、进出全屏后接着播；播放设置从右侧出来）、详情页下载面板（底部居中、最宽 600）。

## 后台播放

- 播放中按 Home：`adb shell dumpsys activity services com.ntv.app` 应有 `NtvPlaybackService`，`isForeground=true types=0x00000002`；`adb shell dumpsys media_session` 里 `package=com.ntv.app` 的会话为 `PLAYING`，描述是“片名, 播放源名 · 集名”。
- 在后台用系统的媒体控制驱动（走的是会话 → TSX → 播放器整条链）：`adb shell cmd media_session dispatch pause | play | fast-forward | rewind | next`；暂停后会话里的 `position` 与上一次的差应约等于经过的时间（证明后台一直在播），`fast-forward` 前进约 10 秒，`next` 后描述换成下一集。
- 息屏：MuMu 上电源键（26）不会真的息屏，用 `adb shell input keyevent 223`（`dumpsys power` 的 `mWakefulness=Asleep`），唤醒用 224。MuMu 没有开 Doze（`deviceidle force-idle` 无效），深度休眠只能在真机上验证。
- 离开播放页后服务、会话、通知都应消失。

## 下载

- Android 14 起下载由用户发起的数据传输作业保活：加入下载后 `adb shell dumpsys jobscheduler com.ntv.app` 应有 `NtvDownloadJob`，`started as UIJ: true`；通知“正在下载 N 项”带进度；下完 3 秒内作业结束、通知收起。退到后台时 `du -sh` 应继续增长，`dumpsys activity processes com.ntv.app` 里 `isFrozen=false`。
- 重启后接着下：下载中 `adb install -r` 覆盖安装（或进程被杀），再打开应用，没下完的应自己接着下、作业重新出现。
- 下载在 `/sdcard/Android/data/com.ntv.app/files/downloads`（`adb shell du -sh …` 看大小，删除后应回到几十 KB）。
- 下载的列表去没去广告：缓存目录里开头是 `#EXTM3U` 的小 `.exo` 文件就是缓存的播放列表，与线上原列表比分片数与广告目录。
- 离线播放是否走网络：MuMu 没有 root，不能单独断应用的网；比较播放 30 秒前后 `/proc/net/dev` 里 eth0 / wlan0 的接收字节（离线应只有零点几 MB，在线约 8 MB）。
- 无头测试用 `open({ modules: { "ntv-player": { "Downloads.list": …, "Downloads.add": … } } })` 替身（替身的调用一律返回 Promise，`store/downloads.ts` 两种都接）。

## 投屏

对着同一局域网内的 DLNA 渲染端（智能电视 / 盒子 / 桌面 DLNA 渲染器）验证：

- 在播放页点“投屏”应经 SSDP 发现设备；投放后 HLS 列表经 `CastProxy` 改写（先去广告，分片默认直连 CDN，带请求头或本地下载时经手机中转，代理路径带清晰 `/m.m3u8` 与 `/s.<ext>` 后缀）；
- 中转路径（选集带请求头，或按 `media.key` 匹配并从本地 `SimpleCache` 服务的已下载单文件 / HLS）：分片与文件走 `…/s.<ext>?u=<地址>`，返回容器 MIME、`transferMode.dlna.org` / `contentFeatures.dlna.org` DLNA 响应头，并按 RFC 9110 夹紧 Range（`bytes=a-b`、`bytes=a-`、`bytes=-n` 结合 `SimpleCache` `ContentMetadata` 返回 `206` 与精确 `Content-Range` 总长，越界返回 `416 Range Not Satisfiable`），保留重定向后 `exo_redir` 基址与 Media3 RFC 3986 HLS 缓存键；
- 放行清单：请求不在本次会话改写目标内的地址应返回 403（日志 `ntv.cast: refused an address the proxy did not hand out`）；错的会话 id 应返回 404；
- 息屏与自动下一集：投屏中用 `adb shell input keyevent 223` 息屏，确认 `dumpsys power` 持有 `ntv:cast` 唤醒锁、后台持续轮询并自动续投下一集；结束投屏后放开唤醒锁且代理端口不再监听（`adb shell ss -ltn`）。
- Rust 侧 `ext/ntv-player/src/cast/tests.rs` 起一台进程内假电视跑真正的会话线程（含不规范的应答 XML）。

## 断流 / 出错重试

不要用 `svc wifi disable` 断网：MuMu 的 adb 也走模拟器网络，会一起断掉。系统代理（`settings put global http_proxy`）对正在播放的连接不生效。做法是在电脑上用可控的本地 HTTP 服务器（可切 503 或停止响应）提供 3 分钟测试 HLS，经 `adb reverse tcp:8090 tcp:8090` 转到设备，再用本地测试播放源插件接入：

```sh
# 生成 3 分钟测试 HLS（只需一次）
ffmpeg -f lavfi -i testsrc=size=640x360:rate=25 -f lavfi -i sine=frequency=440 -t 180 \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 50 -c:a aac -b:a 64k \
  -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_filename .nsh/hls/seg%03d.ts .nsh/hls/index.m3u8
```

播放测试片期间：

- 让本地服务器返回 503（并断开现有连接）：缓冲耗尽（约 40 秒）后应显示「播放失败：视频服务器出错（503）」；
- 恢复服务后点「重试」，应从出错位置续播（testsrc 画面角上的秒数可对照）。

测完删除测试播放源，`adb reverse --remove tcp:8090`。

## 去广告

用本地测试播放源插件（或真实带广告的资源站片源）在真机上播放带广告的 HLS 列表：查看 logcat 里去掉的广告段数与时长，核对总时长已扣除广告，拖动越过原广告位置确认顺畅续播。真实列表的自动化去广告覆盖在 `ext/ntv-player/src/ads/`（样本在 `ext/ntv-player/tests/fixtures/ads/`）。

调出控制层时点画面左侧（如 `120,450`）：画面中间一排是后退 10 秒、播放/暂停、前进 10 秒，点中会跳转或暂停。

## 音频与软件视频解码（`libmpv`）

MuMu 的系统音频解码器只有 AAC 与 FLAC（`adb shell "cat /vendor/etc/media_codecs*.xml /apex/com.android.media.swcodec/etc/media_codecs*.xml"` 可查），正好用来验证 `libmpv` 的完整 LGPL FFmpeg + `dav1d` 解码。生成一部 5 条音轨的测试片（语言各不相同，菜单里好认），用支持 `Range` 的本地 HTTP 服务器提供 `.nsh/hls/`（`adb reverse tcp:8090 tcp:8090`），经本地测试播放源插件交给应用：

```sh
pan='pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0'
ffmpeg -y -f lavfi -i testsrc2=size=1280x720:rate=25:duration=180 -f lavfi -i sine=frequency=440:duration=180 \
  -filter_complex "[1:a]asplit=5[a0][a1][a2][a3][a4];[a1]${pan}[s1];[a2]${pan}[s2];[a3]${pan}[s3];[a4]$pan,aresample=48000[s4]" \
  -map 0:v -map '[a0]' -map '[s1]' -map '[s2]' -map '[s3]' -map '[s4]' -c:v libx264 -preset veryfast -b:v 500k \
  -c:a:0 aac -ac:a:0 2 -c:a:1 ac3 -c:a:2 eac3 -c:a:3 dca -c:a:4 truehd -strict -2 \
  -metadata:s:a:0 language=chi -metadata:s:a:1 language=eng -metadata:s:a:2 language=jpn -metadata:s:a:3 language=fre -metadata:s:a:4 language=ger .nsh/hls/codecs.mkv
```

经本地测试播放源播放 `codecs.mkv`：

- 播放设置的“音轨”列出 5 条：中文 · AAC 立体声、英语 · AC-3 5.1、日语 · E-AC-3 5.1、法语 · DTS 5.1、德语 · TrueHD 5.1；
- 逐个切换：画面接着走、不报错，“信息”的“音频解码”分别显示 `FFmpeg (aac)` / `FFmpeg (ac3)` / `FFmpeg (eac3)` / `FFmpeg (dca)` / `FFmpeg (truehd)`，`adb shell dumpsys media.audio_flinger` 的输出线程 `Standby: no`（有 PCM 在写）；
- 解码模式切换：在播放设置“解码”中切换**自动**（支持硬解的片源优先走零拷贝 `MediaCodec (mediacodec)`，不可用时回退 `MediaCodec (mediacodec-copy)`，遇到 10-bit H.264、High 4:4:4、RealVideo、WMV、VC-1 等硬件不支持的规格自动回退 `FFmpeg (...)` / `dav1d (SW)`）与**软解**（`hwdec=no`，“信息”的“视频解码”实时切到 `FFmpeg (...)` 或 `dav1d (SW)`，不中断播放且重启后保留）。

测完把那部影视的播放源换回去，删除测试播放源，`adb reverse --remove tcp:8090`。连着切轨道时关面板点背景，别连按返回键：面板没开时会退出播放页甚至应用。

## 字幕

Media3 的测试素材里有 PGS、VobSub 样片（各约 1.2 秒），用 `-stream_loop` 铺满一段测试画面，再加一条 SRT（斜体、颜色）与一条 ASS（顶部样式、行内颜色与粗体、\\move 动画），封成一部 4 条字幕的测试片：

```sh
m='https://raw.githubusercontent.com/androidx/media/1.11.1/libraries/test_data/src/test/assets/media/mkv'
curl -fsSL "$m/sample_with_pgs_subtitles.mkv" -o .nsh/subs/pgs.mkv
curl -fsSL "$m/sample_with_vobsub.mkv" -o .nsh/subs/vobsub.mkv
# text.srt、styled.ass 自己写几十句，每 4 秒一句
ffmpeg -y -f lavfi -i testsrc2=size=1280x720:rate=25:duration=118 -f lavfi -i sine=duration=118 \
  -stream_loop 94 -i .nsh/subs/pgs.mkv -stream_loop 94 -i .nsh/subs/vobsub.mkv -i .nsh/subs/text.srt -i .nsh/subs/styled.ass \
  -map 0:v -map 1:a -map 2:s -map 3:s -map 4:s -map 5:s -c:v libx264 -c:a aac -c:s:0 copy -c:s:1 copy -c:s:2 srt -c:s:3 ass \
  -metadata:s:s:0 title=PGS -metadata:s:s:1 title=VobSub -metadata:s:s:2 title=SRT -metadata:s:s:3 title=ASS -t 118 .nsh/hls/subs.mkv
```

按「音频与软件视频解码」一节的办法提供并播放 `subs.mkv`，“字幕”里有 PGS、VobSub、SRT、ASS 四条：PGS 与 VobSub 显示样片里的 “This is the first subtitle.”（位图）；SRT 的斜体与金色保留；ASS 由 `libmpv` 内置的 `libass` 原生渲染（使用符号链接的系统 CJK/Latin 字体）：底部一句的“绿色”“粗体”生效，顶部是带蓝边的黄字，“移动动画 →”从左往右移动；切回别的字幕时上一条字幕干净清掉；控制层出现时，默认位置的字幕经 `sub-margin-y` 抬到进度条上方（竖屏与全屏各看一次）。

## 外挂字幕

苹果 CMS 没有字幕字段，用一个测试插件（放在 `.nsh/hls/subtest.js`，由本地 HTTP 服务器一起提供）：`source.detail` 给两条线路（`codecs.mkv`、`index.m3u8`），每集带多条 `subtitles`：UTF-8 的 `text.srt`、GBK 编码的 `gbk.srt`（`zh-Hans`）、`styled.ass`、VobSub `vob.idx`（同目录放同伴 `vob.sub`），以及一条不存在的 `missing.srt`。「我的 → 插件 → 添加插件」填 `http://127.0.0.1:8090/hls/subtest.js`（没有配置项，装上就建好播放源），在一部影视的“选择播放源”里选「外挂字幕测试片」：

- “字幕”里列出全部外挂项；开播时本地服务器的日志里**没有**字幕文件的请求（选中才懒加载）；
- 选 `text.srt` 显示斜体与金色；选 `gbk.srt` 正常显示中文（由 `mpv/subtitle.rs` 自动识别并转 UTF-8）；选 `styled.ass` 由 `libmpv` 内置的 `libass` 原生渲染；选 `vob.idx` 会自动拉取 `vob.idx` 与同伴 `vob.sub` 并显示位图字幕；
- 选 `missing.srt`：日志里 `missing.srt` 404，**播放照常**、不出错误层；
- 切到 HLS 线路再选外挂字幕，同样正常显示。

格式：同一个测试插件再加几条线路——DASH（`ffmpeg … -f dash -seg_duration 4 dash/manifest.mpd`）、TS（`-pix_fmt yuv420p -f mpegts sample.ts`）、AVI（`-c:v mpeg4 -c:a mp3 sample.avi`）、WMV/ASF（`-c:v wmv2 -c:a wmav2 sample.wmv`）或 MPEG-PS（`-c:v mpeg2video -c:a ac3 sample.mpg`），逐条播放应都能出画面；DASH 线路“下载”这一集应显示“已下载”（本地服务器日志里音视频两路 `chunk-stream*-*.m4s` 都取到最后一段）。注意即使遇到硬件 MediaCodec 拒绝的 High 4:4:4 片源，`libmpv` 也会自动回退 CPU 软解；只在专门验证硬解（`MediaCodec (mediacodec)` / `MediaCodec (mediacodec-copy)`）时需要指定 `-pix_fmt yuv420p`。

测完在插件页删除这个插件（连同它的播放源），删掉测试下载，把那部影视的播放源换回去。

## 清晰度与视频信息

ffmpeg 做一部三档的 HLS（10 分钟，太短会整个缓冲完、切档后不再取分片，看不出变化）：

```sh
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=25:duration=600 -f lavfi -i sine=duration=600 \
  -filter_complex "[0:v]split=3[v1][v2][v3];[v2]scale=1280:720[v2o];[v3]scale=854:480[v3o]" \
  -map "[v1]" -map "[v2o]" -map "[v3o]" -map 1:a -map 1:a -map 1:a -c:v libx264 -preset ultrafast -pix_fmt yuv420p \
  -b:v:0 3000k -b:v:1 1500k -b:v:2 700k -g 50 -c:a aac -f hls -hls_time 4 -hls_playlist_type vod -master_pl_name master.m3u8 \
  -var_stream_map "v:0,a:0 v:1,a:1 v:2,a:2" -hls_segment_filename "abr/v%v/seg%03d.ts" "abr/v%v/index.m3u8"
```

放在 `.nsh/hls/abr/`，按「外挂字幕」一节的办法用测试插件给出 `abr/master.m3u8`。播放设置的“清晰度”列出 自动 · 1080p · 720p · 480p，“自动”后面写正在播的那一档；选 720p / 480p / 1080p 后本地服务器日志里的分片换成 `v1` / `v2` / `v0`；选 480p 后重启应用再播，一开始就取 `v2`。“信息”里的画面尺寸跟着变。字幕样式：选一条文字字幕（SRT），字幕大小“特大”、底色“半透明底”，竖屏与全屏各看一次。

延迟：在「字幕」一节的测试片上选 SRT（每 4 秒一句、显示 3 秒），字幕延迟调到 +2.0 秒后调出控制层看时间：某句应在原来的区间往后挪 2 秒才出现（如 00:37 时原本显示第 10 句，这时没有字幕）。音频延迟 +1.0 秒后“信息”里的丢帧数应跳一下（画面往前追），播放不出错；声画是否同步只能拿真片听。

## 蓝光与 DVD

做一部 2 分钟的蓝光测试片：1080p H.264，TrueHD 5.1、24 位 LPCM 立体声、AC-3、E-AC-3、DTS 五条音轨，再拷进 Media3 测试素材里的 PGS 字幕（「字幕」一节的样片），用 ffmpeg 的 m2ts 模式（192 字节源包、蓝光的流类型编号）封装：

```sh
pan='pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0'
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=24:duration=120 -f lavfi -i sine=duration=120:sample_rate=48000 -stream_loop 96 -i .nsh/subs/sample_with_pgs_subtitles.mkv \
  -filter_complex "[1:a]asplit=5[a0][a1][a2][a3][a4];[a0]${pan}[t];[a1]aformat=channel_layouts=stereo[l];[a2]${pan}[c];[a3]${pan}[e];[a4]${pan}[d]" \
  -map 0:v -map '[t]' -map '[l]' -map '[c]' -map '[e]' -map '[d]' -map 2:s -c:v libx264 -preset ultrafast -pix_fmt yuv420p -b:v 3000k \
  -c:a:0 truehd -c:a:1 pcm_bluray -sample_fmt:a:1 s32 -c:a:2 ac3 -c:a:3 eac3 -c:a:4 dca -c:s copy -strict -2 -t 120 -f mpegts -mpegts_m2ts_mode 1 .nsh/hls/bd.m2ts
```

再拷一份不带扩展名的（`bdclip`，模拟网盘的 `fid:` 地址），放进 `BDMV/STREAM` 用 IMAPI2 刻一个 UDF 2.50 的 ISO（`FileSystemsToCreate = 4`、`UDFRevision = 0x250`，PowerShell 里经 COM 调，镜像流用一小段 C# 写到文件）；同样准备一份未加密 DVD ISO（含 `VIDEO_TS/VTS_01_1.VOB`，UDF 或 ISO-9660，如 `ext/ntv-player/tests/fixtures/disc/dvd.iso` 或真实 DVD MPEG-2 + AC-3 镜像）。用支持 `Range` 的本地 HTTP 服务器提供文件，按「外挂字幕」一节的办法用测试插件给出四条线路（M2TS、无扩展名写 `playable: true`、蓝光 ISO、DVD ISO）：

- 每条都能播、拖动进度能跳；蓝光测试片的“音轨”列出 TrueHD 5.1、PCM 立体声、AC-3 5.1、E-AC-3 5.1、DTS 5.1，逐个切都有声音（`dumpsys media.audio_flinger` 的 `Standby: no`），“信息”的“音频解码”分别是 `FFmpeg (truehd)` / `FFmpeg (pcm_bluray)` / `FFmpeg (ac3)` / `FFmpeg (eac3)` / `FFmpeg (dca)`；
- “字幕 1”是 PGS，显示样片里的 “This is the first subtitle.”；带 `BDMV/PLAYLIST/*.mpls` 的蓝光 ISO 可跨多片段无缝分支连续播放；
- DVD ISO 自动拼接主标题集 `VTS_XX_[1-9].VOB`（跳过菜单 VOB）并由 `libmpv` 直接播放 MPEG-2 + AC-3；
- 无扩展名的线路开播时本地服务器日志里先有一次 64 KiB 开头读取（`DiscLayout.PROBE_BYTES`）；ISO 线路先有寥寥数次大块区间读取（UDF / ISO-9660 / MPLS 经 `SectorCache`）。

## SMB

没有现成的 SMB 服务器时，Windows 本机的 SMB 服务可以验证连接与登录：模拟器上 `adb reverse tcp:4450 tcp:445`，「我的 → 播放源 → 添加播放源」选内置的「SMB 共享」，地址 `smb://127.0.0.1:4450/Users`：

- 随便填一个账号：“测试并保存”报“SMB 登录失败：用户名或密码不对”（协商、NTLM 都走到了）；
- 端口改成没有服务的 4451：几秒后报“连不上 SMB 服务器：连接失败或中断”，不卡住。

能登录的共享（NAS，或 Windows 上新建共享文件夹与本地账号，要管理员权限）再验证播放这条路：共享里放一部电影与一个剧集文件夹（带同名 `.chs.srt` 字幕）、一个原盘文件夹，按真实地址添加播放源（模拟器连局域网的主机直接写它的地址；连本机用上面的 reverse 端口）：

- 找片、详情、播放、拖动；外挂字幕列出并显示；“信息”里的码率正常，播放不卡；
- 下载一集，下载页显示进度、下完离线播放；
- 投屏（经代理中转）；
- 把这个播放源的目录加进片库，扫出海报墙；
- 改错密码后播放：播放页显示“SMB 登录失败：用户名或密码不对”。

## 请求头（Referer）

在电脑上起一个只放行 `Referer: https://ntv.test/` 的本地 HTTP 服务器或代理（`adb reverse tcp:8899 tcp:8899`），通过它播放 HLS 流：不带选集请求头返回 403，带上 `Referer: https://ntv.test/` 正常播放。

## 响应大小上限

nsh 的 `fetch` 与图片加载会把整个响应放在内存里，`tools/nsh-patches/0001-response-bodies-at-most-64-mib.patch` 让响应体超过 64 MiB 的请求直接失败。装好打过补丁的运行时（`tools/release-android.mjs`，或按 development.md「nsh 补丁」设好 `NSH_RUNTIME`），转发一个本地 HTTP 服务器（`adb reverse tcp:8090 tcp:8090`），提供 `/large`（声明 `Content-Length: 1073741824`）与 `/endless`（无长度、持续输出）：

- 「我的 → 插件 → 添加插件」填 `http://127.0.0.1:8090/large` 立即显示「文件过大，不像是 NTV 插件」（应用自己按 `Content-Length` 判断的 512 KB 插件上限），填 `http://127.0.0.1:8090/endless` 一秒内显示同样的提示：应用读到这个上限就停（`lib/read-limit.ts`），Native Heap 几乎不动；
- 添加苹果 CMS 播放源、接口地址填 `http://127.0.0.1:8090/endless`（插件发的请求，由内核整段攒在内存里），测试在 nsh 的上限处失败：「连接失败：插件的 source.validate 出错：网络错误：the response body is larger than 64 MiB」；
- 指向 `/endless` 的海报图加载干净失败，`adb shell dumpsys meminfo com.ntv.app` 的 Native Heap 不涨。没有补丁 `0001` 时，插件的请求会一直收到 15 秒的请求超时（MuMu 上收了 1.7 GB，Native Heap 超过 1 GB），最后报「请求超时」。

## 应用内更新

清单和 APK 都来自 GitHub，所以用本地服务器代替一个 release（见 `docs_zh/release.md`「应用内更新」）。用同一个签名密钥打两个包，一个是已安装的，一个是「新版本」：

```sh
node -e "const f='nsh.json',j=require('./'+f);j.version='1.0.1';j.build=2;require('fs').writeFileSync(f,JSON.stringify(j,null,2)+'
')"
NSH_RUNTIME=$(node tools/nsh-runtime.mjs) nsh package --target android --abi x86_64 --out /tmp/newer   # 更新包
git checkout nsh.json
NSH_RUNTIME=$(node tools/nsh-runtime.mjs) nsh package --target android --abi x86_64 --out /tmp/running # 装在设备上的
```

把 `/tmp/newer/NTV.apk` 以 `NTV-1.0.1-x86_64.apk` 的名字放到一个目录里，旁边放 `update.json` 指向它并填上真实的 `sha256` 与 `size`（格式见 release.md，`notes` 写 `en` 和 `zh`），用 HTTP 伺服这个目录，`adb reverse tcp:8099 tcp:8099`，把 `lib/app-update.ts` 里的 `RELEASE` 指向 `http://127.0.0.1:8099/`，再装 `/tmp/running/NTV.apk`（设备上若装过发布密钥签名的包，要先卸载：Android 拒绝换了密钥签名的更新，这时 `nsh package --run` 只会把旧应用重新拉起来）。

- 启动检查之后「我的」里写「关于 · 有新版本 1.0.1」，「关于」页多出「应用更新」一行，右侧徽章是版本号；
- 更新页按界面语言显示更新说明，点「更新」开始下载（按钮上写百分比），下完变成「安装」，点它弹出系统的安装确认（首次还会让你允许安装未知应用）；确认后应用被替换并退出；
- 重新打开新版本，更新页显示「已是最新版本」；
- 点「跳过此版本」后，入口回到只写版本号、更新页显示「已是最新版本」，直到出现更高的 build；
- 清单里的 `sha256` 与 APK 不一致时下载失败，提示「下载失败：更新包的校验和不匹配」，且不留下文件；在系统确认框上点「取消」会显示原因并给出「重试」；
- 测完把 `RELEASE` 改回去。

## 回归清单（升级 nsh 或发布前）

1. 首页：有播放历史时第一排为「继续观看」（带进度），其后是分类方块与各榜单海报行；「全部」进入榜单页，滑到底加载更多。插件页把首页来源切到 TMDB（填令牌）后首页与搜索换成 TMDB。
2. 详情 → 播放：自动播放、后退/前进 10 秒、拖动进度、全屏锁横屏、返回先退全屏、下一集、自动连播。
3. 退出再进详情显示「继续播放」，杀进程重启后历史、收藏、插件、播放源都在。
4. 打开一部影视：自动匹配到播放源后显示「播放」与选集；点「播放源」进入选择播放源，结果按播放源分组。
5. 断流重试、去广告、音频与软件视频解码（含自动 / 软解模式切换）、字幕（ASS/PGS/VobSub 与 CJK 外挂字幕）、蓝光 / DVD 原盘与已下载视频 DLNA 投屏（上面各节）。画面：适应 / 填充 / 16:9 / 4:3 在非全屏与全屏下各看一次（填充不应溢出到视频下方的内容），退到后台再回来画面接着出；HDR 片源只能在有 HDR 屏的真机上看。
6. 播放一会儿后返回：详情按钮为「继续播放」，首页第一排为「继续观看」；详情页点「收藏」后出现在我的 → 收藏；历史、收藏页「编辑」后可删除。
7. 插件与原生液态玻璃：按地址订阅一个插件与一个插件仓库（见 [plugins/debugging.md](plugins/debugging.md#在真机上试)），检查更新；确认默认原生液态玻璃在底部导航与返回钮上的折射、细边、点击切换无闪烁滑动胶囊与横向跟手滑动（Android 13+），并在「主题」中切换「玻璃质感」与「强调色」后恢复默认。
8. Android TV 与 HDMI 音频直通：在「主题」中切换电视模式（或直接在 Android TV / 盒子经 Leanback 启动横幅进入），检查 `TvShell`、`TvSettings` 与遥控器全屏播放器的焦点框与导航，并在 HDMI / eARC 功放或回音壁上验证直通（`自动` / `关` / `自定义`）及非 `1×` 倍速 PCM 回退。
9. 响应大小上限、应用内更新（上面两节）。
