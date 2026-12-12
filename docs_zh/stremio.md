# Stremio 插件与 P2P 播放

[English](../docs/stremio.md)

NTV 在原有 JavaScript 插件体系之外原生支持 **Stremio Protocol v3** 生态，涵盖可组合的首页 / 发现 / 统一搜索目录、与 NTV 播放源并行的双管线选流、带 OpenSubtitles 哈希的运行时字幕注入、直播流播放以及 P2P BitTorrent 流式播放（内置 `librqbit` 或外部 Stremio Streaming Server）。

## Protocol v3 协议支持

协议客户端位于 `ext/ntv-native/src/stremio/`，作为原生 `Stremio` 模块导出给 TSX（复用 `ntv-native` 的 HTTP 传输、单站点并发限流、TTL 缓存与协作取消）：

| 资源 | 支持情况 |
|---|---|
| `manifest.json` | 统一规范化字符串与对象形式的 `resources`、`types`、`idPrefixes`、`catalogs`、`addonCatalogs`、`behaviorHints`（`adult`、`p2p`、`configurable`、`configurationRequired`）及 `config[]` 字段；拒绝畸形清单与超大响应（> 512 KiB）。 |
| `catalog` | 按 RFC 3986 编码 `search`、`genre`、`skip` 等 `extra` 参数请求 `/catalog/{type}/{id}[/{extra}].json`，驱动首页固定行（`StremioCatalogRow`）、发现页（`StremioDiscover`）和并行搜索（`Search.tsx`）。 |
| `meta` | 请求 `/meta/{type}/{id}.json`，优先来源插件并支持跨插件回退（如第三方目录插件 → Cinemeta 详情）；将 `videos[]` 映射为季/集列表并保留原始 `video.id` 与内联 `videos[].streams`；解析可选的 `credits_cast`/`credits_crew` 头像（自动补全经校验的 TMDB 相对 `profile_path` 并拒绝不安全 URL），无头像演职员自动以紧凑芯片（`PeopleRow`）呈现。 |
| `stream` | 并发查询所有匹配且启用的插件 `/stream/{type}/{id}.json`，分类识别 `url`（含 `behaviorHints.proxyHeaders.request`）、`infoHash`（含 `fileIdx`、`sources`、`filename`）、`ytId`、`externalUrl` 与不支持的载荷（`nzbUrl`、压缩包流）。 |
| `subtitles` | 携带 `videoHash`、`videoSize`、`filename` 请求 `/subtitles/{type}/{id}[/{extra}].json`，去重后通过 `addSubtitles` 动态注入正在播放的会话，无需重载视频。 |
| `addon_catalog` | 内置只读官方 Stremio 社区/官方插件目录回退（`v3-cinemeta.strem.io`，不自动安装 Cinemeta），并合并已安装的第三方 `addon_catalog` 目录（`StremioAddonCatalog`），按「目录来源 × 本地化类型」二级筛选，支持一键预览安装。 |

**精确路由规则**（`lib/stremio-match.ts` 与 Rust `StremioManifest::handles` 保持一致）：当且仅当启用插件的 `resources` 中存在匹配 `resource` 的项、其有效 `types`（为空时回退顶层 `manifest.types`）包含 `type`，且传入 `id` 时满足 `resource.idPrefixes ?? manifest.idPrefixes` 任一前缀（为空/省略则匹配全部 ID）时，该插件参与路由。

## 安装与配置流程

已安装插件持久化在 `"ntv.stremio-addons.v1"`（`store/stremio.ts`），以 UUID `instanceId` 为主键，支持同一 `manifest.id` 安装多个不同配置实例（例如不同网盘/Debrid 服务配置），并按用户排定的优先级生效。

### 安装方式
1. **系统深度链接（`stremio://` 与 `magnet:`）及 `.torrent` 文件**：`nsh.json` 声明了 `"schemes": ["stremio", "magnet"]` 与 `.torrent`（`application/x-bittorrent`）`fileTypes`。`App.tsx` 在启动时读取 `UrlScheme.url()` 并订阅 `UrlScheme.on("open", ...)`（结合启动重放去重与栈顶校验），将 `stremio://` 统一路由至 `StremioInstall` 预览页（**绝不静默安装**）、将 `magnet:` 路由至 `TorrentOpen`；`Application.on("openFiles", ...)` 将打开/分享的 `.torrent` 文件路由至 `TorrentOpen`。
2. **手动地址 / `PluginAdd.tsx`**：在「我的 → 插件 → +」或「我的 → Stremio 插件 → +」输入 `stremio://...` 或 `http(s)://.../manifest.json` 地址，均自动识别并跳转至 `StremioInstall`。
3. **插件目录与一键预设**：`StremioAddons` 提供显式一键预设（官方 Cinemeta、OpenSubtitles v3，绝不静默预装）；`StremioAddonCatalog` 内置只读官方社区/官方目录回退（安装 Cinemeta 后自动去重）并合并已安装的第三方 `addon_catalog` 目录，支持「目录来源 × 本地化类型」筛选。

