# 发布

## 签名

| 文件 | 说明 |
|---|---|
| `keys/ntv-release.p12` | 发布 keystore（PKCS12，RSA 4096，有效期 100 年，`CN=NTV`，别名 `ntv`） |
| `keys/ntv-release.password` | keystore 与密钥共用的密码（随机生成） |

仓库不公开，密钥随仓库保存；仓库之外仍应另行备份 `keys/`。**密钥丢失后，已安装的应用无法再覆盖升级**，只能卸载重装（数据丢失）。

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
# 3. 打正式包（先重新生成播放器胶水 jar，再用发布密钥签名，最后校验证书）
pwsh tools/release-android.ps1            # 产物：.nsh/out/NTV.apk
pwsh tools/release-android.ps1 -Install   # 同时 adb 覆盖安装到设备
pwsh tools/release-android.ps1 -Install -Serial 127.0.0.1:16448   # adb 连着多台设备时指定（或设 NTV_ADB_SERIAL / ANDROID_SERIAL）
```

脚本从 `keys/ntv-release.password` 读取密码，只通过环境变量 `NSH_KEYSTORE_PASSWORD` 交给本次 `nsh package`，结束即清除，不打印。签名校验输出的证书应为 `CN=NTV`；若是 `CN=Android Debug` 脚本会报错。

设备上若装着调试签名（`nsh package` / `nsh run`）的同包名应用，正式包无法覆盖，需先 `adb uninstall com.ntv.app`（会清掉应用数据）。日常开发用调试包，发布验证用正式包，两者不要混装。

4. 按 [testing.md](testing.md) 的回归清单在真机走一遍，然后给发布提交打 tag：`git tag v<version>`。
