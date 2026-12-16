# 开发

## 环境

Windows、macOS、Linux 都可以开发，命令相同。文档里的命令按 POSIX shell 写（bash 或 zsh；Windows 上用 Git Bash）；PowerShell 写法不同的地方会注明。

| 工具 | 版本 | 说明 |
|---|---|---|
| nsh | 严格 0.9.0 | CLI、它的运行时（`android` 组件、自带的 Windows 宿主）与 nsh 的 crate 版本必须一致（见下） |
| Rust | 由 `rust-toolchain.toml` 锁定 | 装好 [rustup](https://rustup.rs) 即可：在仓库里第一次运行 cargo 时会自动装上这个工具链，连同 rustfmt、clippy 和三个 Android 目标（Windows 上同时使用本机 MSVC 目标） |
| MSVC 生成工具 | Visual Studio 2022 C++ 工具集 | Windows 上编译本地桌面宿主与运行器（`x86_64-pc-windows-msvc`）时需要 |
| WebView2 运行时 | Windows 10/11 预装 | Windows 上 NSH 网页视图（如 Stremio 扩展配置页）使用 |
| Inno Setup | 6.6+（`ISCC.exe`） | 仅本地构建 Windows `.exe` 安装程序时需要（`tools/release-windows.mjs --installer`，`winget install -e --id JRSoftware.InnoSetup`；GitHub Actions `windows-latest` 已预装） |
| Android SDK | `platforms;android-36`、`build-tools;36.0.0`、`platform-tools`、`ndk;27.1.12297006` | 仅 Android 构建需要；`ANDROID_HOME` 指向 SDK（装在 Android Studio 默认位置时可不设）；NDK 与发布构建用的一致 |
| JDK | 17 | 仅 Android 构建需要；`JAVA_HOME`，或 PATH 上有 `java` 与 `javac`：编译播放器的 Java 胶水、签名 |
| libclang | | QuickJS 的 bindgen 需要（nsh 的界面运行时与插件运行时共用这份 QuickJS）。Linux：`libclang-dev`（Debian、Ubuntu）或 `clang-devel`（Fedora）；macOS：Xcode 命令行工具自带；Windows：LLVM（`winget install LLVM.LLVM`），bindgen 找不到时把 `LIBCLANG_PATH` 设成它的 `bin` |
| Node | 22 及以上 | 运行 `tools/*.mjs` 与 Java/mpv 构建脚本，不用 npm 包；应用本身没有 npm 依赖。插件 SDK（`plugin-sdk/`）是独立的包，有自己的依赖（esbuild、TypeScript），可用 Node 或 Bun 运行 |
| nsh-maven | | 仅更换 Android 依赖时需要：`cargo install nsh-maven` |
| Meson、Ninja、CMake、NASM、autotools、bash | | 仅在 Linux/macOS/WSL 从源码自编 LGPL `libmpv` 时需要：Android AAR（`ext/ntv-player/android/mpv/build.mjs`、`.github/workflows/mpv.yml`）或 Windows `libmpv-2.dll`（`tools/mpv-windows/build.mjs`、`.github/workflows/mpv-windows.yml`，会自动拉取 `llvm-mingw`） |

安装 nsh 0.9.0 与它的 Android 运行时（Linux 上预编译的 CLI 需要 glibc 2.39，即 Ubuntu 24.04 及以上）：

```sh
curl -fsSL https://nsh.dev/install.sh | NSH_VERSION=v0.9.0 sh                          # macOS、Linux
# Windows 的 PowerShell：$env:NSH_VERSION = 'v0.9.0'; irm https://nsh.dev/install.ps1 | iex; Remove-Item Env:NSH_VERSION
nsh component add android
```

## 常用命令

```sh
node tools/rust-lock.mjs                # 刚 clone 或删了 .nsh/ 之后：按 Cargo.lock 的版本编 Rust 依赖（见下文）
nsh check                               # cargo check + tsc，导出给 TSX 的类型生成在 .nsh/types
nsh build                               # 打 JS bundle：会报 tsc 看不到的问题（未知类名、View 里的裸文本）
nsh test                                # 应用各 crate 的 cargo test + *.test.tsx 无头测试
node tools/check-plugins.mjs            # 内置插件与夸克示例按 plugin-sdk/ntv-plugin.d.ts 做类型检查
(cd plugin-sdk && npm ci && npm test)   # 插件 SDK 的测试（清单镜像与引擎对照、每个模板端到端；也可以用 bun test）
node plugin-sdk/tools/packed-smoke.mjs  # 打包后的 SDK 装到仓库外，引擎来自平台包
node tools/locales.mjs                  # 改了 locales/ 之后：检查翻译（nsh check 按它们给 t() 加类型）
cargo run --manifest-path ext/ntv-native/Cargo.toml --features cli --bin ntv-plugin -- <插件.js> <调用> [参数...]   # 在电脑上跑插件（docs_zh/plugins/debugging.md）
nsh package --target android --run      # Android：调试签名打包、安装、启动
node tools/mpv-windows/fetch.mjs        # Windows：拉取已审计的 LGPL libmpv-2.dll 到 .nsh/mpv-windows/
nsh run                                 # Windows：启动桌面开发宿主（支持热更新）
nsh package --target windows            # Windows：打桌面运行器与 bundle（正式包用 tools/release-windows.mjs 附带 libmpv-2.dll）
```

CI（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)）在每次推送和每个 PR 上把这些都跑一遍：在 `ubuntu-24.04` 上跑各 crate 的 `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、crate 测试、`nsh check`、`nsh test`、翻译/插件/SDK 检查、`build-glue.mjs --check` 与 JVM 测试；在 `windows-latest` 上跑 `node tools/rust-lock.mjs`、`nsh check`、`nsh test`、`node tools/rust-lock.mjs --check` 与 `ntv-i18n` / `ntv-smb` 的 Rust 测试；PR 要先通过这些再审。

`nsh check` 与 `nsh build` 互补，两个都要过。`.nsh/` 是生成目录，可随时删除重建；删了之后，先跑 `node tools/rust-lock.mjs` 再跑 nsh 的命令（见「应用的 Rust 锁文件」）。

## nsh 版本

CLI、宿主与 crate 必须是同一版本：

- `ext/*/Cargo.toml` 中 `nsh-core`、`nsh-platform-android` 写成 `=0.9.0` 严格锁定；
- `ext/ntv-native` 的插件运行时用的 `rquickjs`（即 `quickjs-jit`）必须与 nsh 的 `nsh-js` 依赖的版本**完全相同**（0.9.0 与 0.8.x、0.7.2 一样是 `=0.14.2`）：版本一致时构建图里只有一份 QuickJS；不一致就会链接两份 C 库。升级时到 `~/.cargo/registry/src/*/nsh-js-<版本>/Cargo.toml` 查 `quickjs-jit` 的版本一起改；
- CI 通过官方 `native-shell/setup-nsh` Action 安装 CLI（在 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 中按 commit SHA 锁定并固定 `version: v0.9.0`，自动校验上游 `.sha256`；`release.yml` 另设 `cache: "false"` 与 `components: android` 保证发布签名环境始终干净拉取），`rust-toolchain.toml` 锁定 Rust 版本（不低于 nsh-core 的 `rust-version`）：两处都随 nsh 一起改；
- 升级时先装新 CLI（`nsh upgrade stable`，或用安装脚本指定 `NSH_VERSION`），再把上面这些版本一起改掉，各 crate 里 `cargo update`，更新应用的锁文件（`node tools/rust-lock.mjs`、`nsh check`、`node tools/rust-lock.mjs --save`：Cargo 只挪 nsh 的 crate 和它们要求的依赖，其余版本不变），然后跑一遍检查、测试和真机回归（见 testing.md）。
- 0.6.x 正式版的 `#[native_components]` 不支持 `android`，所以最低 0.7.0。

