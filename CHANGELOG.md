# Changelog

The release notes of each version, newest first. A version's section here becomes its GitHub release notes (`tools/release-notes.mjs`, used by the release workflow); a version without an entry falls back to the notes GitHub generates from the commits. Format: [Keep a Changelog](https://keepachangelog.com), [semantic versions](https://semver.org).

## 1.3.0 - 2026-12-17

Windows native desktop edition (per-user installer, portable archive, DirectComposition LGPL `libmpv`, borderless sidebar shell, and one-click signed auto-updates), Android TV 10-foot landscape UI and remote player with manual TV Mode, cross-platform HDMI and WASAPI bitstream audio passthrough, NSH 0.10.0 native Liquid Glass with a flash-free sliding phone dock and built-in Themes appearance controls, mobile soft-keyboard avoidance in bottom sheets and form pages, and Windows stability fixes.

### Added

- **Windows native desktop edition**: Ships an `x86_64` Inno Setup 6 per-user installer (zero UAC, bilingual EN/ZH, clean uninstall with optional user-data preservation via checkbox or `/KEEPDATA`) alongside a portable `.zip`. Powered by a DirectComposition LGPL `libmpv-2.dll` backend (`vo=gpu-next`, zero-copy D3D11VA hardware decoding, isolated off the UI STA thread) and a pure-Rust loopback media gateway (HLS/DASH/HTTP Range/SMB2-3, VOD prefetch, ad stripping, and header-isolated external subtitles). Features a borderless 44pt draggable title bar, tonal left sidebar shell, two-column Settings, 4pt Gestalt spacing, left-anchored focus-expanding search box, pointer/wheel/inline volume controls and real window fullscreen, right-click native menus, anchored popovers, keyboard shortcuts, mouse Back navigation, `.torrent`/local video drag-and-drop, and one-click Ed25519-signed `nsh/updater` auto-install and restart with Add/Remove Programs `DisplayVersion` sync.
- **Android TV 10-foot landscape UI & remote player**: Adds Android TV Leanback launcher banner (`320×180`) and manifest support, high-visibility D-pad spatial focus rings, 5% overscan-safe 48pt gutters, a 208pt scrollable `TvShell` left rail with retained root panes, two-column `TvSettings`, landscape `TvHero` detail view, a remote-controlled fullscreen player (immediate fullscreen, auto-hiding overlay, hidden-controls `±10s` D-pad quick-seek HUD, Up/Down reveal, and Back closing open drawers first), and a device-local manual **TV Mode** (`auto` / `on` / `off`) in Themes.
- **Cross-platform HDMI / WASAPI audio passthrough**: Supports bitstream audio output for `AC-3`, `E-AC-3`, `DTS`, `DTS-HD`, and `TrueHD` on Android (`AudioTrack` IEC 61937 with API 33+ direct profiles, API 26–32 HDMI probing, Bluetooth/headset protection, and hot-plug `AudioDeviceCallback` detection) and Windows (WASAPI exclusive). Adds live-switchable **Auto** / **Off** / **Custom** codec settings and stream telemetry in player settings, with automatic PCM fallback whenever playback speed ≠ `1×` and night-mode `dynaudnorm` bypass during bitstream output.
- **Built-in Themes appearance controls**: Moves **Glass style** (`clear` / `regular` / `frosted` on non-desktop devices) and **Accent color** (`blue` / `emerald` / `amber` / `purple` across all platforms) directly into Themes, persisted and synced across devices via `ntv.appearance.v1`.

### Changed

- **NSH 0.10.0 native Liquid Glass & single-layer phone bottom dock**: Upgraded NSH runtime, CLI, and Rust crates to `0.10.0` (dropping custom WGSL shader crates), adopting native `glassEffect` with a calibrated luminance-adaptive dark Liquid Glass AGSL shader and specular bevel rim (`0003-android-dark-glass.patch`). Rebuilt the phone bottom dock as a single-layer Liquid Glass capsule with a persistent spring-animated active pill, finger-tracked horizontal scrubbing, rubber-band edge damping, and selection haptics to eliminate tab-switch flicker. Removed the redundant built-in `liquid-glass.js` plugin (leaving 5 built-in plugins: Douban, TMDB, Apple CMS, WebDAV, and SMB) while keeping third-party theme plugin support, and added `fadingEdgeLength` edge fades on horizontal strips.

### Fixed

