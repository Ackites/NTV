# Changelog

The release notes of each version, newest first. A version's section here becomes its GitHub release notes (`tools/release-notes.mjs`, used by the release workflow); a version without an entry falls back to the notes GitHub generates from the commits. Format: [Keep a Changelog](https://keepachangelog.com), [semantic versions](https://semver.org).

## 1.0.0 - 2026-12-05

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