## 应用的 Rust 锁文件

nsh 把 `nsh.json` `"rust"` 里的 crate 放进它在 `.nsh/` 生成的 Cargo 工作区里编译（`nsh check`、`nsh build`、`nsh package` 用 `.nsh/rust-describe/`，`nsh test`、`nsh dev`、`nsh run` 用 `.nsh/rust/`），应用构建与打包进去的每个 Rust 依赖是什么版本，由各自工作区的 `Cargo.lock` 决定。各 crate 自己的 `ext/*/Cargo.lock` 只在单独编那个 crate 时（`cargo test`、`clippy`）才算数：Cargo 只认它正在编的工作区的锁文件。没有这些锁文件时（刚 clone、删了 `.nsh/`、CI 每次运行），nsh 会按最新的兼容版本重新解析，于是编出来的包可能带着没人测过的依赖，同一个版本打两次也可能不一样：删过一次 `.nsh/`，打进应用的依赖就有 38 个换了新版本。nsh 0.9.0 没有这方面的设置，也不读 `nsh.json` 旁边的 `Cargo.lock`，所以这份锁文件放在仓库根目录的 `Cargo.lock`，去掉了 nsh 自己的运行器包（`nsh-app-*`，Cargo 会自动补回），由 `tools/rust-lock.mjs` 放到位：

