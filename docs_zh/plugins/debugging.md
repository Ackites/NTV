# 调试与测试

## 在电脑上跑（命令行）

最快的办法：不装应用，在电脑上直接调插件的导出，看宿主整理后的结果（就是应用拿到的数据）。用的是与应用完全相同的沙箱与整理规则，只是网络换成电脑的。

```sh
cd ext/ntv-native
cargo run --features cli --bin ntv-plugin -- plugins/douban.js catalog.home
cargo run --features cli --bin ntv-plugin -- plugins/douban.js catalog.list movie_top250 1
cargo run --features cli --bin ntv-plugin -- plugins/maccms.js source.search 霸王别姬 --config api=https://站点/api.php/provide/vod/
cargo run --features cli --bin ntv-plugin -- plugins/webdav.js source.search 请回答 --config url=https://dav.example.com/dav/ --config username=u --config password=p
```

| 调用 | 参数 |
|---|---|
| `catalog.home`、`theme.get`、`validate`、`source.validate` | 无 |
| `catalog.list` / `catalog.search` / `source.search` | 榜单 id 或关键词，页码（默认 1） |
| `catalog.detail` / `catalog.related` / `source.detail` | id |
| `source.resolve` | 剧集地址（`resolve: true` 的那种），返回媒体地址和请求头 |
| `source.browse` | 片库路径（根目录为空或省略） |
| `resolver.resolve` | 地址 |
| `login.start` / `login.poll` | 无 / `start` 给出的 session：扫码登录（`@login`），先给出二维码内容和 session，再给出状态，完成后给出要写入的配置项 |
| `manifest` | 语言标签（可选）：不运行插件，打印解析并校验后的清单 |

参数能按 JSON 解析的按 JSON（`1`、`true`、`[1,2]`），否则当作字符串。

| 选项 | 说明 |
|---|---|
| `--config 名称=值` | 配置项，可重复（插件级与实例级写在一起） |
| `--fixture 地址=文件` | 这个地址的请求用文件内容作响应（状态 200），可重复；地址须与插件请求的完全相同（日志里有） |
| `--fixtures index.json` | 一次加载一整套样本，就是 `--record` 写出的格式：200 是地址 → 文件，其他状态是地址 → `{ status, file, location }`（文件路径相对索引） |
| `--record 目录` | 把网络的响应存进这个目录当样本，并写出 `index.json`：真实跑一次录下来，之后离线重放。重定向连同目标地址、404 这类错误连同状态和响应体都会存下；服务器错误、超时、限流不存，因为再跑一次结果可能不同 |
| `--offline` | 只用已加载的样本，其余请求一律失败：离线复现、写测试样本 |
| `--storage 目录` | 插件存储放在这个目录（默认只在内存里，跑完即丢）：调试登录状态、缓存 |
| `--raw` | 打印插件的原始返回值，不经宿主整理（看看哪些字段被丢了） |

结果（JSON）在标准输出，日志在标准错误：插件的 `console`、每个请求的地址、状态、大小与耗时，最后是总用时。可以 `> out.json` 只留结果。出错时退出码为 1，打印的原因与应用里看到的一样。

先把接口响应录一次（`--record fixtures`），再用 `--fixtures fixtures/index.json --offline` 反复跑，改插件不用每次联网；这些文件也就是自动测试的样本（见下文）。单个响应也可以用 `--fixture 地址=文件` 手写。

[插件 SDK](sdk.md) 在这个运行器外面包了一层：`ntvp run` 和 `ntvp record` 接受一个工程（会先构建它的 TypeScript）而不是构建好的文件，`ntvp test` 则让工程的测试通过同一个沙箱对着样本跑。

## 在真机上试

插件文件放进一个目录，起静态服务器，把端口转到手机（模拟器同样）：

```sh
python -m http.server 8092 --bind 127.0.0.1
adb reverse tcp:8092 tcp:8092
```

应用里「我的 → 插件 → 添加插件」填 `http://127.0.0.1:8092/文件名.js`。改了文件：增大 `@version`，在插件页点“检查更新”。插件仓库同理（`http://127.0.0.1:8092/index.json`）。