- **Mobile soft-keyboard avoidance**: Lifted mobile bottom `Panel` sheets and shrank mobile `PageBody` scroll viewports cleanly above the Android 11+ soft keyboard without double-lifting or double-padding, keeping form inputs (such as adding playback sources or plugins) unobstructed while leaving Desktop and TV layouts strictly unchanged.
- **Windows desktop stability, storage & navigation**: Isolated `libmpv-2.dll` creation and teardown off the Win32 UI STA thread so WASAPI COM cleanup never breaks WebView2 or drag-and-drop; serialized shutdown storage drain (`LibraryFiles.flushAll` and atomic rename retries); captured cover and torrent cache directories on the engine thread with Windows-safe filename sanitization and collapsed empty torrent directory cleanup; preserved `DesktopShell` when opening the player via `nav.replace` from single-file `.torrent` launches; reactively rebuilt desktop search on Home catalog switches; and fixed navigable desktop section chevron spacing and macOS-only menu role gating.

---

新增 Windows 原生桌面版（免提权安装包、便携压缩包、DirectComposition LGPL `libmpv` 播放引擎、无边框侧栏工作区与一键签名自动更新）、Android TV 10-foot 横屏界面与遥控器播放器及手动电视模式、跨平台 HDMI / WASAPI 音频源码透传、NSH 0.10.0 原生液态玻璃与无闪烁滑块底栏及内置主题外观控制、移动端底部弹窗与表单页软键盘避让，并修复多项 Windows 桌面稳定性与存储问题。

### 新增

- **Windows 原生桌面版**：提供 `x86_64` Inno Setup 6 单用户安装包（零 UAC 提权、中英双语、彻底卸载并支持勾选或 `/KEEPDATA` 保留用户数据）与便携版 `.zip`。基于脱离 UI STA 线程隔离的 DirectComposition LGPL `libmpv-2.dll` 后端（`vo=gpu-next`、D3D11VA 零拷贝硬解）与纯 Rust 本机回环媒体网关（支持 HLS/DASH/HTTP Range/SMB2-3、点播预取、去广告与请求头隔离外挂字幕）。具备 44pt 无边框可拖拽顶栏、左侧导航侧栏、双栏设置页、4pt 格式塔间距体系与左对齐聚焦展开搜索框，支持桌面指针/滚轮/内联音量与真窗口全屏、原生右键菜单、锚定浮层、快捷键、鼠标侧键返回、`.torrent`/本地视频拖拽打开，以及 Ed25519 验签的 `nsh/updater` 一键自动下载安装重启和启动时自动同步「应用与功能」`DisplayVersion`。
- **Android TV 10-foot 横屏界面与遥控器播放器**：新增 Android TV Leanback 桌面横幅（`320×180`）与清单声明、高可见度方向键空间焦点环、5% 过扫描安全 48pt 边距、208pt 可滚动 `TvShell` 左侧导航栏（保留各根页状态）、双栏 `TvSettings`、横屏 `TvHero` 详情页与遥控器全屏播放器（进入即全屏、控件自动隐藏、隐藏态左右键 `±10s` 快进/快退 HUD、上下键呼出控件、确认/空格暂停以及返回键优先关闭抽屉），并在主题设置中提供仅限本机生效的手动**电视模式**开关（`自动` / `开` / `关`）。
- **跨平台 HDMI / WASAPI 音频透传**：支持在 Android（`AudioTrack` IEC 61937，含 API 33+ 直通能力查询、API 26–32 HDMI 探测、蓝牙/耳机保护与 `AudioDeviceCallback` 热插拔监听）与 Windows（WASAPI 独占模式）源码输出 `AC-3`、`E-AC-3`、`DTS`、`DTS-HD` 与 `TrueHD`。播放设置新增实时切换的**自动** / **关** / **自定义**编解码透传选项与流信息状态展示，并在倍速 ≠ `1×` 时自动回退 PCM 解码、透传期间自动旁路夜间音频 `dynaudnorm`。
- **主题页内置外观控制**：将**玻璃质感**（非桌面端提供 `清透液态玻璃` / `磨砂液态玻璃` / `纯毛玻璃`）与**强调色**（全平台提供 `默认蓝` / `翠绿` / `暖琥珀` / `紫罗兰`）直接内置到「主题」页面，并通过 `ntv.appearance.v1` 跨设备同步。

### 改进

- **NSH 0.10.0 原生液态玻璃与单层无闪烁手机底栏**：升级 NSH 运行时、CLI 与 Rust 依赖至 `0.10.0`（移除自定义 WGSL 着色器 crate），切换至原生 `glassEffect` 并通过 `0003-android-dark-glass.patch` 校准亮度自适应深色液态玻璃 AGSL 着色器与高光斜边描边；重构手机底栏为单层液态玻璃胶囊，配备单一弹簧激活滑块、跟手横向滑动切页、边缘橡皮筋阻尼与触觉反馈，彻底消除切 Tab 闪烁；移除冗余内置 `liquid-glass.js` 主题插件（保留豆瓣、TMDB、苹果 CMS、WebDAV、SMB 共 5 个内置插件，第三方主题插件扩展能力不变），并为横向列表条补充 `fadingEdgeLength` 边缘渐隐。