### 配置方式
- **原生 `manifest.config[]` 表单**（`components/stremio/StremioConfigForm.tsx`）：使用 NTV `ui` 控件渲染 `text`、`number`、`password`、`checkbox`、`select` 字段，校验必填与数值后通过 `Stremio.buildConfiguredUrl` 生成配置地址并验证清单。
- **应用内 `<WebView>` `/configure`**（`pages/StremioConfigureWeb.tsx`）：在 NSH WebView 中打开插件托管配置页，自动拦截 `stremio://` 与 `*/manifest.json` 导航/消息并跳回 `StremioInstall` 确认。
- **系统浏览器回退**：严格校验 `http(s)` 后在外部浏览器打开 `/configure`；用户在网页点击安装时经 `stremio://` 深度链接跳回 NTV。

## 双管线播放、运行时字幕与直播

- **影视标识**：Stremio 条目采用 `catalog = "stremio:<instanceId>"` 与 `id = "<type>/<stremioId>"`（按首个 `/` 切分，保留 `kitsu:123`、`tmdb:550` 等冒号），原生兼容历史、收藏与绑定存储。
- **并行管线**：`MediaDetail` 与 `components/playback/controller.ts` 并行运行 NTV `source` 匹配与 Stremio `stream` 扇出查询，互不阻塞；用户可在详情页或播放页内通过 `StreamPicker` 自由选流或切换。
- **`bingeGroup` 自动连播**：带 `behaviorHints.bingeGroup` 的剧集播完或点击下一集时，`lib/stremio-playback.ts` 自动查询下一集流列表并优先选取同插件同 `bingeGroup` 的流。
- **运行时字幕与 `onVideoHash`**：`Player.tsx` 起播即启动 `createStremioSubtitleLoader`，并在 `VideoPlayer` 发出 OpenSubtitles 64 KiB 头尾哈希（`onVideoHash`，由 `StreamBridge.java` / `mpv/stream.rs` 计算）后追加查询；新字幕通过 `addSubtitles` 动态附加，启用 `format: "auto"`（透明 gzip 解压上限 16 MiB + 格式嗅探）与 `isolateHeaders: true`。
- **直播流**：标记 `live: true`（或 `type === "tv" | "channel"`）以及无时长的直播流不写入观看进度历史、隐藏进度条并显示 `LIVE` 徽章，`components/player/session.ts` 不会因时长为 0 卡在缓冲状态。

## P2P BitTorrent 与外部流媒体服务器（`ext/ntv-torrent`）

P2P 播放独立在原生模块 crate `ext/ntv-torrent`（导出模块 `Torrent`）中实现，设置入口位于「我的 → 种子与 P2P」（`pages/TorrentSettings.tsx`，持久化键 `"ntv.torrent-settings.v1"`）：

- **零空闲开销**：`App.tsx` 启动时通过 `Torrent.configure` 同步配置，仅更新内存中的 `ACTIVE_CONFIG`，不启动 Tokio 线程或 `librqbit`；仅在首次播放种子流或检测外部服务器时才懒初始化运行时。
- **内置 `librqbit` 引擎（`mode: "embedded"`）**：
  - 由 `infoHash`、插件 `sources`（`tracker:` / `dht:`）与内置备用 Tracker 组装磁力链接；初始化 `Session` 前幂等安装 `rustls::crypto::ring::default_provider()`，确保 `ring` 与 `aws-lc-rs` 共存不 panic。
  - 通过仅绑定回环地址的 HTTP/1.1 Range 服务端（`http://127.0.0.1:<随机端口>/<128位随机令牌>/<fileIdx>/<安全文件名>`）直接从 `FileStream`（`AsyncRead + AsyncSeek`）顺序推流，完整支持 `GET`/`HEAD`、`200`/`206`/`416`、令牌不匹配返回 `403`，并自动随播放器跳转优先拉取 MP4 `moov`、MKV Cues 与 OpenSubtitles 尾部哈希片段。
  - 由于流经回环 HTTP，种子流自动继承 `OkHttpDataSource`、`DiscDataSource`（支持种子内的蓝光/DVD ISO）、DLNA `CastProxy` 投屏与 `onVideoHash`。
  - 仅维持单条活跃流式种子，支持磁盘缓存 LRU 清理（`cacheMaxMb`，默认 2048 MiB）、上传限速（`maxUploadKbps`，默认 512 KiB/s）及 DHT/uTP 开关。
  - **生命周期**：`Player.tsx` 展示 `TorrentHud`（实时节点数、速度、进度）并在离开或切流时停止句柄；`App.tsx` 监听 `lifecycle()`，当应用切入 `"background"` 且既不在 `player` 路由也未投屏时自动调用 `pauseActiveTorrent()` 暂停内置下载/做种。