- `node tools/rust-lock.mjs`：把它复制到 `.nsh/rust-describe/` 和 `.nsh/rust/`，nsh 之后就沿用里面的版本。刚 clone 或删了 `.nsh/` 之后、跑 nsh 的命令之前运行一次；CI 和发布工作流在 `nsh check` 之前会跑。那里已经是这些版本时它什么也不做。
- `node tools/rust-lock.mjs --check`：任一已存在工作区的 `Cargo.lock` 与仓库根目录 `Cargo.lock` 不同时报错，并列出差别。CI 在测试之后跑，`tools/release-android.mjs` 在打包前后各跑一次。
- 改依赖要有意为之：在 `.nsh/rust-describe/` 里 `cargo update -p <crate>`（全部升级就 `cargo update`），或者在 `ext/*/Cargo.toml` 里加了新依赖后跑 `nsh check`；然后测试，跑 `node tools/rust-lock.mjs --save`（会同步更新 `.nsh/rust/`）和 `node tools/licenses.mjs`，把 `Cargo.lock` 和第三方声明一起提交。

## nsh 补丁

nsh 的 Android 运行时（Java 部分）是预编译的 `classes.dex`，在 nsh 安装目录的 `runtime/android/{release,dev}`（与 `bin/` 并列）。等不及上游发版的修复放在 `tools/nsh-patches/`（按 nsh 仓库的路径写的 diff，开头是提给上游的说明），由 `tools/nsh-runtime.mjs` 打进去：

