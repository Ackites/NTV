# 发布

正式版在 GitHub Actions 上构建（[`.github/workflows/release.yml`](../.github/workflows/release.yml)）：推送版本标签后，按 ABI 各打一个 APK，用发布密钥签名，再建一个草稿 Release，附上这些 APK 和它们的 `SHA256SUMS`，说明取自 [`CHANGELOG.md`](../CHANGELOG.md) 里该版本的段落。草稿看过之后手动发布。

## 版本号

在 `nsh.json` 里：

- `version`：给用户看的版本，三段数字（`1.2.0`）；
- `build`：每次发布都要变大的整数（Android 的 versionCode）。`build` 不比已安装的大，Android 就不让覆盖安装。

构建前工作流先跑 `node tools/check-release.mjs <标签>`：标签必须是 `v` 加 `version`，`build` 必须比上一个发布标签的大。

## 发布一个版本

1. 在 `CHANGELOG.md` 里写这个版本的段落（`## 1.2.0 - <日期>`，先英文后中文，照 1.0.0 的样子）：改了什么、用户需要知道的事、已知限制。它会成为发布说明；没有条目时 GitHub 按提交生成，并按这些提交所属 PR 的标签分组（`.github/release.yml`）。
2. 改大 `nsh.json` 的 `version` 与 `build`，连同 changelog 条目提交并推送；等这个提交的 CI 通过。
3. 给这个提交打标签并推送标签：

   ```sh
   git tag v1.2.0
   git push origin v1.2.0
   ```

4. `release` 环境要求审批时批准这次运行（见下文）。
5. 在 Releases 里打开草稿：看一遍说明，装上与设备 ABI 相符的 APK，走一遍 [testing.md](testing.md) 的回归清单，然后发布。草稿的说明要改，用 `gh release edit v1.2.0 --notes-file <文件>` 覆盖。

| 文件 | 用途 |
|---|---|
| `NTV-<版本>-arm64-v8a.apk` | 几乎所有手机和平板 |
| `NTV-<版本>-armeabi-v7a.apk` | 老的 32 位手机 |
| `NTV-<版本>-x86_64.apk` | 模拟器 |
| `SHA256SUMS` | 校验和，用 `sha256sum -c SHA256SUMS` 校验 |
| `update.json` | 已安装的应用据此发现这个版本的清单（见下） |

手动运行 Release 工作流（Actions → Release → Run workflow）会照样构建、签名，但不建 Release：APK 作为产物留在那次运行里，打标签前可以先试一个包。

## 应用内更新

已安装的应用通过 `update.json` 发现新版本，它和 APK 一起作为 release 的附件（`tools/update-manifest.mjs`，由 `tools/release-android.mjs` 在打完 APK 后调用）：版本号、build 号、中英文更新说明（`CHANGELOG.md` 里该版本条目以 `---` 分开的两半），以及每个 ABI 的 APK 文件名、SHA-256 和大小。

- 应用从 `releases/latest/download/update.json` 读取，APK 的名字也按同一路径解析，所以清单里不写仓库地址，分支项目只需要改 `lib/app-update.ts` 里的 `RELEASE`。`latest` 会跳过草稿和预发布，所以**草稿状态的 release 不会被当成更新，发布后才会**。
- 不用调 GitHub API，没有频率限制，也不需要 token。
- 清单没有签名，也不需要：它经 HTTPS 从 github.com 取回，APK 安装前要先对上清单里的 SHA-256，而 Android 本来就拒绝不是用发布密钥签名的 APK。所以篡改清单最多只能指向一个装不上的版本，装不进别的代码。
- 每次发布都必须提高 `build`：只有清单里的 build 更高应用才提示更新，Android 也拒绝安装没提高的（`tools/check-release.mjs` 会与上一个 release 比对）。
- 只打了部分 ABI（`--abi`）的构建，清单里也只有这些；其他 ABI 的设备会看到「该版本没有适配此设备的安装包」。

## 签名

发布密钥是 PKCS12 密钥库（RSA 4096，有效期 100 年，`CN=NTV`，别名 `ntv`），密钥库与密钥共用一个密码。

