<p align="center">
  <img src="docs/images/banner.zh-CN.png" alt="NTV" width="860">
</p>

<p align="center">
  <a href="https://github.com/Ackites/NTV/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/Ackites/NTV?style=flat-square&color=03a767"></a>
  <a href="https://github.com/Ackites/NTV/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Ackites/NTV/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square"></a>
  <img alt="Android 8.0+" src="https://img.shields.io/badge/Android-8.0%2B-3ddc84?style=flat-square&logo=android&logoColor=white">
  <img alt="Android TV" src="https://img.shields.io/badge/Android_TV-Leanback-0f9d58?style=flat-square&logo=android&logoColor=white">
  <img alt="Windows 10+" src="https://img.shields.io/badge/Windows-10%2B-0078d4?style=flat-square&logo=windows&logoColor=white">
  <img alt="nsh 0.9.0" src="https://img.shields.io/badge/nsh-0.9.0-5ee37e?style=flat-square">
</p>

<p align="center">
  中文 · <a href="README.md">English</a>
</p>

适配 **Android 手机、平板、电视/盒子与 Windows 桌面端**的跨平台影视点播聚合与媒体播放器。应用本身是一个**极简框架**（多形态导航壳、播放器、播放历史与收藏、自有的设计系统、插件运行时），**媒体库、播放源、播放网页解析、界面主题都由插件提供**：内置豆瓣、TMDB（媒体库）、苹果 CMS、WebDAV、SMB 共享（播放源）与液态玻璃（主题），和第三方插件一样都是脚本，同时支持 Stremio v3 插件以及种子/磁力/直链直接播放；按地址订阅第三方插件或插件仓库（或直接粘贴脚本）即可扩展，无需改应用。