- 取 cargo 缓存里同版本 `nsh-platform-android` 的 Java 源码（与预编译的 `classes.dex` 是同一份，脚本会先核对：不打补丁编出来，声明的类、方法与字段必须与 `dexdump` 列出的预编译版完全一致，0.9.0 上共 4480 项，编译器为 lambda 生成的部分不算，否则停下），打上补丁，`javac` + `d8`（min-api 26）编成 `classes.dex`；`libnsh.so` 原样复制。补丁不能改 JNI 调用的类名与方法签名。
- 输出 `.nsh/nsh-runtime`，打包时设成 `NSH_RUNTIME`：`NSH_RUNTIME=$(node tools/nsh-runtime.mjs) nsh package …`（PowerShell：`$env:NSH_RUNTIME = node tools/nsh-runtime.mjs`）。`tools/release-android.mjs` 已经这样做；自己打调试包时也要设，否则打进去的是 nsh 上次复制的那份运行时（刚检出的仓库里是原版的）。nsh 版本与补丁没变时直接用上次的结果。
- nsh 在 `.nsh/rust-describe/android-<profile>/` 里留着自己复制的一份运行时 `classes.dex`，只用更新的文件替换它（0.7.2 上实测），所以沿用的结果可能比那里的原版旧，打出的包就悄悄不带补丁：脚本每次调用都把结果的 `classes.dex` 标成当前时间，`tools/release-android.mjs` 也逐字节核对每个 APK 的 `classes.dex` 是打过补丁的那份。要和原版运行时对比，把 `NSH_RUNTIME` 指向 nsh 的 `runtime` 目录新复制的一份（复制出来的文件是当前时间）。
- 升级 nsh 时脚本先拿新源码核对新的预编译 `classes.dex`（对不上说明 crate 与运行时不是同一个版本），再按新源码打补丁，打不上就报错：上游已经修了就删掉那个补丁，没修就按新源码重做。全部补丁都删了以后，删掉 `tools/nsh-runtime.mjs` 与打包脚本里设 `NSH_RUNTIME` 的几行。
- 现有补丁：`0001-box-backdrop-only-on-screen.patch`：着色器读背后画面（`sample_backdrop`，液态玻璃主题）的控件在屏幕外时也逐帧取画面（`Box.takePictures`），首页每张横版卡上的玻璃播放钮滑出屏幕后照样在算；改成与毛玻璃（`Backdrop`）一样只在看得见时取。
- `0002-backdrop-off-ui-thread-half-resolution.patch`：看得见的控件原先在 UI 线程上同步等背后画面画完、读回（`Pictures.take` 的 `setWaitForPresent(true)`），每帧都等渲染线程与 GPU；改成交给渲染线程去画（`Pictures.takeLater`），画好后由 `ImageReader` 的回调交给 libnsh，通常在下一帧渲染着色器之前就到（手机上每秒 150～230 次里只有 2～7 次遇上上一张还没画完）。同时按控件一半的分辨率取（不低于每点一像素），着色器按比例坐标线性采样，读回与上传的像素只剩 1/4。
- `0003-backdrop-after-window-sync.patch`：取背后画面的 `HardwareRenderer` 也要画背后那些视图的渲染节点，谁先同步节点谁拿走它的改动；原先在窗口这一帧之前取，窗口那边看不到改动、不标脏区，屏幕只局部重画（Adreno 等的 EGL partial update）时，只在那里动的东西（搜索页的加载圈）就停住了。改成这一帧交给渲染线程之后再取（`post`）。
- `0004-response-bodies-at-most-64-mib.patch`：`fetch` 把响应体逐块交给内核，Rust 任务发的请求（插件的每个请求）由内核攒成完整的一份直到请求结束；图片加载也把整张图读进内存；两处都没有上限，所以超大或不会结束的响应（插件请求的地址、资源站给的海报）会让应用一直涨到被系统杀掉：MuMu 上插件对一个不会结束的响应发一次请求，超时前的 15 秒收了 1.7 GB，Native Heap 超过 1 GB。现在响应体超过 64 MiB 的请求直接失败：Content-Length 已经声明超出的立即失败（HEAD、204、304 的回应除外），否则收到这么多时失败；`fetch` 报「the response body is larger than 64 MiB」（插件的请求前面是「网络错误：」），图片不显示。真机按 testing.md「响应大小上限」验证。
- `0005-box-no-shader-window.patch`：nsh 0.9.0 把 `FILL` 着色器直接呈现到 `TextureView` 的 `Surface`（`Box.windowShader`），在走 OpenGL ES / EGL 后端的 Android 设备与模拟器（MuMu Android 15、PowerVR Rogue 回退路径）上会触发 `EGL_BAD_ALLOC`（`BufferQueueProducer: connect: already connected`），而 `nsh-engine` 的 `configure_window` 未检查 `Surface::configure` 验证错误，紧接着 `get_current_texture()` 触发 panic 导致进程 `SIGABRT`（开启液态玻璃后每次启动即崩）。跳过 `windowShader`，让填充着色器继续走其他着色器角色与 nsh 0.8.1 已验证稳定的回读位图路径。
- `0006-blur-downsample-and-decode-pool.patch`：将 `Images.POOL` 拆分为 `IO_POOL`（网络/文件读取）与 `DECODE_POOL`（位图/SVG 解码与模糊），避免慢网络下载饿死本地/缓存/blob 解码；当 `blurPx > 8`（如 `AmbientBackdrop` 的 `blur=40`）时，在 `BitmapFactory` 解码期降采样（`inSampleSize` + `inMutable`）并将直接 CPU StackBlur 半径上限封在 12 px（模糊前按长边至少保留 96 px 缩放，`ImageBox` 绘制自带双线性过滤），大幅降低模糊耗时与瞬时内存。
- `0007-shader-backdrop-dirty-tracking.patch`：用 `Box.backdropShaders` 追踪活跃的 `BACKDROP` 着色器容器，经 `onDescendantInvalidated` / `changedAnywhere` 标脏（跳过自身及子节点变化、对 `FILL` 的 `shaderFrame` 经 `invalidateInside` 界定范围、`shaderOverflow` 变化时标脏、detach 时取消排队中的 `askBackdrop` 回调），在 API 29+ 上对齐 `Backdrop.java` 的脏追踪语义，避免背后画面未变时逐帧重抓背景；同时复用 `ImageBox`、`Backdrop`、`Box` 与 `Pictures` 的逐帧临时对象。

## 播放器（Java 胶水与 Android 依赖）

