# 发布

正式版在 GitHub Actions 上构建（[`.github/workflows/release.yml`](../.github/workflows/release.yml)）：推送版本标签后，在 `ubuntu-24.04` 上按 ABI 打出签名的 Android APK，在 `windows-latest` 上同时打出附带自编 LGPL `libmpv-2.dll` 的 Windows x86_64 Inno Setup 6 安装程序与便携压缩包，生成各平台更新清单与合并后的 `SHA256SUMS`，再建一个草稿 Release，说明取自 [`CHANGELOG.md`](../CHANGELOG.md) 里该版本的段落。草稿看过之后手动发布。

## 版本号

在 `nsh.json` 里：

- `version`：给用户看的版本，三段数字（`1.2.0`）；桌面端 `nsh/updater` 按语义化版本号比较更新；
- `build`：每次发布都要变大的整数（Android 的 versionCode）。`build` 不比已安装的大，Android 就不让覆盖安装。

构建前工作流先跑 `node tools/check-release.mjs <标签>`：标签必须是 `v` 加 `version`，`build` 必须比上一个发布标签的大。

## 发布一个版本

1. 在 `CHANGELOG.md` 里写这个版本的段落（`## 1.2.0 - <日期>`，先英文后中文并以 `---` 分隔，照 1.0.0 的样子）：改了什么、用户需要知道的事、已知限制。它会成为发布说明、Android 的 `update.json` 双语说明，以及 Windows 的 `latest.json` 与 `notes.zh.md`；没有条目时 GitHub 按提交与 PR 标签生成发布说明（`.github/release.yml`）。
2. 改大 `nsh.json` 的 `version` 与 `build`，连同 changelog 条目提交并推送；等这个提交的 CI（Linux 与 Windows 任务）全部通过。
3. 确认滚动预发布标签 `mpv-windows` 里已有最新的已审计 LGPL `ntv-libmpv-windows-x86_64.zip`（更新 Windows libmpv 依赖栈时，在 Actions → **libmpv Windows DLL** 勾选 `publish: true` 运行一次）。
4. 给这个提交打标签并推送标签：

   ```sh
   git tag v1.2.0
   git push origin v1.2.0
   ```

5. `release` 环境要求审批时批准这次运行（见下文）。
6. 在 Releases 里打开草稿：看一遍说明，装上与设备 ABI 相符的 Android APK 并验证 Windows x86_64 安装程序（`-setup.exe`）或便携包，走一遍 [testing.md](testing.md) 的回归清单，然后发布。草稿的说明要改，用 `gh release edit v1.2.0 --notes-file <文件>` 覆盖。

| 文件 | 用途 |
|---|---|
| `NTV-<版本>-arm64-v8a.apk` | 几乎所有 Android 手机、平板与电视/盒子 |
| `NTV-<版本>-armeabi-v7a.apk` | 老的 32 位 Android 手机 |
| `NTV-<版本>-x86_64.apk` | Android 模拟器 |
| `NTV-<版本>-windows-x86_64-setup.exe` | Windows 10 1809+（64 位）当前用户安装程序（`%LOCALAPPDATA%\Programs\NTV`，免 UAC，支持彻底卸载） |
| `NTV-<版本>-windows-x86_64.zip` | Windows 10 1809+（64 位）便携版（内含 `NTV\NTV.exe` 与 `libmpv-2.dll`） |
| `SHA256SUMS` | 全部 APK 与 Windows 安装包/压缩包的合并校验和（`sha256sum -c SHA256SUMS`） |
| `update.json` | Android 应用内更新清单（见下） |
| `latest.json`、`latest.json.sig`、`notes.zh.md` | Windows `nsh/updater` 清单、可选 Ed25519 签名与中文更新说明（见下） |

手动运行 Release 工作流（Actions → Release → Run workflow）会照样构建 Android 与 Windows 包，但不建 Release：产物留在该次运行的 `apks` 与 `windows` 中，并可通过 `mpv_windows_url` 输入项在打标签前试打自定义的 `ntv-libmpv-windows-x86_64.zip`。

