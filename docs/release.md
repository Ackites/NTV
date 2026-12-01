# Release

## Signing

| File | Description |
|---|---|
| `keys/ntv-release.p12` | The release keystore (PKCS12, RSA 4096, valid for 100 years, `CN=NTV`, alias `ntv`) |
| `keys/ntv-release.password` | The password shared by the keystore and the key (randomly generated) |

`keys/` only exists on this machine and is listed in `.gitignore`, so it never enters Git: after cloning the repository or moving to another computer, put the files of the same name back from a backup, otherwise `tools/release-android.ps1` reports that they are missing.
**Losing the keystore means never being able to ship a version that upgrades over the installed one**, so keep a backup outside Git (an encrypted cloud drive, an attachment in a password manager and so on).
**Do not delete or change `keys/`**: with a different key an installed app cannot be upgraded over, only uninstalled and reinstalled (losing its data).

The package name `com.ntv.app` is never changed after the first release: a different package name is a different app.

## Version numbers

In `nsh.json`:

- `version`: the version shown to users (`1.0.0`);
- `build`: an integer that must increase with every release (Android's versionCode), otherwise the app cannot be installed over the previous one.

## The flow

```powershell
# 1. Change version / build in nsh.json and commit
# 2. Check and test
nsh check; nsh build; nsh test
# 3. Build the release packages (regenerating the player glue jar first, then signing each architecture with the release key and verifying its certificate)
pwsh tools/release-android.ps1                     # see the table below for the output
pwsh tools/release-android.ps1 -Abi arm64-v8a      # only some architectures
pwsh tools/release-android.ps1 -Install            # also install the one matching the device's architecture over it
pwsh tools/release-android.ps1 -Install -Serial 127.0.0.1:16448   # pick the device when adb has several (or set NTV_ADB_SERIAL / ANDROID_SERIAL)
```

The output goes to `build/` (not committed, emptied first on every run):

| File | Description |
|---|---|
| `NTV-<version>-arm64-v8a.apk` | Almost every phone |
| `NTV-<version>-armeabi-v7a.apk` | Old 32-bit phones |
| `NTV-<version>-x86_64.apk` | Emulators |

Each architecture is first built into `.nsh/release/<abi>`, the APK is taken out and the whole directory deleted (also on failure). The Rust / cargo build cache (`.nsh/rust`, `target/`) is kept for the next incremental build; run `cargo clean` by hand when space is really needed.

The script reads the password from `keys/ntv-release.password`, passes it to this one `nsh package` run only through the `NSH_KEYSTORE_PASSWORD` environment variable and clears it afterwards without printing it. The certificate printed by the signature check must be `CN=NTV`; the script fails when it is `CN=Android Debug`.

If a debug-signed app with the same package name is installed on the device (`nsh package` / `nsh run`), the release package cannot be installed over it, so `adb uninstall com.ntv.app` first (which clears the app data). Use debug builds for daily development and release builds for release verification, and do not mix the two.

4. Walk through the regression checklist in [testing.md](testing.md) on a device, then tag the release commit: `git tag v<version>`.