- **nsh 打包不编译 Java**。改了 `ext/ntv-player/android/java/` 或 `android/AndroidManifest.xml` 后运行 `node ext/ntv-player/android/build-glue.mjs`，并提交生成的 `android/glue/ntv-player-glue.aar`；否则装上去的还是旧代码。发布脚本会自动先跑它。AAR 由脚本自己写（不压缩、条目排序、日期固定），同样的源码和同样的 JDK 17 在哪个系统上都生成同样的字节：CI 用 `--check` 跑它，提交的 AAR 与源码对不上就失败。
- 胶水打成 AAR 而不是 jar：nsh 会把 AAR 清单里的 `<service>`、`<provider>`、权限合并进应用清单（下载的前台服务、启动初始化）；清单里可用 `${applicationId}`。nsh.json 本身只能配权限。
- Media3 等 AAR/JAR 在 `ext/ntv-player/android/maven/`，由 nsh-maven 维护并列在 `Cargo.toml` 的 `[package.metadata.nsh.android] libraries`；前两项是本 crate 自己的 Java 胶水（`android/glue/ntv-player-glue.aar`）与 LGPL `libmpv` AAR（`android/mpv/ntv-libmpv.aar`）（`nsh-maven add` 会删掉库清单上方的说明注释，记得补回，也要确认这两项还在）。直接添加的是 `media3-exoplayer`、`media3-exoplayer-hls`、`media3-exoplayer-dash` 与 `media3-datasource-okhttp`（仅保留用于离线 `DownloadManager`、`SimpleCache`、`HlsDownloader`/`DashDownloader`/`ProgressiveDownloader` 与 `DataSource` 管道；HTTP 用 OkHttp，见 architecture.md），`android/maven/maven.json` 共解析出 23 个 Maven 文件。
- 改了 `ext/ntv-smb` 在它的目录下跑 `cargo test`（有能登录的共享时设上 `NTV_SMB_TEST` 等环境变量，见 testing.md）；它不是 nsh 模块，只是 ntv-native 与 ntv-player 的路径依赖。`ext/ntv-i18n`（Rust crate 的文字）也一样。
- 改了 `android/java/com/ntv/player/disc/`、`LocalMediaProxy.java`、`Texts.java` 或 `ByteRange.java` 跑 `node ext/ntv-player/android/test-disc.mjs`（在桌面 JVM 上编译测试 M2TS、UDF、ISO-9660 回退、蓝光 MPLS、`SectorCache`、`DiscLayout`、`DiscDataSource`、基于轻量内存 Media3/Uri 桩的 `LocalMediaProxy` keep-alive / Range / 预取测试、`Texts` 与 `ByteRange`）；`transfer/` 同理跑 `test-transfer.mjs`。
- 脚本只用 Node 自带的模块（Node 22 及以上）；共用的部分（找 JDK、Android SDK 与 nsh，确定性的 ZIP 打包）在 `tools/lib/`，打 AAR 的在 `android/aar.mjs`。
- **LGPL `libmpv` Android AAR**（`ext/ntv-player/android/mpv/ntv-libmpv.aar`）：把严格非 GPL（LGPL）的自包含单库 `libmpv.so` 按 NSH 打包的全部三种 Android ABI（`arm64-v8a`、`armeabi-v7a`、`x86_64`）打进一个 AAR，保证 16 KB ELF `PT_LOAD` 页对齐（`-Wl,-z,max-page-size=16384`）、单一 `SONAME: libmpv.so`、`DT_NEEDED` 仅依赖 Android 系统库（无 `libc++_shared.so` 或单独的 `libav*.so`），并导出 `av_jni_set_java_vm` / `mpv_lavc_set_java_vm`。跑 `node ext/ntv-player/android/mpv/pack-aar.mjs --check` 即可审计已提交的 AAR（ABI 完整性、元数据、16 KB 对齐、符号导出与非 GPL 合规）。两条可复现管线产出完全相同的 AAR 结构（内嵌 `META-INF/ntv-mpv-metadata.json` 供 `tools/licenses.mjs` 读取）：
  - **已审计 LGPL 预编包**（`node ext/ntv-player/android/mpv/pack-aar.mjs --prebuilt`）：拉取校验过 SHA-256 的 `media-kit/libmpv-android-video-build` `v1.1.11` `full` 变体（`mpv` API 2.2 LGPL-2.1+、`FFmpeg n6.0` 经 `--disable-gpl --disable-nonfree --enable-version3` 为 LGPL-3.0+、`dav1d`、`libass`、`libxml2`、`mbedTLS`；剔除 `libmediakitandroidhelper.so`），用于立即可用的本地打包与模拟器测试。走 `vo=gpu` OpenGL ES + BT.2390 色调映射，外挂字幕 CJK 转 UTF-8 由 Rust 侧负责。
  - **可复现 CI / 源码自编**（`node ext/ntv-player/android/mpv/build.mjs`，在 Linux/macOS/WSL 上调用 `build-mpv.sh` 与 `patches/mpv-export-jni-vm.patch`，或在 GitHub Actions 手动触发 Ubuntu 24.04 + NDK `27.1.12297006` 的 [`.github/workflows/mpv.yml`](../.github/workflows/mpv.yml)；源码缓存在 `.nsh/mpv/src/`）：编译 `mpv v0.40.0`（API 2.5，`-Dgpl=false`）、`FFmpeg n7.1.6`（`--disable-gpl --disable-nonfree`，新增 VVC/H.266 与 Enhanced-FLV）、`libplacebo v7.351.0`（`vo=gpu-next` + 杜比视界 P5/P7/P8 IPT-PQ 重塑）、`dav1d 1.5.5`、`libass 0.17.5`（含 FreeType、FriBidi、HarfBuzz、libunibreak、libpng）、`uchardet 0.0.8` + `GNU libiconv 1.18`、`libxml2 2.13.9` 及可选的 `mbedTLS 3.6.8`（传 `--no-mbedtls` 或取消勾选 `enable_mbedtls` 可得严格 LGPL-2.1-or-later）。
  - **许可与重新链接**：`libmpv.so` 静态链接了 LGPL 库（`mpv`、`FFmpeg`、`FriBidi`，自编版还含 `libplacebo`、`uchardet`、`GNU libiconv`），不含任何 GPL 组件，与 NTV 的 Apache-2.0 许可兼容；对外分发时附上 `tools/licenses.mjs` 生成的许可声明，并提供 `ext/ntv-player/android/mpv/` 编译脚本以支持从上游源码重编并重新链接。C ABI、`SurfaceView` `wid` 与 `mpv_stream_cb_add_ro` 契约见 [`ext/ntv-player/android/mpv/ABI.md`](../ext/ntv-player/android/mpv/ABI.md)。