### 修复

- **移动端软键盘避让**：修复 Android 11+ 软键盘弹起时底部 `Panel` 弹窗与 `PageBody` 表单页滚动视口的抬升与留白计算，消除二次抬升与双重留白，确保添加播放源、添加插件等表单输入框及按钮不被键盘遮挡，同时保持桌面端与 TV 端布局严格不变。
- **Windows 桌面稳定性、持久化与导航**：将 `libmpv-2.dll` 的创建与销毁隔离至独立工作线程，避免 WASAPI COM 清理破坏 UI STA 线程导致 WebView2 与拖拽失效；串行化窗口关闭时的存储落盘（`LibraryFiles.flushAll` 与原子重命名重试）；在引擎线程捕获封面与种子缓存目录，完善 Windows 非法文件名转义与合并空种子目录清理；修复单文件 `.torrent` 触发 `nav.replace` 进入播放器后丢失 `DesktopShell`、切换首页来源后桌面搜索未重建，以及桌面端可跳转板块箭头间距与 macOS 专属菜单角色告警问题。

## 1.2.0 - 2026-12-14

Full Stremio Protocol v3 addon ecosystem, native P2P BitTorrent and direct magnet/torrent playback, dual subtitles, video chapters and audio night mode, encrypted local backup and WebDAV sync, unscraped/non-media library with a 4-layer automatic cover engine, multi-catalog NTV JS plugins and unified Open Link, richer built-in Douban & TMDB catalogs, refined monochrome UI hierarchy, DLNA casting external subtitles and playback controls, smoother online HLS playback, a fluid UI-thread stills lightbox carousel, and formatted Markdown release notes in the in-app updater.

### Added

- **Stremio Protocol v3 addon ecosystem**: Install and manage multiple Stremio addon instances via `stremio://` deep links, `/manifest.json` URLs, native `manifest.config[]` forms, or hosted in-app WebView configuration, with secret URL redaction and 1-tap Cinemeta and OpenSubtitles v3 presets. Browse composable pinned Home catalog rows, a dedicated Discover page (type/catalog/genre filters), unified parallel Search, and `addon_catalog` directories.
- **Dual-pipeline playback, Douban-to-IMDb bridge, subtitles & live streams**: Unified `StreamPicker` brings NTV playback sources and Stremio streams together with `bingeGroup` auto-next episode continuity. A cached Douban-to-IMDb bridge (Cinemeta with optional TMDB fallback) lets Stremio addons resolve titles discovered from Douban. Runtime Stremio subtitle loading adds strict header isolation, transparent gzip decompression, format/language sniffing, and OpenSubtitles 64-bit `videoHash` matching. Also adds Live TV playback (`LIVE` badge with VOD-only controls hidden), extensionless HTTP(S) HLS/DASH probing, and direct `rtmp`/`rtsp`/`ftp` playback.
- **Native P2P BitTorrent, direct magnet/torrent & external Stremio server**: Built-in Rust BitTorrent streaming (`librqbit`, lazily initialized with zero overhead when unused) with a token-gated loopback HTTP Range server, configurable cache limit with LRU eviction, upload rate limit, DHT/uTP toggles, and a live peer/speed/buffer HUD in the player, plus an optional External Stremio Streaming Server mode. Supports direct `magnet:` links and `.torrent` files (including season packs with file selection and `magnet:` deep-link launch).
- **Dual subtitles, video chapters & audio night mode**: Display primary and secondary subtitles simultaneously (`secondary-sid`) with default audio/subtitle language preferences, navigate container chapter markers with a one-tap OP/ED skip pill, and enable dynamic-range audio night mode (`dynaudnorm`).
- **Encrypted local backup & WebDAV cross-device sync**: Export and restore password-protected encrypted backups (PBKDF2-HMAC-SHA256 + AES-256-GCM) via Android MediaStore/Share, and sync history, favorites, bindings, library roots, and settings across devices over WebDAV with deterministic merge and tombstone support.
- **Unscraped / non-media library & 4-layer automatic cover engine**: Play unmatched videos directly on tap (single file straight to player, multi-file folder to lightweight detail) with per-folder scrape toggles and automatic 16:9 horizontal cards. Automatically resolves covers across 4 layers — credential-free sidecar/folder images (WebDAV, SMB, Quark), embedded video art (`attached_pic`), lazy 12% remote keyframes (128 MiB LRU cache), and persistent custom gallery images or in-player current-frame capture (`screenshot-to-file`). Non-catalog `source:` and `direct` items work natively across History, Favorites, Continue Watching, and Backup/Sync.
- **Multi-catalog NTV JS plugins & unified Open Link**: Pin secondary NTV JS catalog plugins to Home, browse dedicated catalog channels, and fan out parallel searches across primary NTV, secondary NTV JS, and Stremio catalogs. Upgraded Open Link handles `magnet:`, `.torrent`, direct video/playlist URLs, and HTML web pages with `og:title`/`og:image` preview, resolver plugins, and one-tap Favorite.
- **DLNA casting external subtitles & playback controls**: Cast external subtitles from Quark Drive, WebDAV, SMB, and Stremio addons by transcoding text formats (`SRT`/`ASS`/`SSA`/`VTT`/`LRC`/`SMI`/`TTML` with CJK/legacy charset detection) into proxied UTF-8 `.srt` streams via DIDL-Lite and `CaptionInfo.sec` (with strict-TV fallback retry, header isolation, and Quark Drive MKV container detection). Cast mode now supports live external subtitle switching, capability-gated playback speed, skip intro/outro, and fullscreen episode selection.

