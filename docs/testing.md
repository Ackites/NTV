# 测试

## 自动测试

`nsh test` 先跑两个 crate 的 `cargo test`，再跑 `*.test.tsx`：

| 位置 | 覆盖 |
|---|---|
| `ext/ntv-native/src/**/tests` | 接口地址规范化、JSON/XML 解析（基于 `tests/fixtures/` 真实样本）、分类、播放串（含 `集名$地址$线路名`、容错）；扩展清单与沙箱；内置豆瓣、TMDB 扩展（真实接口样本，不联网） |
| `App.test.tsx` | 媒体库首页与详情、豆瓣搜索、播放源自动匹配与手动选择（多站，一站 500）、播放中换线路、播放历史与收藏（预置存储、编辑删除、详情页收藏）、资料来源（TMDB 令牌、设为首页来源）、扩展订阅（添加与确认、重名/非扩展/下载失败、自动更新、新增域名需确认、删除后退回豆瓣）、资源站管理与组件展示页；豆瓣、TMDB 与资源站都用伪造网络 |
| `lib/extension-source.test.tsx` | 订阅地址整理（GitHub 文件页转原始地址、非 http(s) 报错）与更新判定 |
| `lib/playback-error.test.tsx` | 播放错误文案：HTTP 状态码、精确对应、前缀归类、未知码 |
| `ext/ntv-player/src/ads.rs` | 去广告：量子/暴风/非凡真实列表、直播不处理、长分组不误删、片尾保留、密钥补回 |

无头测试可用 `open({ storage, fetch })` 预置存储和伪造网络响应；原生播放器在无头环境中也能挂载。

## 真机验证（MuMu / 任意 adb 设备）

`tools/adb.ps1` 是一组 adb 辅助函数（默认设备 `127.0.0.1:16448`，截图存到 `.nsh/shots/`）：

```powershell
. tools/adb.ps1
Restart                      # 重启应用
TapLabel '我的'              # 按文字或读屏标签点击（uiautomator）
Shot home                    # 截图到 .nsh/shots/home.png
Posters (Dump)               # 读首页海报墙的片名
AppCrash                     # 应用的崩溃记录
```

注意：

- 播放页控制层 3 秒自动隐藏，而一次 `uiautomator dump` 要一秒多：读进度前先点一下画面，读完立刻做下一步。
- 日志里 `Shutdown thread` 的 `SIGSEGV` 是 `uiautomator` 退出时自己崩的，与应用无关；判断应用崩溃看 `AppCrash`。
- adb 输不了中文，搜索关键词用数字（如「2026」）。
- 平板布局：`A shell wm size 1920x1200; A shell wm density 240`，测完 `wm size reset; wm density reset`。

## 断流 / 出错重试

不要用 `svc wifi disable` 断网：MuMu 的 adb 也走模拟器网络，会一起断掉。系统代理（`settings put global http_proxy`）对正在播放的 ExoPlayer 不生效。做法是用可控的假资源站：

```powershell
# 生成 3 分钟测试 HLS（只需一次）
ffmpeg -f lavfi -i testsrc=size=640x360:rate=25 -f lavfi -i sine=frequency=440 -t 180 `
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 50 -c:a aac -b:a 64k `
  -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_filename .nsh/hls/seg%03d.ts .nsh/hls/index.m3u8

node tools/fake-cms.mjs                 # 8090：假苹果 CMS 接口 + HLS；8091：控制口
. tools/adb.ps1; A reverse tcp:8090 tcp:8090
```

在应用里添加资源站 `http://127.0.0.1:8090/api.php/provide/vod/`，播放「重试测试片」，然后：

- `Invoke-WebRequest http://127.0.0.1:8091/down`：HLS 请求返回 503 并断开现有连接；缓冲耗尽（约 40 秒）后应显示「播放失败：视频服务器出错（503）」；
- `…/up` 恢复后点「重试」，应从出错位置续播（testsrc 画面角上的秒数可对照）。

测完删除这个资源站，`A reverse --remove tcp:8090`。

## 去广告

`tools/fake-cms.mjs` 可以把那部片的播放地址换成任意 m3u8，用来在真机上播放带广告的真实片源：

```powershell
node tools/fake-cms.mjs https://v.fengbao14.com/video/shiwankuanghuarumenglai/83a54c6b1c74/index.m3u8
. tools/adb.ps1; A reverse tcp:8090 tcp:8090
```

添加资源站 `http://127.0.0.1:8090/api.php/provide/vod/` 后播放「重试测试片」：日志应有「去掉 2 段广告（18 个分片，51.5 秒）」，总时长为 45:24（带广告为 46:16）；拖到 4:50 左右，应能越过原广告位置（约 5:03）继续播放。片源地址会过期，失效时用 `ext/ntv-player/tests/fixtures/ads/` 的同类站点重新找一集。

调出控制层时点画面左侧（如 `120,450`）：画面中间一排是后退 10 秒、播放/暂停、前进 10 秒，点中会跳转或暂停。

## 请求头（Referer）

```powershell
node tools/referer-proxy.mjs            # 只放行 Referer 为 https://ntv.test/ 的请求
. tools/adb.ps1; A reverse tcp:8899 tcp:8899
```

播放 `http://127.0.0.1:8899/x36xhzz/x36xhzz.m3u8`：不带请求头返回 403，带 `Referer: https://ntv.test/` 应正常播放。

## 回归清单（升级 nsh 或发布前）

1. 首页：有播放历史时第一排为「继续观看」（带进度），其后是分类方块与各榜单海报行；「查看全部」进入榜单页，滑到底加载更多。资料来源切到 TMDB 后首页与搜索换成 TMDB。
2. 详情 → 播放：自动播放、后退/前进 10 秒、拖动进度、全屏锁横屏、返回先退全屏、下一集、自动连播。
3. 退出再进详情显示「继续播放」，杀进程重启后历史、收藏、资源站都在。
4. 打开一部影视：自动匹配到播放源后显示「播放」与选集；点「更换」进入选择播放源，结果按站分组。
5. 断流重试、去广告（上面两节）。
6. 播放一会儿后返回：详情按钮为「继续播放」，首页第一排为「继续观看」；详情页点「收藏」后出现在我的 → 收藏；历史、收藏页「编辑」后可删除。
