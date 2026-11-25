# 开发

## 环境

| 工具 | 说明 |
|---|---|
| nsh 0.7.0 | `$env:NSH_VERSION='v0.7.0'; irm https://nsh.dev/install.ps1 \| iex`；之后 `nsh component add android` |
| Rust | 含 `aarch64-linux-android`、`armv7-linux-androideabi`、`x86_64-linux-android` 目标 |
| Android SDK | `platforms;android-36`、build-tools 36、platform-tools、NDK；`ANDROID_HOME` 指向 SDK |
| JDK 17 | `keytool`、`javac`、`jar`（编译播放器胶水、签名） |
| LLVM | 提供 `libclang.dll`（QuickJS 的 bindgen 需要）；`LIBCLANG_PATH=C:/Program Files/LLVM/bin` |
| Node | 运行 `tools/*.mjs` |
| nsh-maven | 仅更换 Android 依赖时需要：`cargo install nsh-maven` |

## 常用命令

```powershell
nsh check                               # cargo check + tsc，导出给 TSX 的类型生成在 .nsh/types
nsh build                               # 打 JS bundle：会报 tsc 看不到的问题（未知类名、View 里的裸文本）
nsh test                                # cargo test + *.test.tsx 无头测试
nsh package --target android --run      # 调试签名打包、安装、启动
```

`nsh check` 与 `nsh build` 互补，两个都要过。`.nsh/` 是生成目录，可随时删除重建。

## nsh 版本

CLI、宿主与 crate 必须是同一版本：

- `ext/*/Cargo.toml` 中 `nsh-core`、`nsh-platform-android` 写成 `=0.7.0` 严格锁定；
- 升级时先装新 CLI（`nsh update stable`，或用安装脚本指定 `NSH_VERSION`），再把两个 `Cargo.toml` 的版本一起改掉，`cargo update` 后跑一遍检查、测试和真机回归（见 testing.md）。
- 0.6.x 正式版的 `#[native_components]` 不支持 `android`，所以最低 0.7.0。

## 播放器（Java 胶水与 Android 依赖）

- **nsh 打包不编译 Java**。改了 `ext/ntv-player/android/java/` 后运行 `ext/ntv-player/android/build-glue.ps1`，并提交生成的 `android/glue/ntv-player-glue.jar`；否则装上去的还是旧代码。发布脚本会自动先跑它。
- Media3 等 AAR/JAR 在 `ext/ntv-player/android/maven/`，由 nsh-maven 维护并列在 `Cargo.toml` 的 `[package.metadata.nsh.android] libraries`；第一项是本 crate 自己的胶水 jar。
- Media3 1.11.1 要求 compileSdk ≥ 36，所以 `nsh.json` 的 `android.targetSdk` 为 36。
- 资源站接口与 CDN 多为 http，`android.usesCleartextTraffic` 已开启。

## 主题与图标

- 颜色只写在 `theme.json`（`light` / `dark` 两套，色值相同、只有深色；额外 token：`highlight`（唯一强调色）、`success`、`warning`、`scrim`、`scrim-foreground`、`glass`、`glass-border`、`player`、分类方块的 `tile-*`），格式为 `#rrggbb` / `#rrggbbaa`。
- 应用图标是 Android 自适应图标：前景 `assets/icon/foreground.png`（`highlight` 色、自上而下由浅到深的圆角播放三角，兼作主题图标单色层），背景为 `card` 深灰。改了这两个 token 后运行 `node tools/gen-icon.mjs`：重新生成前景、把背景色写回 `nsh.json`，并输出圆形遮罩预览 `.nsh/icon-preview.png`。

## 约定

- `"rust"` 里的每个 crate 都要有 `#[native_module]`；`ntv-player` 只注册原生组件，导出一个空的 UI 集。
- 页面只从 `ui/` 引入控件；新控件先在 `ui/` 实现，并加到 `pages/UiGallery.tsx`（「我的 → 组件展示」）。
- 存储键带版本号（如 `ntv.history.v2`）；结构变了就换新键，旧键不再读，存的数据坏了就丢弃回默认值，不做迁移。
- 提交信息中文，前缀 `feat:` / `fix:` / `chore:` / `docs:`。