### Changed

- **Richer built-in Douban & TMDB catalogs (v9)**: Expanded Douban and TMDB home feeds with separate movie and series category tile rows backed by deep paginated discovery (`/movie/recommend`, `/tv/recommend`, `/discover/movie`, `/discover/tv`) plus upcoming, latest, top-rated, documentary, and variety rankings. Enriched detail pages with full cast (`/celebrities` for Douban, all-season `aggregate_credits` for TMDB), up to 20 landscape stills, fuller metadata cards (original titles, taglines, rating counts/percentiles, certifications, honors, episode lengths, air progress, writers), plus Douban sibling seasons, awards, clickable featured lists, popular reviews, and TMDB clickable genre discovery tiles.
- **Refined UI color hierarchy, Backup & Sync layout, and interaction polish**: Unified top-bar buttons to neutral monochrome `ghost`, moved positive states and toggles to `success` green, kept a single primary action per screen, redesigned Backup & Sync with a `Local Backup / WebDAV Sync` segmented layout, debounced library rescan spinners to prevent flash/layout shifts, added an explicit `Overview` heading on media detail, right-aligned section header chevrons, and moved `About` to the end of Mine.
- **Fluid fullscreen stills lightbox carousel**: Rebuilt the stills lightbox on a UI-thread horizontal carousel with critically damped spring physics, rubber-band edge resistance, pre-mounted adjacent slides, lookahead image prefetch, wheel and keyboard paging, and one-tap retry on failed image loads.
- **Stremio catalog & cast polish**: Added Cinemeta/Stremio catalog directory fallback, localized source/type filter chips, disambiguated Home catalog titles, and Stremio `credits_cast` headshots with compact chips for photo-less cast entries.

### Fixed

- **Online HLS & Apple CMS playback smoothness**: Resolved keep-alive stalls triggered by `Content-Range: .../*` responses in the local media proxy, increased libmpv demuxer readahead with transient upstream retries, throttled noisy bitrate/FPS telemetry updates, and added bounded VOD HLS segment ahead-prefetch.
- **In-app update changelog rendering**: Render release notes on the update screen as formatted Markdown (`TextView`) with theme-aware contrast, CRLF normalization, locale fallback, and safe `http(s)` links instead of raw plain text.

---

新增完整 Stremio Protocol v3 插件生态、原生 P2P BitTorrent 与直开磁力/种子、双字幕/章节/夜间音频模式、加密本地备份与 WebDAV 跨设备同步、无元数据片库与 4 层自动封面引擎、多目录 NTV JS 插件与统一「打开链接」、全面升级内置豆瓣与 TMDB 媒体库资料与分类深度、重塑中性克制的界面视觉层级、DLNA 投屏外挂字幕与播控能力，优化在线 HLS 播放流畅度与全屏剧照灯箱切换体验，并修复应用内更新页的 Markdown 渲染。

### 新增