- **外部 Stremio Streaming Server（`mode: "external"`）**：
  - 连接用户指定的流媒体服务端（如 `http://127.0.0.1:11470`），通过 `GET {baseUrl}/settings`（4 秒超时）探测版本与连通性，构造 `{baseUrl}/{infoHash}/{fileIdx}` 播放地址并轮询 `{baseUrl}/{infoHash}/{fileIdx}/stats.json` 输出统一的 `TorrentStats` HUD 状态。
- **统一打开链接（`pages/TorrentOpen.tsx`、`lib/direct-torrent.ts`、`lib/direct-link.ts`）**：
  - 可从「我的 → 打开链接」、「我的 → 种子与 P2P → 打开链接」、系统 `magnet:` 深度链接或 `.torrent` 文件打开/分享（`Application.on("openFiles")` 与 `Picker.pickFiles`，上限 16 MiB）进入。
  - 统一处理 `magnet:` 磁力链接与 `.torrent` 文件（通过 `Torrent.inspectMagnet` / `inspectTorrentBytes` / `inspectTorrentPath` 探测元数据，持久化为 `catalog: "direct"`、`id: "torrent:<infoHash>"`，单视频直达播放、多文件季包按自然顺序选集并由 `lib/playability.ts` 解析 `ntv-torrent://<infoHash>/<fileIdx>`）、直链视频/播放列表 URL 以及网页链接（`Resolvers.fetchPageMeta` 提取 `og:title`/`og:image` 并调用已安装网页解析插件），提供预览卡、选流、立即播放、查看详情（`MediaDetail`）与一键收藏。

## 豆瓣 → IMDb 桥接

豆瓣条目不带 IMDb ID，因此 `ext/ntv-native/src/stremio/bridge.rs` 与 `store/imdb-cache.ts`（`"ntv.imdb-bridge.v1"`）按需将豆瓣影视解析为 `tt...` ID：

1. 优先命中本地有界持久化 LRU 缓存（最多 500 条：命中缓存 30 天，未命中缓存 24 小时）。
2. 查询 Cinemeta（`v3-cinemeta.strem.io`），综合规范化片名、`originalTitle`、别名与年份（±1）打分，严格拒绝歧义或年份不符结果。
3. 用户配置了 TMDB 令牌时，可选回退至 TMDB `/search` + `/external_ids`。

TMDB 详情本身已携带 `ids.imdb` 与 `tmdb:<id>` 候选，无需额外桥接查询。

## 安全与隐私保障

- **密钥 URL 脱敏**：已配置的 Stremio 插件 URL 常在路径段或查询参数中携带 Debrid API Key 等凭据。`Stremio.redactUrl` 在界面、报错与日志中统一脱敏敏感路径段与查询参数（`StremioInstall`、`StremioAddons`、`StremioAddonDetail`）。
- **禁止静默安装**：系统 `stremio://` 深度链接与 WebView `/configure` 回调始终进入 `StremioInstall` 预览页，由用户核对域名、能力、`P2P` 与 `18+` 徽章后显式确认。
- **字幕请求头隔离**：Stremio 外挂字幕传入 `ntv-player` 时固定标记 `isolateHeaders: true`，绝不将视频的 `Cookie`、`Authorization` 或 `Referer` 转发给第三方字幕站。
- **协议与载荷边界**：WebView/外部流仅允许向 `openUrl` 传递 `http`/`https` 地址；可播流协议限制在 `http`、`https`、`rtmp`、`rtsp`、`rtsps`、`ftp`、`ftps`；清单与接口响应均有大小上限；gzip 字幕解压硬封顶 16 MiB；内置种子 HTTP 服务仅监听 `127.0.0.1` 并校验每会话 128 位随机令牌。