- **发过正式版之后绝不能换密钥。** Android 只接受同一个密钥签名的更新：换了密钥，用户只能先卸载（数据随之清空）再装。包名（`nsh.json` 的 `id`，`com.ntv.app`）同理也不能改。
- **密钥永远不进 Git。** `keys/` 以及所有 `*.p12`、`*.jks`、`*.keystore` 都在忽略列表里。在仓库之外留两份备份（密码管理器的附件、加密的硬盘）：密钥丢了，已经装上的应用就再也收不到更新。

### `release` 环境（每个仓库设置一次）

工作流从 `release` 环境的密钥里取签名文件，只有签名那一步能读到。在仓库的 Settings 里：

1. **Environments → New environment**，名为 `release`：
   - **Required reviewers**：填你自己，每次签名都要你批准；
   - **Deployment branches and tags**：只允许选定的，标签规则 `v*` 和分支 `main`（手动运行用）；
   - **Environment secrets**：
     - `ANDROID_KEYSTORE_BASE64`：密钥库的 Base64：Linux 上 `base64 -w0 keys/ntv-release.p12`，macOS 上 `base64 -i keys/ntv-release.p12`，PowerShell 里 `[Convert]::ToBase64String([IO.File]::ReadAllBytes("keys/ntv-release.p12"))`；
     - `ANDROID_KEYSTORE_PASSWORD`：密码（`keys/ntv-release.password` 的内容）；
   - **Environment variables**：`ANDROID_KEY_ALIAS`，只有别名不是 `ntv` 时才需要。
2. **Rules → Rulesets → New tag ruleset**，目标 `v*`：创建、更新、删除只限维护者，只有他们能发起发布。
3. **Actions → General → Workflow permissions**：只读仓库内容（建草稿的那一步会自己申请写权限）。
4. **Advanced Security → Private vulnerability reporting**：打开，[SECURITY.zh-CN.md](../SECURITY.zh-CN.md) 让大家在那里报告漏洞。

### 自己的密钥（分支项目）

要发布自己构建的分支项目，用自己的密钥和自己的包名，这样装在官方应用旁边，不会互相冲突：

```sh
mkdir -p keys
keytool -genkeypair -storetype PKCS12 -keystore keys/ntv-release.p12 -alias ntv -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=<名字>"
```

再改掉 `nsh.json` 的 `id`，按上面填好 `release` 环境。

## 在自己电脑上打正式包

工作流跑的就是 `tools/release-android.mjs`：它在打包前后都核对 Rust 依赖是 `Cargo.lock` 里的版本（[development.md](development.md#应用的-rust-锁文件)；工作流在 `nsh check` 之前把它们放到位），重编 Java 胶水，用打过补丁的 nsh 运行时（[development.md](development.md#nsh-补丁)），按 ABI 用发布密钥打包，按正在构建的依赖重新生成第三方声明（`tools/licenses.mjs`，要用 `nsh check` 写出的运行器工作区），逐个校验签名并打印证书（调试签名的包会报错），核对每个 APK 带的是打过补丁的运行时，把 APK 和 `SHA256SUMS` 写到 `build/`（每次先清空）。密钥是 `keys/ntv-release.p12`，密码优先取 `NSH_KEYSTORE_PASSWORD`，没有就读 `keys/ntv-release.password`。

```sh
node tools/release-android.mjs                         # 三种 ABI 都打
node tools/release-android.mjs --abi arm64-v8a         # 只打某几种
node tools/release-android.mjs --install               # 同时把与所连设备 ABI 相符的那个覆盖安装上去
node tools/release-android.mjs --install --serial <id> # adb 连着多台设备时指定（或设 ANDROID_SERIAL）
```

每种 ABI 先打到 `.nsh/release/<abi>`，取出 APK 后整个删掉（失败时也删）；Rust 的构建缓存（`.nsh/rust-describe`、`.nsh/rust`、`target/`）保留，下次增量构建。

调试签名的应用（`nsh package`、`nsh run`）和正式包不能互相覆盖安装（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`）：先 `adb uninstall com.ntv.app`，这会清空应用数据。日常开发用调试包，验证发布用正式包。
