# NTV

适配 Android 手机与平板的影视点播聚合 App：用户自行添加苹果 CMS V10 采集接口（JSON / XML，兼容海洋、飞飞等 CMS 资源站），聚合浏览、搜索与播放。

基于 [Native Shell（NSH）](https://github.com/longbridge/nsh) nightly 的 **TSX + nshm（mixed）模式**：界面用 TSX，业务逻辑与播放器用 Rust nshm。

## 目录

```
NTV/
├── nsh.json                 # 应用配置：rust crate 列表、Android targetSdk、明文 http
├── App.tsx / App.test.tsx   # 入口与无头测试
├── tools/                   # 开发辅助脚本（如 referer-proxy.mjs）
└── ext/
    ├── ntv-native/          # 业务 nshm：资源站请求、解析、聚合（导出给 TSX）
    └── ntv-player/          # 播放器 nshm：Android 原生组件 `ntv.player`（Media3 ExoPlayer）
        ├── src/             # Rust：组件注册与 JNI 桥接
        └── android/
            ├── java/        # Java 胶水层 NtvPlayerView（包装 ExoPlayer）
            ├── build-glue.ps1   # 把 java/ 编译成 glue/ntv-player-glue.jar
            ├── glue/        # 编译好的胶水 jar（需提交）
            └── maven/       # Media3 及其依赖（nsh-maven 管理，需提交）
```

## 环境要求

| 工具 | 说明 |
|---|---|
| nsh nightly | `$env:NSH_VERSION='nightly'; irm https://nsh.dev/install.ps1 \| iex`，当前对应提交 `21080f1` |
| nsh 源码 | 克隆到 `E:/program/rust/nsh-src` 并切到与 nightly 相同的提交（见下文“nsh 版本对齐”） |
| Rust | 含 `aarch64-linux-android`、`armv7-linux-androideabi`、`x86_64-linux-android` 目标 |
| Android SDK | `platforms;android-36`、build-tools、platform-tools、NDK；JDK 17 |
| LLVM | 提供 `libclang.dll`（QuickJS 的 bindgen 需要），默认 `C:\Program Files\LLVM` |
| nsh-maven | `cargo install --git https://github.com/SuperNSH/maven nsh-maven`（仅在更换 Android 依赖时需要） |

## 常用命令

```powershell
nsh check                                         # 类型检查（cargo check + tsc）
nsh test                                          # 无头测试
$env:LIBCLANG_PATH = 'C:/Program Files/LLVM/bin'  # 若未设为系统环境变量
nsh package App.tsx --target android --run        # 打包 APK 并在设备/模拟器上启动
```

更换 crate 列表或 nsh 版本后，若出现宿主工作区相关的编译错误，删除 `.nsh/` 再执行（它是生成目录，可安全删除）。

## 已知问题与约定

### nsh 版本对齐（重要）

预编译的 nightly CLI 不附带自身提交的 crate 源码。对于只用 `"dependencies"` 引用 nshm、没有 `"rust"` 的应用，它为宿主生成的依赖会回落到 crates.io 的发布版，与 crate 依赖的源码不一致，导致依赖图中出现两份 `nsh-core`。

因此本项目：

1. 把 nsh 源码克隆到 `E:/program/rust/nsh-src`，切到 nightly 对应的提交（`nsh --version` 括号里的哈希）；
2. 各 crate 的 `nsh-*` 依赖用 path 指向该源码；
3. `nsh.json` 用 `"rust": ["ext/ntv-native", "ext/ntv-player"]` 列出 crate（不带 `"root"`，即 mixed 模式），CLI 会据此让宿主使用同一份源码。

**升级 nightly 时**：`nsh update` 后，到 `nsh-src` 执行 `git fetch && git checkout <新提交>`，再删除 `.nsh/` 重新构建。

### 其他

- `"rust"` 中的每个 crate 都必须有 `#[native_module]`；`ntv-player` 只注册原生组件，因此导出一个空的 UI 集。
- Media3 1.11.1 要求 compileSdk ≥ 36，故 `android.targetSdk` 为 36（1.12.0 尚在 beta）。
- NSH 打包不编译 Java：修改 `ext/ntv-player/android/java` 后需运行 `ext/ntv-player/android/build-glue.ps1` 并提交生成的 jar。
- 资源站接口多为 http，已开启 `android.usesCleartextTraffic`。
- `ntv.player` 的 `paused` 默认 `false`（与 NSH 的 `<Video>` 一致）。

## 播放器组件 `ntv.player`

| 属性 | 类型 | 说明 |
|---|---|---|
| `src` | string | 播放地址（m3u8 / mp4 等），空串停止 |
| `headers` | object | 请求头，如 `{ Referer, "User-Agent" }`，作用于播放列表与全部分片 |
| `paused` | boolean | 是否暂停，默认 `false` |

命令：`seek(seconds)`。事件：`loadStart`、`load { duration, size }`、`progress { currentTime, duration }`、`buffer { isBuffering }`、`error { message, code }`、`end`。

### 验证请求头

```powershell
node tools/referer-proxy.mjs           # 只放行 Referer 为 https://ntv.test/ 的请求
adb reverse tcp:8899 tcp:8899
```

播放 `http://127.0.0.1:8899/x36xhzz/x36xhzz.m3u8`：不带请求头应返回 403，带上 `Referer: https://ntv.test/` 应正常播放。