- **Stremio Protocol v3 插件生态**：支持多实例安装与管理 Stremio 插件，支持 `stremio://` 深链与 `/manifest.json` 自动识别、原生 `manifest.config[]` 表单及应用内 WebView 托管配置、敏感链接脱敏与 Cinemeta / OpenSubtitles v3 一键预设；支持将 Stremio 分类固定到首页、独立发现页（类型/目录/题材筛选）、统一并行搜索与 `addon_catalog` 目录浏览。
- **双管线选源、豆瓣-IMDb 桥接、实时字幕与直播流**：`StreamPicker` 融合 NTV 播放源与 Stremio 流并支持 `bingeGroup` 自动续播；内置带缓存的豆瓣转 IMDb 桥接（Cinemeta 及可选 TMDB 回退），让豆瓣发现的影视可直接匹配 Stremio 资源；支持播放期实时注入 Stremio 字幕（严格请求头隔离、gzip 解压、格式/语言嗅探与 OpenSubtitles 64 位 `videoHash` 匹配）；新增直播播放（`LIVE` 徽标并隐藏点播专属控件）、无后缀 HTTP(S) HLS/DASH 探测及 `rtmp`/`rtsp`/`ftp` 直连播放。
- **原生 P2P BitTorrent、直开磁力/种子与外部 Stremio 服务**：内置 Rust BitTorrent 流式播放引擎（`librqbit`，未使用时零线程/零内存开销），提供随机令牌鉴权的本机回环 HTTP Range 服务、LRU 缓存配额管理、上传限速、DHT/uTP 开关及播放器实时节点/速度/缓冲 HUD，同时支持切换至外部 Stremio Streaming Server；新增直开 `magnet:` 链接与 `.torrent` 文件（含合集多文件选集播放与 `magnet:` 深链唤起）。
- **双字幕、视频章节与夜间音频模式**：支持同时展示主/副双字幕（`secondary-sid`）与默认音轨/字幕语言偏好，支持容器章节导航与一键跳过 OP/ED 浮标，并新增动态范围压缩夜间音频模式（`dynaudnorm`）。
- **加密本地备份与 WebDAV 跨设备同步**：支持口令加密备份导入/导出（PBKDF2-HMAC-SHA256 + AES-256-GCM，接入 Android MediaStore 与系统分享），并支持通过 WebDAV 在多设备间确定性合并与墓碑同步观看历史、收藏、源绑定、片库目录与偏好设置。
- **无元数据 / 非影视片库与 4 层自动封面引擎**：支持按片库目录开关刮削、原始文件名兜底与未刮削 16:9 横卡视图，点击未匹配单视频直接播放、多文件目录进轻量详情页，手动匹配移至长按菜单；内置 4 层自动封面引擎——WebDAV/SMB/夸克零凭据侧车与目录图、视频内嵌封面（`attached_pic`）、可见项按需 12% 远端抽帧（128 MiB LRU 缓存）及相册自选/播放器当前帧截为封面（持久化保存）；非目录 `source:` 与 `direct` 条目全面贯通历史、收藏、继续观看与备份同步。
- **多站 NTV JS 目录插件与统一「打开链接」**：支持将次级 NTV JS 目录插件固定到首页、独立频道页浏览，以及主目录 + 次级 NTV JS 目录 + Stremio 统一并行搜索；升级「打开链接」一站式支持磁力、`.torrent`、视频直链与网页解析（自动提取 `og:title`/`og:image` 预览、联动解析插件与一键收藏）。
- **DLNA 投屏外挂字幕与播控**：支持夸克网盘、WebDAV、SMB 与 Stremio 外挂字幕投屏，自动将 `SRT`/`ASS`/`SSA`/`VTT`/`LRC`/`SMI`/`TTML`（含 CJK/传统编码识别）转码为代理 UTF-8 `.srt`，通过 DIDL-Lite 与 `CaptionInfo.sec` 下发（含严格电视兼容回退、请求头隔离与夸克 MKV 容器识别）；投屏浮层新增外挂字幕切换、按设备能力自适应的倍速控制、跳过片头片尾与全屏选集。

### 改进

- **内置豆瓣与 TMDB 媒体库全面增强（v9）**：首页拆分「电影分类」与「剧集分类」并接入深度翻页接口（豆瓣 `/recommend` 每类 500 条、TMDB `/discover` 多页发现），补齐即将上映、最新/高分电影、本周热门、今日播出、纪录片与口碑综艺等榜单；详情页全面补齐完整演职员（豆瓣切换 `/celebrities`、TMDB 剧集切换全季 `aggregate_credits`）、更多横屏剧照（上限 20 张）与丰富资料卡片（原名、宣传语、评价热度与口碑百分位、内容分级、榜单荣誉、剧集更新进度/下集播出/单集片长、编剧等），并新增豆瓣「其他季 / 获奖记录 / 所属榜单 / 热门短评」及 TMDB「所属类型」探索板块。
- **界面配色层级、备份同步重构与交互精修**：顶栏按钮统一为中性无底色 `ghost` 风格，开关与正向状态徽章切至 `success` 绿色语义，全屏严守单一主操作按钮；「备份与同步」重构为「本地备份 / WebDAV 同步」分段页；片库重扫加入防抖与原位叠加加载态消除闪烁；详情页补齐「简介」标题，首页可导航板块箭头右对齐，「关于」移至「我的」列表末尾。
- **全屏剧照灯箱丝滑轮播**：重写为原生 UI 线程横向轮播，具备临界阻尼弹簧物理、边缘橡皮筋阻尼、相邻剧照预挂载、前瞻预取、滚轮/键盘翻页与加载失败重试。
- **Stremio 目录与演职员体验**：完善目录列表回退、来源 × 本地化类型筛选与首页重名分类区分，支持 Stremio `credits_cast` 演职员头像展示及无图紧凑标签。

