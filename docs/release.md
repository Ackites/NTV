# 发布

## 签名

| 文件 | 说明 |
|---|---|
| `keys/ntv-release.p12` | 发布 keystore（PKCS12，RSA 4096，有效期 100 年，`CN=NTV`，别名 `ntv`） |
| `keys/ntv-release.password` | keystore 与密钥共用的密码（随机生成） |

`keys/` 只在本机，已写进 `.gitignore`，不进 Git：克隆仓库或换电脑后要从备份放回同名文件，`tools/release-android.ps1` 找不到时会报错。
**keystore 丢了就再也发不了能覆盖升级的版本**，所以 Git 之外要另有备份（加密的网盘、密码管理器的附件等）。
**不要删改 `keys/`**：换了密钥，已安装的应用无法覆盖升级，只能卸载重装（数据丢失）。

包名 `com.ntv.app` 一经发布不再修改：改包名等于另一个应用。

## 版本号

`nsh.json` 中：

- `version`：给用户看的版本（`1.0.0`）；
- `build`：每次发布必须递增的整数（Android 的 versionCode），否则无法覆盖安装。

## 流程

```powershell
# 1. 改 nsh.json 的 version / build，提交
# 2. 检查与测试
nsh check; nsh build; nsh test
# 3. 打正式包（先重新生成播放器胶水 jar，再按架构逐个用发布密钥签名，每个都校验证书）
pwsh tools/release-android.ps1                     # 产物见下表
pwsh tools/release-android.ps1 -Abi arm64-v8a      # 只打某几个架构
pwsh tools/release-android.ps1 -Install            # 同时把与设备架构相符的那个覆盖安装到设备
pwsh tools/release-android.ps1 -Install -Serial 127.0.0.1:16448   # adb 连着多台设备时指定（或设 NTV_ADB_SERIAL / ANDROID_SERIAL）
```

产物在 `build/`（不提交，每次先清空）：

| 文件 | 说明 |
|---|---|
| `NTV-<version>-arm64-v8a.apk` | 绝大多数手机 |
| `NTV-<version>-armeabi-v7a.apk` | 老的 32 位手机 |
| `NTV-<version>-x86_64.apk` | 模拟器 |

每个架构先打到 `.nsh/release/<abi>`，取出 APK 后整个目录删掉（失败时也删）。Rust / cargo 的编译缓存（`.nsh/rust`、`target/`）保留，下次增量编译；确实要腾空间时手动 `cargo clean`。

脚本从 `keys/ntv-release.password` 读取密码，只通过环境变量 `NSH_KEYSTORE_PASSWORD` 交给本次 `nsh package`，结束即清除，不打印。签名校验输出的证书应为 `CN=NTV`；若是 `CN=Android Debug` 脚本会报错。

设备上若装着调试签名（`nsh package` / `nsh run`）的同包名应用，正式包无法覆盖，需先 `adb uninstall com.ntv.app`（会清掉应用数据）。日常开发用调试包，发布验证用正式包，两者不要混装。

4. 按 [testing.md](testing.md) 的回归清单在真机走一遍，然后给发布提交打 tag：`git tag v<version>`。