基于 [Native Shell（NSH）](https://github.com/longbridge/nsh) **0.9.0 正式版**的 TSX + nshm（mixed）模式：界面用 TSX，插件运行时、SMB 客户端、BitTorrent 引擎与统一 LGPL `libmpv` 播放器用 Rust nshm。插件是 JavaScript 文件，在 QuickJS 沙箱里执行（与 nsh 运行界面的是同一份引擎）。

## 下载

安装包都在 [Releases](../../releases) 页，合并校验和在 `SHA256SUMS`：

- **Android 与 Android TV**（8.0 及以上）：同一份 APK 同时适配手机、平板与电视/盒子（内置 `LEANBACK_LAUNCHER` 入口与 TV 桌面横幅、遥控器 10 英尺界面，并在“设置 → 主题”提供手动 **TV 模式**开关）。`arm64-v8a` 适合绝大多数手机、平板和电视盒子，`armeabi-v7a` 给老旧 32 位设备，`x86_64` 给模拟器。
- **Windows**（Windows 10 1809+，64 位）：当前用户安装程序 `NTV-<版本>-windows-x86_64-setup.exe`（免 UAC、开始菜单与可选桌面快捷方式、彻底干净卸载）或便携压缩包 `NTV-<版本>-windows-x86_64.zip`（解压后直接运行 `NTV\NTV.exe`）；两者均内置经审计的 LGPL `libmpv-2.dll`，支持经 `nsh/updater` 一键自动更新并重启。

## 界面

### Windows 桌面端

<p align="center">
  <img src="docs/images/showcase-desktop.zh-CN.png" alt="Windows 桌面端：首页、影视详情、带章节与音频直通设置的播放器、设置与插件" width="900">
</p>

### Android 端

<p align="center">
  <img src="docs/images/showcase.png" alt="Android 端：首页、影视详情、播放、插件" width="900">
</p>

影视资料来自[豆瓣](https://movie.douban.com)；正在播放的是 [Sintel](https://durian.blender.org)（CC BY 3.0，Blender 基金会）。

## 亮点

| | |
|---|---|
| **插件与 Stremio** | 媒体库、播放源、网页解析、主题都是插件；按地址订阅插件/仓库或直接粘贴脚本（内置 6 个），并原生支持 Stremio v3 插件（片库、详情、流、字幕及原生 WebView 配置页） |
| **统一 `libmpv` 与 HDMI 源码直通** | 跨 Android 与 Windows 的统一 LGPL `libmpv` + `libplacebo` 引擎（硬解优先并自动回退 `dav1d`/FFmpeg 软解，支持手动纯软解）：22 种视频容器、蓝光原盘（`BDMV`、多片段 `.mpls` ISO）与未加密 DVD 原盘、HDR10 / HLG / 杜比视界、交互式章节条、双语字幕（`libass`、PGS / VobSub / DVB 及 9 种外挂格式，支持中日韩编码自动识别），以及 **HDMI / WASAPI 音频源码直通**（`AC-3`、`E-AC-3`、`DTS`、`DTS-HD`、`TrueHD`），支持热插拔探测与非 1× 倍速自动回退 PCM |
| **BitTorrent 与打开链接** | 支持本地文件（拖放或选择）、HTTP / HLS / DASH 直链、`.torrent` 种子与 `magnet:` 磁力链直接播放，由内置 Rust BitTorrent 引擎或外部 TorrServer 驱动 |
| **自有存储与统一海报墙** | WebDAV 目录与纯 Rust SMB 共享直接作为播放源（支持多台 NAS、多账号并行与字幕自动配对），并可将网盘、WebDAV、SMB 目录刮削拼成一面统一海报墙；匹配有误长按即可纠正 |
| **下载、投屏与片中去广告** | Android 端支持可续传后台下载与 DLNA 投屏（延续进度、自动连播、记录历史，锁屏照常工作），并在播放、下载与投屏前自动剔除资源站插入的 HLS 广告分片 |
| **四种设备形态** | 手机底部标签栏；平板全屏首页、悬浮玻璃搜索框与双栏设置；**Android TV 10 英尺大屏横屏界面**（遥控器方向键焦点导航、5% 安全边距、遥控器全屏播放器、手动 TV 模式开关）；**原生 Windows 桌面端**（无框侧边栏布局、隐藏标题栏、键盘快捷键与文件拖放） |
| **加密备份、WebDAV 同步与双语** | 支持加密本地备份与 WebDAV 多设备自动同步（TV 模式等本机选项保持本地独立）；内置中英双语，插件通过 `@name:en` 与 `i18n.pick` 跟随切换 |

完整功能列表见 [docs_zh/features.md](docs_zh/features.md)。

**写插件**：看 [docs_zh/plugins/README.md](docs_zh/plugins/README.md)（英文版见 [docs/plugins/README.md](docs/plugins/README.md)）。较大的插件可以用[插件 SDK](docs_zh/plugins/sdk.md)（`ntvp`，在 [plugin-sdk/](plugin-sdk/)）：用 TypeScript 多文件写，并在真沙箱里打包、检查、测试。

## 免责声明

NTV 是播放器和插件框架：本身不带任何影视内容，也不指向任何内容来源。播放的内容都来自用户自己添加的插件和播放源；内置插件只读取公开的影视资料（豆瓣、TMDB），或访问用户自己填写地址的服务器（WebDAV、SMB、苹果 CMS 接口）。用户应自行确认有权访问所播放的内容，请勿用 NTV 侵犯他人权利。

## 快速开始

Windows、macOS、Linux 都可以开发；完整的环境（Rust、Windows 上的 MSVC 生成工具、Android 构建所需的 Android SDK 与 JDK 17、Node 22+）见 [docs_zh/development.md](docs_zh/development.md)。

```sh
curl -fsSL https://nsh.dev/install.sh | NSH_VERSION=v0.9.0 sh   # 在 macOS、Linux 上安装 nsh 0.9.0（Windows 见 docs_zh/development.md）
nsh component add android                                       # 它的 Android 运行时（构建 Android 时需要）

node tools/rust-lock.mjs                 # 将 .nsh/ 构建工作区锁定到 Cargo.lock
nsh check                                # 类型检查（cargo check + tsc）
nsh test                                 # cargo test + 无头 UI 测试
nsh package --target android --run       # Android：调试签名打包并在设备/模拟器上启动

# Windows 桌面端（在 Windows 上）：
node tools/mpv-windows/fetch.mjs         # 拉取已审计的 LGPL libmpv-2.dll 到 .nsh/mpv-windows/
nsh run                                  # 启动桌面开发宿主（支持热更新）
```

正式包（签名的 Android APK 与 Windows x86_64 安装程序、便携包及更新清单）由 GitHub Actions 构建（[docs_zh/release.md](docs_zh/release.md)）。

## 目录

```
NTV/
├── README.md / README.zh-CN.md # 说明文档：英文 / 中文
├── nsh.json / nsh.lock      # 应用配置（包名 com.ntv.app、图标、rust crate、Android 选项）
├── Cargo.lock               # 应用打包进去的每个 Rust 依赖的版本（tools/rust-lock.mjs 把它放进 nsh 的构建工作区）
├── theme.json               # 主题 token（深浅两套色板与圆角；shadcn cssVars 格式），主题插件在它之上覆盖
├── DESIGN.md                # UI 设计系统规范、间距体系与多形态布局规格（手机、平板、Android TV、Windows 桌面）
├── App.tsx                  # 入口：根导航栈、响应式形态切换重挂与启动遮罩
├── tests/                   # 无头流程测试：按功能分文件（手机形态）、tablet.test.tsx、desktop*.test.tsx、tv.test.tsx、audio-passthrough.test.tsx，共用夹具在 fixtures.ts
├── nav.ts                   # 导航：根导航栈、平板/桌面/TV 设置右栏导航栈、按路由分流的 nav 与路由类型
├── pages/                   # 页面：routes、Main（手机三 Tab / main/TabletHome / main/TvShell / main/DesktopShell）、Home、Search、Mine、Settings、
│                            #       MediaList、MediaDetail、Match、Player、OpenLink、TorrentOpen、History、Favorites、Downloads、DownloadDetail、
│                            #       Plugins、PluginDetail、PluginAdd、PluginIndex、Stremio*、Catalogs、Themes、Resolvers、Sources、SourceAdd、SourceEdit、BackupSync、About、AppUpdate、Licenses
├── components/              # 懂业务数据的组件：影视卡片与海报网格、首页与详情页的区块（sections/）、详情页播放区、播放器控制层、播放源结果分组、配置项表单、VideoPlayer
├── ui/                      # 应用自己的设计系统：按钮、图标、输入框、底栏、玻璃材质等；页面只从这里取控件
├── store/                   # 持久化状态：插件订阅与配置项、播放源实例、首页来源、主题、插件仓库、绑定、历史、收藏
├── lib/                     # 不持久化的逻辑（只有缓存与计数这类运行时状态）：插件下载/安装/仓库、能否播放与网页解析、播放源匹配与聚合搜索、套用主题、片名解析与匹配打分、分页、图片加载、播放错误文案
├── assets/                  # Android 自适应图标（SVG 与 PNG）、Windows 1024×1024 图标、启动画面
├── plugin-sdk/              # 插件作者用的东西：SDK（ntvp：脚手架、TypeScript 打包、检查、真沙箱测试、开发服务）、类型定义（ntv-plugin.d.ts）与示例插件（examples/quark/src/index.js）
├── tools/                   # Node 脚本，各系统通用：Android 与 Windows 发布、Windows LGPL libmpv 编译/审计/拉取、第三方声明、打补丁的 Android 运行时、Rust 锁同步、文案与插件检查
├── .github/                 # CI（Linux + Windows）、多平台发布与 LGPL libmpv（Android AAR + Windows DLL）工作流
├── rust-toolchain.toml      # Rust 工具链，各台机器与 CI 一致
├── LICENSE                  # Apache License 2.0
├── CHANGELOG.md             # 各版本的发布说明，发布工作流会把它写进 GitHub Release
├── THIRD_PARTY_NOTICES.md   # 应用分发的第三方组件及其许可证（由 tools/licenses.mjs 生成）
├── docs/                    # 英文文档（与 docs_zh/ 一一对应）：功能、架构、分段并发传输、开发、测试、发布；plugins/ 是插件开发指南，images/ 是 README 配图（logo、横幅、截图）
├── docs_zh/                 # 中文文档（与 docs/ 一一对应）
└── ext/
    ├── ntv-i18n/            # Rust crate 的文字，按应用显示的语言（语言设置与 locales/ 读取）
    ├── ntv-smb/             # SMB 客户端（纯 Rust 的 smb2）：插件列目录与播放器读文件共用的连接池
    ├── ntv-native/          # 插件运行时 nshm：清单、各扩展点、QuickJS 沙箱与宿主能力；plugins/ 是内置插件（豆瓣、TMDB、液态玻璃、苹果 CMS、WebDAV、SMB）
    ├── ntv-torrent/         # 内置 Rust BitTorrent 边下边播引擎（为 .torrent / magnet: 提供本地 HTTP Range 服务）
    └── ntv-player/          # 跨平台播放器 nshm（`ntv.player`）：统一 LGPL libmpv 引擎（Android SurfaceView 与 Windows D3D11 DirectComposition）、HDMI / WASAPI 音频直通、Android TV Leanback 清单与横幅、去广告、后台播放、Media3 离线下载与缓存、DLNA 投屏、分段并发传输（transfer/）
```

## 文档

- [docs_zh/features.md](docs_zh/features.md)：全部功能，以及各数据来源能否跟随应用语言
- [docs_zh/plugins/](docs_zh/plugins/README.md)：**插件开发指南**：清单、宿主能力、媒体库 / 播放源 / 网页解析 / 主题四个扩展点、发布与插件仓库、调试与测试、示例插件
- [docs_zh/transfer.md](docs_zh/transfer.md)：分段并发传输（网盘按单条连接限速时几条连接同时拉，直链过期自动续期）
- [docs_zh/architecture.md](docs_zh/architecture.md)：框架与插件运行时的分层、数据流、原生组件协议、关键设计决定
- [docs_zh/development.md](docs_zh/development.md)：环境、命令、升级 nsh、改 Java / Android 依赖、改图标、更新 README 配图
- [docs_zh/testing.md](docs_zh/testing.md)：无头测试、真机验证与回归清单
- [docs_zh/release.md](docs_zh/release.md)：版本号、经 GitHub Actions 发布、签名
- [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)：搭环境、PR 要过的检查、约定、翻译
- [SECURITY.zh-CN.md](SECURITY.zh-CN.md)：私下报告安全漏洞

## 许可证

[Apache License 2.0](LICENSE)。应用分发的第三方组件及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