### 修复

- **在线 HLS 与苹果 CMS 播放流畅度**：修复本地媒体代理中 `Content-Range: .../*` 配合长连接导致的卡顿，调优 libmpv 预读与上游瞬态重试，节流码率/帧率遥测上报，并为点播 HLS 增加有界分片前瞻预取。
- **应用内更新日志渲染**：将更新页纯文本展示改为原生 Markdown 渲染（`TextView`），匹配深浅主题对比度，规范换行符与语言回退，并支持安全打开 `http(s)` 链接。

## 1.1.0 - 2026-12-10

Unified LGPL libmpv playback engine, broader container/subtitle and optical disc support, full-screen stills lightbox, NSH 0.9.0 with a full-stack performance overhaul, and downloaded-video DLNA casting fixes.

### Added

- **Unified LGPL libmpv playback engine**: Replaces Media3 ExoPlayer video/audio/subtitle playback with libmpv (full non-GPL FFmpeg + dav1d). Defaults to **Auto** zero-copy hardware decoding (`mediacodec` -> `mediacodec-copy` -> automatic CPU fallback for 10-bit/Hi10P, RealVideo, VC-1, WMV, ProRes, etc.) with a live-switchable **Software** decode toggle in playback settings, native `libass` rendering using system CJK/Latin fonts, and HDR10 / HLG / Dolby Vision tone-mapping.
- **Expanded container & external subtitle formats**: Recognizes and plays 22 video/disc formats (`.mp4`, `.m4v`, `.mkv`, `.webm`, `.mov`, `.flv`, `.f4v`, `.avi`, `.divx`, `.wmv`, `.asf`, `.rm`, `.rmvb`, `.mpg`, `.mpeg`, `.ts`, `.m2ts`, `.mts`, `.vob`, `.3gp`, `.ogv`, `.iso`) and 9 external subtitle formats (`srt`, `ass`/`ssa`, `vtt`, `sup`, `sub`, `idx`, `smi`/`sami`, `ttml`/`dfxp`, `lrc`) with automatic CJK/legacy charset detection (GB18030/GBK, Big5, Shift-JIS, EUC-KR, UTF-16, Windows-1252) and VobSub `.idx` + `.sub` companion loading.
- **Unencrypted DVD & Blu-ray MPLS disc support**: Adds DVD `VIDEO_TS` folder and DVD ISO playback (UDF with ECMA-119 ISO-9660 fallback and automatic main title-set selection), plus Blu-ray `.mpls` multi-clip seamless branching playlists with STN audio/subtitle track language metadata.
- **Full-screen stills lightbox**: Tap any still on a media detail page to view it full-screen with shared-bounds spring transitions and swipe, button, or keyboard navigation.

### Changed

- **NSH 0.9.0 & UI polish**: Upgraded to NSH 0.9.0 with fullscreen display-cutout safe-area padding in the player and cast overlay, sheet-style context menus on tablets, frosted-glass fallback when a shader pipeline is declined, and Liquid Glass stability fixes on GLES/EGL devices.
- **Full-stack performance overhaul**: Faster cold start with lazy tab mounting; downsampled backdrop blur and dirty-rect shader tracking; smoother player controls and episode/source lists; faster library scanning, scraping, and title matching; pooled QuickJS plugin execution; faster SMB2/3 parallel reads, 4-connection cloud transfers, and HLS ad stripping.

### Fixed

- **Downloaded-video DLNA casting**: Fixed offline single-file and HLS casting from local cache with accurate `media.key` download matching, RFC 9110 Range seeking (`206`/`416`), container MIME detection, DLNA streaming headers, and Media3-compatible RFC 3986 HLS cache-key resolution across redirects.
- **Plugin ID conflict message**: Subscribing a plugin URL whose ID is already held by a locally pasted plugin now reports a neutral existing-ID error instead of calling it subscribed.

---