- **Windows LGPL `libmpv-2.dll`**（`tools/mpv-windows/`）：在 Ubuntu 24.04 上用锁定版本的 `llvm-mingw` UCRT 交叉编译（[`.github/workflows/mpv-windows.yml`](../.github/workflows/mpv-windows.yml) / `node tools/mpv-windows/build.mjs`），将 `mpv v0.41.0`（`-Dgpl=false`，含 D3D11 DirectComposition swapchain 输出模式）、`FFmpeg n7.1.6`（`--disable-gpl --disable-nonfree --enable-schannel --enable-d3d11va --enable-dxva2`，走 Windows 原生 Schannel TLS，严格 LGPL-2.1-or-later）、`libplacebo v7.351.0`（`-Dd3d11=enabled`）、`dav1d`、`libass`（启用 DirectWrite 系统字体）、`FreeType`、`FriBidi`、`HarfBuzz`、`libunibreak`、`libpng`、`libxml2`、`uchardet`、`GNU libiconv`、`zlib`、静态化补丁后的 `SPIRV-Cross` 与 `shaderc`（含 `glslang`、`SPIRV-Headers`、`SPIRV-Tools`）全部静态编入单个自包含 DLL，仅导入 Windows 系统 DLL。
  - **审计**：`node tools/mpv-windows/audit.mjs <libmpv-2.dll | archive.zip>` 使用纯 Node 解析 PE32+ 镜像（Windows 与 Linux 通用，无需外部工具），校验 x86_64 DLL 头、系统 DLL 独占导入（不含 MinGW 运行时 DLL）、必需的 C API 导出与零 GPL 标记。
  - **拉取与定位**：`libmpv-2.dll` 不提交进 Git。运行 `node tools/mpv-windows/fetch.mjs`（或 `--file <本地 zip 或 dll>`）将已审计的 DLL 放到 `.nsh/mpv-windows/libmpv-2.dll`（同时同步到已编出的开发宿主目录）。开发时 `ntv-player` 依次查找 `NTV_LIBMPV_PATH`、`<exe 目录>\libmpv-2.dll`、`<工作目录>\.nsh\mpv-windows\libmpv-2.dll`（仅 debug 构建）；正式打包（`tools/release-windows.mjs`）直接把 `libmpv-2.dll` 放在 `NTV.exe` 同级。