要试的接口在电脑上（假的资源站、WebDAV），同样用 `adb reverse tcp:<端口> tcp:<端口>` 转过去，插件里访问 `http://127.0.0.1:端口`（`@hosts 127.0.0.1`）。仓库里的 `tools/fake-cms.mjs` 是一个假的苹果 CMS 资源站，可以照着写。

## 看日志

插件里的 `console.log` 与插件出错的完整信息（含脚本里的调用栈）都写进应用日志，前缀 `ntv.plugin`：

```sh
adb logcat -v brief | grep ntv.plugin       # PowerShell: | Select-String ntv.plugin
```

日志内容形如（行首的级别、标签格式随平台的日志输出而定）：

```
ntv.plugin[my-dav]: 列表 /dav/影视/ {"count":12}
ntv.plugin: 插件的 detail 出错：用户名或密码不对
```

## 常见错误

| 用户看到 | 原因 | 怎么办 |
|---|---|---|
| 插件的 catalog.list 出错：不允许访问 https://x.com/…：不在插件声明的域名内 | 域名（或重定向的目标）没写进 `@hosts` | 加到 `@hosts` |
| 插件的 catalog.list 出错：服务器返回 HTTP 403 | 接口要 Referer / UA / 令牌 | `http.get(url, { Referer, "User-Agent" })` |
| 插件的 catalog.list 出错：请求超时 | 15 秒没响应 | 换更快的接口；分页取小一点 |
| 插件的 catalog.list 出错：执行太久（可能是死循环），已中断 | 死循环，或在脚本里做了极重的计算 | 检查循环；重活交给 `util` |
| 插件的 catalog.home 出错：TypeError: cannot read property 'map' of undefined | 接口返回的结构和预想的不一样 | 先 `console.log` 看看返回了什么；对缺字段做容错 |
| 插件没有导出函数 source.search | 扩展点要求的函数没放进同名的导出对象（或名字拼错） | `export const source = { search, detail }` |
| 插件用的是旧的 API 版本 1，应用需要 2，请更新插件 | 插件还是旧写法（顶层导出各函数） | 按扩展点把函数放进导出对象，`@api 2` |
| 插件脚本有语法错误：SyntaxError: … | 语法错误 | 复制一份改名为 `.mjs`，用 `node --check 文件.mjs` 先查一遍（插件是 ES 模块） |
| 插件脚本有语法错误：ReferenceError: could not load module 'x.js' | 用了 `import` | 插件只能是一个文件，把代码合进来 |
| 插件不提供播放源（@provides 没有声明） | 清单没写对应的扩展点 | `@provides source` |
| 插件返回的数据无效：list 应返回 { items, hasMore } | 返回值整体形状不对 | 按扩展点文档返回 |
| 首页某一排“这一排加载失败” | 这个榜单的 `list` 出错 | 看日志里的原因 |
| 播放失败：无法解析播放地址：「X」没能解析这个地址 | `resolve` 返回了 `null` | 页面结构变了，更新正则 |

## 自动测试

插件是纯函数式的“给参数、回 JSON”，很适合离线测试。

**用宿主的测试框架**：`ext/ntv-native` 里的 Rust 测试用假的网络（`Fetcher`）把插件跑在真实接口样本上，不联网：

| 参考 | 测的是 |
|---|---|
| `src/application/catalog/tests.rs` | 豆瓣插件跑在 `tests/fixtures/douban/` 的真实响应上 |
| `src/application/catalog/tmdb_tests.rs` | TMDB 插件：令牌、401、混合结果 |
| `src/application/doc_examples.rs` | 示例插件 `examples/quark/src/index.js`：假的夸克接口（全盘搜索、目录、直链、转码、扫码登录、接口出错重试） |
| `src/application/source/webdav_tests.rs`、`smb_tests.rs` | 内置 WebDAV、SMB 插件：假的 WebDAV 服务器（认证、Digest、中文路径、往下几层找片、字幕、原盘、缓存）与假的 SMB 共享 |
| `src/infrastructure/script/host_tests.rs` | 宿主能力：`http.request`、重定向、正文编码（GBK）、`util`（含 `parseJson` 大整数）、`storage` |
| `src/application/source/maccms_tests.rs` | 内置苹果 CMS 插件跑在 18 份真实资源站样本上：按 `ac` 应答的假资源站、HTTP 错误与网络失败、GBK 正文 |
| `src/infrastructure/script/tests.rs` | 沙箱：导出对象里的函数以对象为 `this` 调用、配置项按类型给出、缺少导出 |
| `src/application/builtins.rs` | 内置插件的清单；液态玻璃着色器用 nsh 的编译器检查 |

