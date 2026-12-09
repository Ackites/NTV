# 分段并发传输

网盘（夸克等）按**单条连接**的持续吞吐限速，不按账号限速：短请求满速，长连接被掐。quarkdrive-webdav 的实测（同一个 20 GB 文件、同一条直链）：

| 方式 | 吞吐 |
|---|---|
| 单条连接 | 约 10 Mbps |
| 4 条连接同时拉相邻区间 | 约 300 Mbps |
| 8 条连接 | 约 62 Mbps（被限流） |

播放器（ExoPlayer）、下载器（Media3）和电视拉单个文件时都只用一条连接，4K 原盘（40～80 Mbps）会一直卡。所以 `ntv-player` 里有一个传输引擎：把文件切成块，用几条连接同时拉，按顺序交给读的人。播放、下载与投屏中转都用它。

## 插件怎么用

插件只声明，不碰数据（沙箱里没有流式通道，也不该有）：

| 字段 | 写在哪 | 说明 |
|---|---|---|
| `connections` | 选集、解析结果 | 同时用几条连接（1～8，不写为 1）。只对单个文件（mp4、mkv 等）有效，HLS 本来就是一段段的短请求。解析结果写了就用它，否则沿用选集的 |
| `key` | 选集 | 文件的稳定标识（如网盘文件 id）。不写时为选集地址：多数情况下选集地址本身就是稳定的（插件自己的播放地址、交给 resolver 的页面地址），只有选集直接给签名直链时才要写 |

换来的地址写了 `expiresAt`（过期时间，毫秒时间戳）的，宿主**在到期前 1 分钟就换好**：播放页悄悄再换一次（换不来 30 秒后再试），下载轮询看到快到期就换；新地址交回同一个文件标识，传输引擎原处接着拉，不会撞上过期。

另外，**换来的地址能续期**（选集写了 `resolve: true`、由播放源自己的 `source.resolve` 换的，或经网页解析换的）：播放、下载、投屏中直链过期（401 / 403 / 410）时，宿主再换一次新地址，从断开处接着拉。插件不用为此做任何事。

完整的例子是 [plugin-sdk/examples/quark/src/index.js](../plugin-sdk/examples/quark/src/index.js)（夸克网盘：选集写 `resolve: true`，播放前由它自己的 `source.resolve` 换签名直链，4 条连接）。

## 数据流

```
插件：选集 { url, resolve?, key?, connections? } ──source.resolve 或网页解析──▶ { url（签名直链）, headers, connections? }
  │
TSX lib/playability.ts playUrlOf ──▶ PlayMedia { url, headers, key, connections, renewable }
  │                                    （ext/ntv-player/src/media.rs，Java com.ntv.player.Media 读同一份 JSON）
  ├─ 播放：<VideoPlayer media>              NtvPlayerView
  ├─ 下载：Downloads.add({ media })         Downloads（DownloadRequest.data 里存着 media）
  └─ 投屏：Cast.start({ media })            CastProxy（会话里存着 media）
                      │
          Http.network(media)：单个文件且 connections > 1 或 renewable 时
                      ▼
          TransferDataSource（Media3 数据源）──▶ TransferHub（进程内唯一）──▶ OkHttp（只用 HTTP/1.1）
```

- **缓存标识**：单个文件的 `MediaItem.customCacheKey` / `DownloadRequest.customCacheKey` 设成 `key`。下载缓存按它存取：直链换了，下载过的照样读本地、下了一半的接着下。HLS 不设（分片各有各的地址）。
- **HTTP/1.1 与连接池**：播放、下载、更新与投屏代理共用的 `Http.CLIENT` 使用 16 连接池（空闲保活 2 分钟）；传输引擎的 OkHttp 客户端只用 HTTP/1.1，并带独立的 16 连接空闲池（保活 1 分钟）以保持并发分段连接温热。HTTP/2 会把几个请求合进同一条 TCP 连接，按连接限速的站上并发就白做了。
- **不支持分段的站**：响应是 200（无视 Range）或没有 `Content-Range` 时，记下这个站（协议 + 主机 + 端口），这次与以后都改用普通的单连接读取。

## 引擎（`ext/ntv-player/android/java/com/ntv/player/transfer/`）