## 应用内更新

### Android（`update.json`）

已安装的 Android 应用通过 `update.json` 发现新版本，它和 APK 一起作为 release 的附件（`tools/update-manifest.mjs`，由 `tools/release-android.mjs` 在打完 APK 后调用）：版本号、build 号、中英文更新说明（`CHANGELOG.md` 里该版本条目以 `---` 分开的两半），以及每个 ABI 的 APK 文件名、SHA-256 和大小。

- 应用从 `releases/latest/download/update.json` 读取，APK 的名字也按同一路径解析，所以清单里不写仓库地址，分支项目只需要改 `lib/app-update.ts` 里的 `RELEASE`。`latest` 会跳过草稿和预发布，所以**草稿状态的 release 不会被当成更新，发布后才会**。
- 不用调 GitHub API，没有频率限制，也不需要 token。
- 清单没有签名，也不需要：它经 HTTPS 从 github.com 取回，APK 安装前要先对上清单里的 SHA-256，而 Android 本来就拒绝不是用发布密钥签名的 APK。
- 每次发布都必须提高 `build`：只有清单里的 build 更高应用才提示更新，Android 也拒绝安装没提高的（`tools/check-release.mjs` 会与上一个 release 比对）。
- 只打了部分 ABI（`--abi`）的构建，清单里也只有这些；其他 ABI 的设备会看到「该版本没有适配此设备的安装包」。

### Windows（`nsh/updater` 与 `latest.json`）

打包后的 Windows 桌面端使用 NSH 内置的 `nsh/updater`（`nsh.json` 里 `"updater": { "github": "Ackites/NTV" }`），读取 `releases/latest/download/latest.json`（配置了 `updater.publicKey` 时同时校验 `latest.json.sig`，中文界面自动拉取 `notes.zh.md`）。

- `tools/release-windows.mjs` 调用 `nsh update-manifest --base-url https://github.com/Ackites/NTV/releases/download/v<版本>` 生成 `latest.json`（及从 `CHANGELOG.md` 拆出的 `notes.zh.md`、签名时的 `latest.json.sig`），统一指向 `NTV-<版本>-windows-x86_64.zip`，使便携版与安装版共用同一套就地更新流程（保留 Inno Setup 的 `unins000.*` 卸载器文件）。
- 点击**更新**后立即显示下载进度（下载中可取消），校验清单签名（配置了 `updater.publicKey` 时）以及压缩包的 SHA-256 与字节大小，同步落盘原生持久化数据（`LibraryFiles.flushAll()`），在安装目录旁解压校验 `NTV/` 后就地替换目录内的全部文件（含 `NTV.exe` 与 `libmpv-2.dll`）并立即自动重启，无需二次点击。每次启动时由 `DesktopInstall.syncDisplayVersion` 在 `InstallLocation` 匹配当前可执行目录时同步更新系统「应用与功能」里的 `DisplayVersion`。若应用放在普通用户无写入权限的只读目录，`canInstall` 为 false，更新页会提供「前往下载」用浏览器打开下载链接。
- Inno Setup 6 安装程序（`tools/windows/installer.iss`，内置英文与 `tools/windows/ChineseSimplified.isl` 简体中文界面）以当前用户权限安装至 `%LOCALAPPDATA%\Programs\NTV`（`PrivilegesRequired=lowest`，无需 UAC 提权，确保 `canInstall` 为 true）。卸载时会执行 `NTV.exe --nsh-unregister`，清除整个安装目录（含后续 `.zip` 自动更新新增的文件）、更新器残留、快捷方式、系统应用列表条目、NTV 独占的 `.torrent` ProgID（`com.ntv.app.1`）、带路径守卫的 `stremio`/`magnet` 协议及开机自启 `Run\com.ntv.app`（仅当仍指向 `{app}\NTV.exe` 时才删除）以及 `%LOCALAPPDATA%\com.ntv.app` 全部缓存，随后调用 `SHChangeNotify` 刷新资源管理器。漫游用户数据（`%APPDATA%\com.ntv.app`）在卸载对话框中默认勾选删除（交互卸载取消勾选或静默卸载传 `/KEEPDATA` 即可保留）；`%USERPROFILE%\Downloads\NTV` 中的用户备份导出绝不触碰。
- 由于 `latest` 自动跳过草稿与预发布，`mpv-windows` 预发布不会干扰应用更新。
- 开发模式（`nsh run`）下 `shellInfo().version` 为空，关于页不显示应用更新入口。