- Media3 1.11.1 要求 compileSdk ≥ 36，所以 `nsh.json` 的 `android.targetSdk` 为 36。
- 资源站接口与 CDN 多为 http，`android.usesCleartextTraffic` 已开启。

## 第三方声明

- `THIRD_PARTY_NOTICES.md`（清单）与 `assets/licenses.json`（清单连同所有许可证全文，显示在「我的 → 关于 → 开源许可」）由 `node tools/licenses.mjs` 按 Android 与 Windows 实际分发的内容生成：`.nsh/rust-describe` 中 `android`（`aarch64-linux-android`）与 `windows-app`（`x86_64-pc-windows-msvc`）两个运行器的 Rust crate（需在 `nsh check` 之后跑）、`android/maven/maven.json` 的 Maven 依赖、`ext/ntv-player/android/mpv/ntv-libmpv.aar` 里的 Android 原生库、Windows `libmpv-2.dll` 依赖栈（优先读 `.nsh/mpv-windows/ntv-mpv-metadata.json`，否则用 `tools/mpv-windows/deps.mjs`）加 Rust 标准库。
- 改了依赖或重编 `ntv-libmpv.aar` 就跑一次并提交这两个文件；发布构建会再跑一次，所以 APK 里列的总是它构建时的依赖（运行器工作区的锁文件由 nsh 自己解析，不同机器上可能略有出入）。
- 遇到脚本不认识的 Maven 组会停下：查清那个库的许可证后加进 `MAVEN`。没有许可证文件的 crate 用 `tools/licenses/spdx-*.txt` 里的标准文本（SPDX license-list-data v3.29.0）；原生库的上游许可证文件也放在那里，标准文本会把版权人留空的 Maven 组（`checker-qual`）自己的许可证文本也是（`MAVEN` 的第四列）。

## 插件

- 插件的写法、约定与示例见 [plugins/README.md](plugins/README.md)。
- 内置脚本插件在 `ext/ntv-native/plugins/`（`douban.js`、`tmdb.js`、`liquid-glass.js`、`maccms.js`、`webdav.js`、`smb.js`），由 `application/builtins.rs` 的 `include_str!` 编进应用；新增内置插件时加到那里的 `SCRIPTS`，并补测试（参考 `application/catalog/tests.rs`、`application/source/maccms_tests.rs`）。
- 内置插件的 id 不能被订阅的插件占用；改内置插件时同样要增大 `@version`（订阅判断、主题重新套用都看它）。
- 内置插件（`ext/ntv-native/plugins/`）的测试在 `application/catalog/`、`application/source/`、`builtins.rs`；唯一的示例插件 `plugin-sdk/examples/quark/src/index.js` 经插件 SDK 测试（`plugin-sdk/examples/quark/test/quark.test.mjs` 与 `plugin-sdk/test/example-quark.test.mjs`）。改了宿主能力或约定，内置插件、示例与文档要一起改。
- 宿主新增能力或改了约定：改 `@api` 版本要慎重（`@api` 必须与应用一致，旧插件会被拒绝安装）；只新增可选的能力时不改版本。

## 主题与图标

- 颜色只写在 `theme.json`（`light` / `dark` 两套，色值相同、只有深色；额外 token：`highlight`（唯一强调色）、`success`、`warning`、`scrim`、`scrim-foreground`、`glass`、`glass-border`、`glass-active`（玻璃上的选中块）、`player`、分类方块的 `tile-*`），格式为 `#rrggbb` / `#rrggbbaa`。主题插件在它之上覆盖颜色（`lib/theme.ts`），新增 token 时同步更新 [plugins/theme.md](plugins/theme.md) 的 token 表。
- 应用图标包含 Android 自适应图标（绿色渐变底，前面是一枚左下角翻起的白色圆角播放键，后面斜开一叠绿色卡片）与 Windows 桌面用的 1024×1024 RGBA 扁平圆角图标（`assets/icon/windows.png`，由 `docs/images/logo.svg` 渲染生成，在 `nsh.json` 的 `icon.windows` 引用）。Android 设计源文件是 `assets/icon/` 下的三个 SVG（108×108dp 画布，主体在中心半径 33dp 的安全圆内）：`foreground.svg`、`background.svg`、`monochrome.svg`（Android 13+ 主题图标，只取透明度），同目录下是 `nsh.json` 引用的同名 864×864 PNG。启动画面的 logo `assets/launch/logo@3x.png`（288×288）由应用的启动遮罩 `ui/launch-cover.tsx` 显示（系统启动屏只有底色，改了底色要同时改 `nsh.json` 的 `android.launchScreen.background` 与 `theme.json` 的 `background`）。图标配色独立于应用主题，不读 `theme.json`。