不依赖 Android，只用 OkHttp 与 JDK，能在桌面 JVM 上测试。

| 类 | 内容 |
|---|---|
| `TransferHub` | 入口：`open(spec)` 交出一个 `Reader`；同一个 `key` 的读取共用一个 `Stream`；不支持分段的站；续期（`renew`、`RenewListener`）；续期换掉的旧地址表 |
| `Stream` | 一个文件的状态：已拉回的块、在途请求、读者、影子、缓存的重定向后 CDN 地址（`resolvedUrl`，由单调递增的 `urlVersion` 保护）；调度（`plan`） |
| `Fetch` | 一个分段请求：一条连接在 `Stream.lock` 外直接把 socket 数据读进独占的池化 `byte[]` 块里，经 volatile `Block.filled` 发布连续进度（只在块写满或有读者等待时加锁）；缓存的 CDN 地址过期 / 404 / 断线时自动退回原地址重试一次；断线、超时、5xx / 429 从断开处接着重试（指数退避 250 ms 起、最多 4 秒、连续失败 6 次放弃） |
| `Reader` | 一次读取：顺序读 [起点, 终点)，钉住当前块（`Block.pins > 0`）走无锁 `System.arraycopy` 快路径，只在跨块、跨慢启动档位或等网络数据时加 `Stream.lock`；数据没到时阻塞等（线程被打断时抛 `InterruptedIOException`，播放器取消加载用它） |
| `BlockPool` | 块的内存：按预算记账、复用的定长 `byte[]` 池（没有中转拷贝或 `ByteBuffer` 包装分配）；没有流时放掉空闲数组（`trim`） |
| `TransferConfig` | 参数（下表） |

参数（`TransferConfig.forBudget`）：

| 参数 | 值 | 由来 |
|---|---|---|
| 块 | 2 MiB | 缓存、读取与记账的单位 |
| 一个请求最多 | 8 块（16 MiB） | 再小则请求数与首字节等待的占比上去（夸克实测 16 MiB，OpenList 10 MiB） |
| 内存预算 | Java 堆上限的 1/4，32～64 MiB | 所有流合计；一个读者最多预读预算的一半。ART 上 12 KiB 及以上的 `byte[]` 位于不移动的 Large Object Space，同样算在 Java 堆上限里（多数手机 256 MiB，与设备内存无关），播放器自己的缓冲另占 1/4（`Http.playerBufferBytes`，Media3 默认的 130 MB 放不下）。原先按设备内存的 1/64 算，16 GB 的手机上 128 MiB，4K 片源连点前进时 OutOfMemoryError 闪退 |
| 读者走开后保留 | 10 秒 | 播放器跳转、电视换连接时常常马上回来接着读 |
| 等续期 | 30 秒 | 超过仍没有新地址，读者收到过期的状态码 |

### 调度

- **窗口与有界探测夹紧**：每个读者从它所在的块往前预读。预读量随它顺序读过的字节数翻倍增长（慢启动）：刚打开（level 0）时只拉当前这一块，若打开请求带了明确的小长度（如 40 KiB 文件头 / 索引探测），则只拉到 `reader.end` 而不超拉整块 2 MiB（后续读取从 `block.filled` 无缝接着拉）。顺序读满 256 KiB 后开始预读，之后每翻一倍，单个请求的块数也翻一倍，直到每个请求 8 块、窗口铺满全部连接。预算不够铺满时把请求切小，保证几条连接都用上。
- **请求与重定向缓存**：按离读者的远近，给窗口里还没拉、也没有请求在拉的连续块发请求，同时最多“连接数”个。文件长度不知道时只发一个（第一个响应带回总长）。源站 API 经 302 重定向到带签名的 CDN 节点后，后续分段请求直接访问缓存的重定向后地址（跨源时去掉凭据头），并带上每次续期都会递增的 `urlVersion` 快照，避免旧地址迟到的在途响应污染 `resolvedUrl` 或误判已续期流过期；缓存的 CDN 地址失败（401 / 403 / 410 / 404 或 I/O 错误）时清掉缓存并退回原地址重试一次。
- **取消与回收**：请求正在收的块不在任何窗口里（读者跳走了）就取消；窗口之外的块（每个读者身后留一块，给小幅回退）只在既无写入者（`owner == null`）也无读者钉住（`pins == 0`）时才放回内存池，避免并发读取或关流时释放仍在使用中的数组。
- **影子**：读者关闭后，它的位置与预读量保留 10 秒：期间附近的块与在途请求照留（不再为它发新请求），新读者在附近打开时接着用、继承它的预读量。新读者要连接而连接都被影子占着时，取消影子的请求让给它。
- **限流与恢复**：遇到 429 / 5xx（如 503）时退避重试，把 `throttleCap` 减一条连接（不少于一条）并清零连续成功计数；之后每连续完成 2 次无报错的分段拉取（`RECOVER_AFTER_CLEAN`），按加法逐步恢复一条连接直到回到 `connections`。