升级至统一 LGPL libmpv 播放引擎，扩展容器、字幕与光盘原盘支持，新增全屏剧照灯箱，升级 NSH 0.9.0 并完成全链路性能优化，同时修复已下载视频的 DLNA 投屏问题。

### 新增

- **统一 LGPL libmpv 播放引擎**：以 libmpv（完整非 GPL FFmpeg + dav1d）取代 Media3 ExoPlayer 负责音视频与字幕播放。默认启用**自动**零拷贝硬解三级回退（`mediacodec` -> `mediacodec-copy` -> 自动 CPU 软解，覆盖 10-bit/Hi10P、RealVideo、VC-1、WMV、ProRes 等），播放设置新增可实时切换的**软解**开关；内置 `libass` 结合系统 CJK/拉丁字体原生渲染 ASS/SSA，支持 HDR10 / HLG / 杜比视界色调映射。
- **扩展视频容器与外挂字幕格式**：统一支持 22 种视频与光盘格式（`.mp4`、`.m4v`、`.mkv`、`.webm`、`.mov`、`.flv`、`.f4v`、`.avi`、`.divx`、`.wmv`、`.asf`、`.rm`、`.rmvb`、`.mpg`、`.mpeg`、`.ts`、`.m2ts`、`.mts`、`.vob`、`.3gp`、`.ogv`、`.iso`）与 9 种外挂字幕格式（`srt`、`ass`/`ssa`、`vtt`、`sup`、`sub`、`idx`、`smi`/`sami`、`ttml`/`dfxp`、`lrc`），支持 GB18030/GBK、Big5、Shift-JIS、EUC-KR、UTF-16、Windows-1252 编码自动识别转 UTF-8，以及 VobSub `.idx` + `.sub` 自动配对加载。
- **未加密 DVD 与蓝光 MPLS 原盘支持**：支持 DVD `VIDEO_TS` 文件夹与 DVD ISO 镜像播放（UDF + ECMA-119 ISO-9660 回退，自动识别主正片标题集），并支持蓝光 `.mpls` 多片段无缝分支播放列表与 STN 音轨/字幕语言元数据。
- **全屏剧照灯箱**：在影视详情页点击剧照可进入带共享边界弹簧过渡的全屏灯箱，支持左右滑动、按钮与键盘切换。

### 改进

- **NSH 0.9.0 与界面优化**：升级至 NSH 0.9.0，为全屏播放器与投屏浮层补充异形屏安全区留白，平板保持底部表单式长按菜单，着色器管线不可用时自动回退毛玻璃，并修复 GLES/EGL 设备上的液态玻璃稳定性。
- **全链路性能优化**：惰性挂载 Tab 加快冷启动；背景模糊解码降采样与着色器脏区追踪大幅降低开销；优化播放器控制层与选集/播放源列表响应；提速片库扫描、刮削与片名匹配；优化 QuickJS 插件运行时池化、SMB2/3 并发读取、网盘多连接分段并发传输与 HLS 去广告。

### 修复

- **已下载视频 DLNA 投屏**：修复已下载单文件与 HLS 视频从本地缓存投屏的问题，完善 `media.key` 下载匹配、RFC 9110 Range 拖动（`206`/`416`）、容器 MIME 识别、DLNA 流媒体响应头以及重定向后的 RFC 3986 HLS 缓存键解析。
- **插件 ID 冲突提示**：订阅与本地粘贴插件同 ID 的链接时，改为中性提示「已有该 ID 的插件」，不再误称为「已订阅」。

## 1.0.0 - 2026-12-08

The first release. NTV is a video-on-demand aggregator for Android phones and tablets: the app is a minimal framework and the media library, playback sources, web play page resolution and themes all come from plugins. English and Simplified Chinese.

### Install

The APKs are below. `arm64-v8a` fits almost every phone and tablet, `armeabi-v7a` old 32-bit phones, `x86_64` emulators; Android 8.0 or newer. Check a download against `SHA256SUMS` with `sha256sum -c SHA256SUMS`.

### What it does