写一个新插件的测试：把接口的真实响应存进 `tests/fixtures/<插件>/`，照 `doc_examples.rs` 或 `source/webdav_tests.rs` 写一个按地址返回样本的 `Fetcher`，用 `catalog::list` / `source::search` 等用例函数调用插件、断言整理后的结果。

```sh
cd ext/ntv-native
cargo test                       # 全部
cargo test doc_examples          # 只跑示例插件（夸克）
```

**类型检查**：`node tools/check-plugins.mjs` 用 `plugin-sdk/tsconfig.json` 把内置插件与夸克示例按 [ntv-plugin.d.ts](../../plugin-sdk/ntv-plugin.d.ts) 检查一遍（用 `nsh check` 下载的 TypeScript 原生编译器）。改了宿主能力或返回值格式时同时改 `ntv-plugin.d.ts`，这一步会告诉你哪些插件跟着要改。

**无头界面测试**：`tests/*.test.tsx` 用 `open("../App.tsx", { storage, network })`（入口相对测试文件） 预置订阅（`ntv.plugins.v1`）、配置项（`ntv.plugin-settings.v1`）、播放源实例（`ntv.instances.v1`），伪造网络（键为 `"POST https://…"`，裸地址是 GET），从添加插件到播放走完整流程。`nsh test` 一起跑。

**着色器**：`nsh_core::shader::Shader::compile(源码)` 返回编译错误（行列与原因），与设备上一致；`ext/ntv-native` 的测试已打开 nsh-core 的 `shader` 特性。

## 性能

`cargo test --release bench -- --ignored --nocapture` 打印运行时的耗时（桌面实测）：

| 项 | 耗时 |
|---|---|
| 空调用（新上下文 + 最小模块） | ≈ 0.12 ms |
| 豆瓣插件 `catalog.home()` | ≈ 0.15 ms |
| 解析 83 KB JSON | ≈ 0.6 ms |
| 豆瓣插件 `catalog.list()`（解析一页 20 部） | ≈ 0.7 ms |
| 苹果 CMS 插件搜索一页（87 KB JSON） | ≈ 2.2 ms |
| 苹果 CMS 插件搜索一页（51 KB 海洋 CMS XML） | ≈ 2.4 ms |
| `html.parse` 刮削一个 60 KB 的列表页，取出 300 条（每条 3 次 `selectOne`） | ≈ 2.6 ms |
| 苹果 CMS 插件取一部很长的剧（5 条线路 × 1000 集，253 KB） | ≈ 13 ms（其中结果从 JS 转回 Rust 约 1.9 ms，其余是拆播放串） |

插件在专用的插件线程池上执行（2～4 个线程，每线程复用干净的 `AsyncRuntime`、每次调用新建上下文），不占用界面所在的引擎线程；同一份源码只编译一次。几个调用的响应同时到达时并行解析：`cargo test --release pool_bench -- --ignored --nocapture` 测 8 个苹果 CMS 搜索同时到达（`bench_host_and_plugins` 与 `bench_naming` 分别测宿主能力与认片耗时）。即便如此，也不要在一次调用里做上百毫秒的计算：它占着一个线程，同一线程上的其他调用都要等。

应用日志里每次调用都有一行 `ntv.plugin: <插件 id> <调用> 排队 … ms，计算 … ms，共 … ms`（调试级别；排队或计算超过 100 ms 时是警告）：“计算”是脚本真正在跑的时间，不含等网络；“共”减去“计算”大致就是网络时间。