## 签名

### Android 密钥库

Android 发布密钥是 PKCS12 密钥库（RSA 4096，有效期 100 年，`CN=NTV`，别名 `ntv`），密钥库与密钥共用一个密码。

- **发过正式版之后绝不能换密钥。** Android 只接受同一个密钥签名的更新：换了密钥，用户只能先卸载（数据随之清空）再装。包名（`nsh.json` 的 `id`，`com.ntv.app`）同理也不能改。
- **密钥永远不进 Git。** `keys/` 以及所有 `*.p12`、`*.jks`、`*.keystore`、`*.secret` 都在忽略列表里。在仓库之外留两份备份（密码管理器的附件、加密的硬盘）：密钥丢了，已经装上的应用就再也收不到更新。

### Windows 桌面更新签名密钥（`latest.json.sig`）

如需启用 Ed25519 清单签名，让已安装的 Windows 版本拒绝任何未签名或被篡改的 `latest.json`：

```sh
mkdir -p keys
nsh keygen keys/ntv-updater
```

1. 把 `keys/ntv-updater.pub` 中的单行 Base64 公钥填进 `nsh.json` 的 `"updater": { "github": "Ackites/NTV", "publicKey": "<base64>" }`。
2. 把 `keys/ntv-updater.secret` 的内容存进 `release` 环境的 `NSH_UPDATER_KEY` secret（见下），并在仓库外做好离线备份。
3. `nsh.json` 配置了 `updater.publicKey` 后，`tools/release-windows.mjs` 会强制要求 `NSH_UPDATER_KEY`（或 `--updater-key <文件>` / `keys/ntv-updater.secret`）并同时产出 `latest.json.sig`。在未配置 `updater.publicKey` 前，`nsh/updater` 仍通过 GitHub Releases 的 HTTPS 传输与 `latest.json` 中的 SHA-256 校验更新包。

### `release` 环境（每个仓库设置一次）

工作流从 `release` 环境的密钥里取签名文件，只有发布构建任务能读到。在仓库的 Settings 里：

1. **Environments → New environment**，名为 `release`：
   - **Required reviewers**：填你自己，每次发布构建都要你批准；
   - **Deployment branches and tags**：只允许选定的，标签规则 `v*` 和分支 `main`（手动运行用）；
   - **Environment secrets**：
     - `ANDROID_KEYSTORE_BASE64`：Android 密钥库的 Base64：Linux 上 `base64 -w0 keys/ntv-release.p12`，macOS 上 `base64 -i keys/ntv-release.p12`，PowerShell 里 `[Convert]::ToBase64String([IO.File]::ReadAllBytes("keys/ntv-release.p12"))`；
     - `ANDROID_KEYSTORE_PASSWORD`：Android 密钥库密码（`keys/ntv-release.password` 的内容）；
     - `NSH_UPDATER_KEY`：`keys/ntv-updater.secret` 中的 Ed25519 私钥（在 `nsh.json` 配置了 `updater.publicKey` 后必填）。
   - **Environment variables**：`ANDROID_KEY_ALIAS`，只有别名不是 `ntv` 时才需要。
2. **Rules → Rulesets → New tag ruleset**，目标 `v*`：创建、更新、删除只限维护者，只有他们能发起发布。
3. **Actions → General → Workflow permissions**：只读仓库内容（`draft` 任务会自己申请写权限）。
4. **Advanced Security → Private vulnerability reporting**：打开，[SECURITY.zh-CN.md](../SECURITY.zh-CN.md) 让大家在那里报告漏洞。