- **Plugins for everything**: the media library (built-in Douban and TMDB), playback sources (Apple CMS, WebDAV, SMB shares), web play page resolution and themes (Liquid Glass) are all scripts, like third-party ones. Subscribe a plugin or a plugin repository by URL, or paste a script; cloud drive plugins sign in with a QR code. Plugins run in a QuickJS sandbox and reach only the hosts their manifest declares.
- **Media library and detail**: home sections from the home source (still cards, category tiles, poster rows), a detail page with the backdrop, metadata, genres, cast, stills and related recommendations, multi-season shows kept per season.
- **Playback sources and matching**: add a source, and "Play" searches the enabled ones, scoring by title, aliases, year, type, external ids and cast, understanding season, release and quality notations; the match is remembered and can be changed by hand.
- **Playback** (Media3 ExoPlayer): HLS, DASH and single files (MP4, MKV, WebM, MOV, FLV, TS, AVI); Blu-ray discs (M2TS, BDMV, ISO; TrueHD, DTS-HD, E-AC-3, LPCM, PGS subtitles); HDR10 / HLG / Dolby Vision on capable screens; FFmpeg decodes audio the system cannot (AC-3, E-AC-3, DTS, TrueHD); gestures, a hardware keyboard, speed, quality, aspect ratio, skip intro/outro, track and subtitle switching, subtitle and audio delay, ASS/SSA through libass, external and automatically paired subtitles, background playback and parallel ranged transfer for large cloud drive files.
- **Downloads, casting, ad stripping**: background downloads resumable across a changing signed link, DLNA casting that continues from the current position and strips ads on the TV, and automatic removal of ads a resource site inserts into the playlist.
- **Library**: scan directories on a cloud drive, WebDAV or SMB, scrape posters and facts by title, and browse a poster wall.
- **Phones and tablets**: Tabs on phones; on tablets the home page fills the screen and "Mine" is a two-pane layout. Dark by default, a theme plugin can switch to light or change the glass material.

### Known limits

- Casting a DASH source that needs request headers or is downloaded reports "cannot cast" (the proxy rewrites only HLS playlists).
- A Dolby Vision profile 5 source the device cannot decode reports an error; profile 7 Blu-ray plays as HDR10.
- Simplified and Traditional Chinese share one interface (Simplified); a Traditional Chinese interface may come later.

---

首个版本。NTV 是面向 Android 手机和平板的影视聚合播放器：应用本身是一个最小框架，媒体库、播放源、网页播放页解析和主题都由插件提供。支持英文和简体中文。

### 安装

安装包见下方。`arm64-v8a` 适配几乎所有手机和平板，`armeabi-v7a` 用于老的 32 位手机，`x86_64` 用于模拟器；需要 Android 8.0 及以上。用 `sha256sum -c SHA256SUMS` 可校验下载是否完整。

### 功能

- **一切皆插件**：媒体库（内置豆瓣、TMDB）、播放源（苹果 CMS、WebDAV、SMB 共享）、网页播放页解析、主题（液态玻璃）都是脚本，和第三方插件一样。可按地址订阅插件或插件仓库，也可直接粘贴脚本；网盘类插件支持扫码登录。插件在 QuickJS 沙箱里运行，只能访问清单里声明的域名。
- **媒体库与详情**：首页来源给出首页分区（剧照卡、分类磁贴、海报行），详情页有背景图、资料、类型、演职员、剧照和相关推荐，多季剧集按季分别记录。
- **播放源与匹配**：添加播放源后，点「播放」会在启用的源里搜索，按片名、又名、年份、类型、外部 id 和演职员打分，识别季、上映与清晰度标记；匹配结果会记住，也可手动更换。
- **播放**（Media3 ExoPlayer）：HLS、DASH 和单文件（MP4、MKV、WebM、MOV、FLV、TS、AVI）；蓝光原盘（M2TS、BDMV、ISO；TrueHD、DTS-HD、E-AC-3、LPCM、PGS 字幕）；设备和屏幕支持时按 HDR10 / HLG / Dolby Vision 显示；系统不能解的音频（AC-3、E-AC-3、DTS、TrueHD）由内置 FFmpeg 解码；手势、硬件键盘、倍速、清晰度、画面比例、跳过片头片尾、音轨与字幕切换、字幕与音频延迟、libass 渲染 ASS/SSA、外挂与自动配对字幕、后台播放，以及网盘大文件的多连接分段并发传输。
- **下载、投屏、去广告**：后台下载，直链变化也能续传；DLNA 投屏从当前进度继续并在电视端去广告；自动去除资源站插进播放列表的广告。
- **媒体库**：扫描网盘、WebDAV、SMB 上选定的目录，按片名刮削海报和资料，拼成海报墙。
- **手机与平板**：手机用 Tab；平板上首页铺满屏幕，「我的」是双栏布局。默认深色，主题插件可切浅色或更换玻璃材质。

### 已知限制

- 投屏需要请求头或已下载的 DASH 源会提示「不能投屏」（代理只改写 HLS 播放列表）。
- 设备不能解码的 Dolby Vision profile 5 源会报错；profile 7 的蓝光按 HDR10 播放。
- 简繁体共用一套界面（简体），繁体界面可能后续再加。