### 续期

1. 能续期的流（`renewable`，地址是换来的：播放源自己的 `source.resolve`，或网页解析）收到 401 / 403 / 410：停下所有请求，通知 `RenewListener`。
2. 播放器（`NtvPlayerView`，这一集的 `key` 对上时）发 `expired` 事件；TSX 的播放页再换一次地址（`resource.refetch`），把新地址交回同一个 `key` 的 `media`；`NtvPlayerView` 看到只换了地址（`Media.renews`）就交给 `TransferHub.renew`，**不重新加载**，已缓冲的照常播。
3. 下载（`Downloads`）把这一项标上 `renew`；TSX 的下载轮询（有进行中的下载时，没有页面在看也每 5 秒一次）用下载时存下的原选集（与播放源实例）再换一次地址，`Downloads.renew` 交回新地址：正在下的从断开处接着下，没在下的（失败、暂停、排队）换上新地址；暂停着的仍是暂停（换地址时带上原来的停止原因，不然 Media3 合并请求后会当成开始下载）。
4. 提前换：地址写了 `expiresAt` 的，播放页（`components/player/session.ts` 的 `renewEarly`：到期前 1 分钟调 `playUrlOf`，结果用 `resource.mutate` 交回，失败不进错误层、30 秒后再试）与下载轮询（`store/downloads.ts`：进行中的下载快到期就换，每个下载 30 秒最多一次；真的过期的不受这个限制）在过期之前就换好，走的是同一条续期路径。正在下的任务续期时 Java 不改它存着的请求，新地址的过期时间记在 `Downloads.latestExpiry`、按它报给 TSX。
5. 投屏不用另外处理：电视经代理取这一集，代理用同一个传输引擎；续期由播放页（本地播放器暂停着，`media` 还在）触发。

续期之后，别处可能还拿着旧地址（投屏代理的会话、下载器手里的请求）。`TransferHub` 记着每个文件被换掉的旧地址（最近 32 个文件、每个 16 个）：拿着旧地址打开的换成最新的，过期的地址不会把续期过的流改回去。拿着一个新地址打开同一个文件，也算一次续期。

## 测试

`node ext/ntv-player/android/test-transfer.mjs`（桌面 JVM，不在 `nsh test` 里）：对着本机的假网盘（`android/test/…/FakeDrive.java`：按单条连接限速的 Range 服务，可以注入掐断、无视 Range、302 重定向、首字节延迟、令牌过期）验证字节逐个正确、按连接限速时并发提速（单连接 2 MiB/s 的假网盘上 4 条连接约 3.5～3.8 倍）、慢启动、随机区间与越界、两个读者同时读、关闭后附近重开不重复拉取、断线续传、不支持分段、过期（不能续期立即报错、读到一半续期、续期超时、续期后旧地址换成新的、提前续期不被旧在途请求污染的 `urlVersion` 校验）、重定向后 CDN 地址缓存与回退、level-0 有界探测不超拉且无缝续读、并发关流不释放使用中的块、打断等待、内存预算、跳转后连接让给新位置。`TransferHubTest` 也带桌面 JVM 基准（`benchThroughput64MiB`、`benchRedirect302`、`benchBoundedProbe40KiB`、`benchThrottleRecovery`）。

真机上看吞吐：播放夸克的大文件时 `adb shell cat /proc/net/dev` 隔几秒取两次，比较接收字节；`dumpsys` 看不到连接数时，在假网盘上跑测试里的提速用例。