### 自己的密钥（分支项目）

要发布自己构建的分支项目，用自己的密钥、包名和仓库地址（`nsh.json` 的 `updater.github` 与 `lib/app-update.ts` 的 `RELEASE`），这样装在官方应用旁边不会冲突：

```sh
mkdir -p keys
keytool -genkeypair -storetype PKCS12 -keystore keys/ntv-release.p12 -alias ntv -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=<名字>"
nsh keygen keys/ntv-updater
```

再改掉 `nsh.json` 的 `id` 与 `updater`、改掉 `lib/app-update.ts` 的 `RELEASE`，按上面填好 `release` 环境。

## 在自己电脑上打正式包

### Android

Android 工作流跑的就是 `tools/release-android.mjs`：它在打包前后都核对 Rust 依赖是 `Cargo.lock` 里的版本（[development.md](development.md#应用的-rust-锁文件)；工作流在 `nsh check` 之前把它们放到位），重编 Java 胶水，用打过补丁的 nsh 运行时（[development.md](development.md#nsh-补丁)），按 ABI 用发布密钥打包，按正在构建的依赖重新生成第三方声明（`tools/licenses.mjs`，要用 `nsh check` 写出的运行器工作区），逐个校验签名并打印证书（调试签名的包会报错），核对每个 APK 带的是打过补丁的运行时，把 APK、`update.json` 和 `SHA256SUMS` 写到 `build/`（每次先清空）。密钥是 `keys/ntv-release.p12`，密码优先取 `NSH_KEYSTORE_PASSWORD`，没有就读 `keys/ntv-release.password`。

```sh
node tools/release-android.mjs                         # 三种 ABI 都打
node tools/release-android.mjs --abi arm64-v8a         # 只打某几种
node tools/release-android.mjs --install               # 同时把与所连设备 ABI 相符的那个覆盖安装上去
node tools/release-android.mjs --install --serial <id> # adb 连着多台设备时指定（或设 ANDROID_SERIAL）
```

每种 ABI 先打到 `.nsh/release/<abi>`，取出 APK 后整个删掉（失败时也删）；Rust 的构建缓存（`.nsh/rust-describe`、`.nsh/rust`、`target/`）保留，下次增量构建。

调试签名的应用（`nsh package`、`nsh run`）和正式包不能互相覆盖安装（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`）：先 `adb uninstall com.ntv.app`，这会清空应用数据。日常开发用调试包，验证发布用正式包。

### Windows

`tools/release-windows.mjs` 需在 Windows（本机 x86_64 或 `windows-latest` CI）上运行：它在打包前后核对 `Cargo.lock`，通过 `tools/mpv-windows/audit.mjs` 严格审计 LGPL `libmpv-2.dll`（拒绝 GPL 构建），重新生成第三方声明（`tools/licenses.mjs`），运行 `nsh package --target windows`，把 `libmpv-2.dll` 放到 `NTV.exe` 同级并确定性打包为带单一顶层 `NTV/` 目录的 `build/NTV-<版本>-windows-x86_64.zip`（满足 `nsh/updater` 替换要求），使用 Inno Setup 6（`ISCC.exe`）编译 `tools/windows/installer.iss` 生成 `build/NTV-<版本>-windows-x86_64-setup.exe`，写出覆盖两份产物的 `build/SHA256SUMS`，并调用 `nsh update-manifest` 生成 `build/latest.json`（及 `notes.zh.md` 与签名时的 `latest.json.sig`）。

```sh
node tools/mpv-windows/fetch.mjs                       # 拉取已审计的 LGPL libmpv-2.dll 到 .nsh/mpv-windows/
node tools/release-windows.mjs --installer             # 打包 .zip + -setup.exe（要求 Inno Setup 6 ISCC.exe）+ latest.json + SHA256SUMS
node tools/release-windows.mjs --no-installer          # 本地仅打便携 .zip，跳过安装程序
node tools/release-windows.mjs --mpv path/to/ntv-libmpv-windows-x86_64.zip  # 指定本地 LGPL DLL 或归档
```