## README 配图

README 的图片在 `docs/images/`：`logo.svg`（应用标志：把自适应图标压平成一个独立的圆角方块；改了 `assets/icon/` 要同步改这里）、`banner.png` / `banner.zh-CN.png`（两个 README 的多端头图）、`showcase-desktop.png` / `showcase-desktop.zh-CN.png`（由 `docs/images/screens/desktop-{home,detail,player,settings}.jpg` 拼成的 2×2 Windows 桌面端展示图）与 `showcase.png`（由 `docs/images/screens/` 里的 `home`、`detail`、`player`、`plugins` 四张截图拼成的一排四台手机）。

更新截图时，在手机形态的真机或模拟器上用英文界面（我的 → 语言），清空播放历史和收藏，让首页第一行是大剧照卡片，截图后缩到 720 像素宽：`ffmpeg -i shot.png -vf scale=720:-1 -q:v 3 docs/images/screens/home.jpg`。播放页截图播放一部开放许可的影片（如 Sintel 预告片），并像 README 那样在 showcase 下方注明出处。模拟器上 `screencap` 有时截不到视频层（SurfaceView），画面是黑的；点一下画面调出控件再截一次。

## 约定

- `"rust"` 里的每个 crate 都要有 `#[native_module]`；`ntv-player` 只注册原生组件，导出一个空的 UI 集。
- 页面只从 `ui/` 引入控件；新控件先在 `ui/` 实现。浮在画面上的控件用 `GlassBackdrop` 做背后的玻璃，不要自己写模糊与底色（主题插件要能换）。
- **平板适配**：边距、可读宽度、宽屏判断与网格列数只从 `ui/layout.ts` 取（`GUTTER_X`、`READABLE`、`wideLayout()`、`posterColumns` 等，见 [architecture.md](architecture.md#界面)），不在页面里判断设备或写死 `px-4`；列表、表单类页面的正文用 `PageBody`。
- **导航**：页面只用 `nav.push / pop / replace`（`nav.ts`），不直接碰 `rootStack` / `paneStack`；新增“我的”里的页面时把路由名加进 `nav.ts` 的 `PANE_ROUTE_NAMES`（左栏的项还要加进 `SIDEBAR_ROUTES` 与 `pages/mine/entries.ts`），并在 `pages/routes.tsx` 里接上页面。页面的最外层必须是 `Page`（`NavStack` 要求每个路由渲染出来的最外层就是 `NavPage`）。
- **键盘与点按**：装着输入框、或与输入框同屏的滚动视图设 `keyboardShouldPersistTaps={TAP_THROUGH}`（`ui/interaction.tsx`；`PageBody`、`Panel`、海报网格已设）。nsh 默认的 `"never"` 让键盘弹出时第一下点按只收起键盘，表单要点两次“保存”。`Button`、`Pressable` 按下时先收起键盘。
- **页面不加说明文字**：不写分组下的解释、输入框下的提示、空状态里的操作指引、功能介绍段落。界面靠标题、图标、徽章和控件状态（禁用等）自己说明白；只显示信息与状态（版本、数量、出错原因、“正在使用”）。所以 `ListSection` 没有 footer、`Field` 没有 hint。
- 存储键带版本号（如 `ntv.history.v3`，全部键见 [architecture.md](architecture.md#插件的状态store)）；结构变了就换新键，旧键不再读，存的数据坏了就丢弃回默认值，不做迁移。
- 标识符用英文，测试函数名也是：Rust 测试用 `snake_case` 写成一句话，说明检查的行为（`refused_login_fails_without_going_online`），Java 测试用 `testCamelCase`（测试运行器按 `test` 前缀找方法）。
- **用户读到的每一处文字**（标题、标签、说明、读屏标签、报错）都来自 `locales/`，带英文与简体中文，在显示的地方用 `t()` 取（[architecture.md](architecture.md#语言)）；改了 `locales/` 跑一次 `node tools/locales.mjs`，它检查两种语言都写了、参数一致（`nsh check` 按这些文件给 `t()` 加类型）。
- 提交信息英文，前缀 `feat:` / `fix:` / `refactor:` / `perf:` / `test:` / `style:` / `chore:` / `docs:`。
