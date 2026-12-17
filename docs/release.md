# Release

Releases are built on GitHub Actions ([`.github/workflows/release.yml`](../.github/workflows/release.yml)): pushing a version tag builds one signed APK per Android ABI (on `ubuntu-24.04`) and both the Windows x86_64 Inno Setup 6 installer and portable archive bundled with NTV's audited LGPL `libmpv-2.dll` (on `windows-latest`), generates the update manifests and a combined `SHA256SUMS`, and drafts a GitHub release with the notes of that version from [`CHANGELOG.md`](../CHANGELOG.md). The draft is published by hand after reading it over.

## Version numbers

In `nsh.json`:

- `version`: the version users see, three numbers (`1.2.0`); the desktop `nsh/updater` compares releases by semver `version`.
- `build`: a whole number that grows with every release (Android's versionCode). Android refuses an update whose `build` is not higher than the installed one.

Before building, the workflow runs `node tools/check-release.mjs <tag>`: the tag has to be `v` followed by `version`, and `build` has to be above the previous release tag's.

## Releasing a version

1. Write the version's section in `CHANGELOG.md` (`## 1.2.0 - <date>`, English then Chinese separated by `---`, as 1.0.0 does): what changed, anything users have to know and the known limits. It becomes the release notes, the bilingual notes in `update.json` (Android), and `latest.json` + `notes.zh.md` (Windows); without an entry GitHub generates release notes from the commits, grouped by PR labels (`.github/release.yml`).
2. Raise `version` and `build` in `nsh.json`, commit and push with the changelog entry; wait for CI (both Linux and Windows jobs) to pass on that commit.
3. Ensure the rolling `mpv-windows` prerelease holds the audited LGPL `ntv-libmpv-windows-x86_64.zip` (built via Actions → **libmpv Windows DLL** with `publish: true` whenever the Windows libmpv stack changes).
4. Tag the commit and push the tag:

   ```sh
   git tag v1.2.0
   git push origin v1.2.0
   ```

5. Approve the run when the `release` environment asks for it (see below).
6. Open the draft under Releases: read its notes, test the Android APK of a device's ABI and the Windows x86_64 installer (`-setup.exe`) / portable `.zip` against the regression checklist in [testing.md](testing.md), then publish it. `gh release edit v1.2.0 --notes-file <file>` replaces the notes of a draft whose changelog entry needs a change.

| File | For |
|---|---|
| `NTV-<version>-arm64-v8a.apk` | Almost every Android phone, tablet, and Android TV / set-top box |
| `NTV-<version>-armeabi-v7a.apk` | Old 32-bit Android phones |
| `NTV-<version>-x86_64.apk` | Android emulators |
| `NTV-<version>-windows-x86_64-setup.exe` | Windows 10 1809+ (64-bit) per-user installer (`%LOCALAPPDATA%\Programs\NTV`, zero UAC, clean uninstall) |
| `NTV-<version>-windows-x86_64.zip` | Windows 10 1809+ (64-bit) portable app (`NTV\NTV.exe` + `libmpv-2.dll`) |
| `SHA256SUMS` | Combined SHA-256 checksums for all APKs and Windows packages (`sha256sum -c SHA256SUMS`) |
| `update.json` | Android in-app update manifest (below) |
| `latest.json`, `latest.json.sig`, `notes.zh.md` | Windows `nsh/updater` manifest, optional Ed25519 signature, and Chinese release notes (below) |

Running the Release workflow by hand (Actions → Release → Run workflow) builds both Android and Windows packages the same way without drafting a release: the packages stay with the run as workflow artifacts (`apks` and `windows`), with an optional `mpv_windows_url` input to test a custom `ntv-libmpv-windows-x86_64.zip` build before tagging.

## In-app updates

### Android (`update.json`)

The installed Android app finds a new release through `update.json`, an asset of the release beside the APKs (`tools/update-manifest.mjs`, which `tools/release-android.mjs` runs after the APKs): the version, the build number, the release notes in English and Chinese (the two halves of the version's `CHANGELOG.md` entry, split at its `---`) and, per ABI, the APK's file name, SHA-256 and size.

- The app reads it from `releases/latest/download/update.json` and resolves each APK name against the same path, so the manifest carries no repository and a fork only changes `RELEASE` in `lib/app-update.ts`. `latest` skips drafts and prereleases, which is why **a draft release offers no update until it is published**.
- It needs no GitHub API call, so there is no rate limit and no token.
- It is not signed, and does not need to be: it is fetched over HTTPS from github.com, the APK is checked against the manifest's SHA-256 before it is installed, and Android refuses an APK that is not signed with the release key anyway.
- Every release must raise `build`: the app offers an update only when the manifest's build is higher, and Android refuses to install one that is not (`tools/check-release.mjs` checks it against the previous release's).
- A release built for only some ABIs (`--abi`) describes only those, and a device of another ABI is told the release has no package for it.

### Windows (`nsh/updater` + `latest.json`)

The packaged Windows app uses NSH's built-in `nsh/updater` module (`nsh.json` `"updater": { "github": "Ackites/NTV" }`), reading `releases/latest/download/latest.json` (plus `latest.json.sig` when `updater.publicKey` is set in `nsh.json`, and `notes.zh.md` when the UI is in Chinese).

- `tools/release-windows.mjs` generates `latest.json` (and `notes.zh.md` from `CHANGELOG.md`, plus `latest.json.sig` when signed) via `nsh update-manifest --base-url https://github.com/Ackites/NTV/releases/download/v<version>`, always pointing at `NTV-<version>-windows-x86_64.zip` so both portable and installed users share identical in-place updates (preserving Inno Setup's `unins000.*` files).
- Clicking **Update** downloads with progress (cancellable while downloading), verifies the manifest signature (when `updater.publicKey` is configured) and the archive's SHA-256 and byte length, flushes queued native persistence writes (`LibraryFiles.flushAll()`), unpacks `NTV/` beside the running installation, swaps all entries including `NTV.exe` and `libmpv-2.dll`, and immediately restarts without a second click. On startup, `DesktopInstall.syncDisplayVersion` keeps the per-user Windows Add/Remove Programs `DisplayVersion` in sync when `InstallLocation` matches the running directory. When installed in a read-only directory where the user cannot write, `canInstall` is false and the update screen opens the release download URL in the browser.
- The Inno Setup 6 installer (`tools/windows/installer.iss`, bilingual EN/ZH with `tools/windows/ChineseSimplified.isl`) installs per-user into `%LOCALAPPDATA%\Programs\NTV` (`PrivilegesRequired=lowest`, zero UAC so `canInstall` stays true). Uninstalling runs `NTV.exe --nsh-unregister`, removes the entire install directory (including files added by later `.zip` auto-updates), updater leftovers, shortcuts, ARP entry, NTV-owned `.torrent` ProgID (`com.ntv.app.1`), path-guarded `stremio`/`magnet` schemes and `Run\com.ntv.app` (only when pointing to `{app}\NTV.exe`), and `%LOCALAPPDATA%\com.ntv.app` caches, then notifies Explorer (`SHChangeNotify`). Roaming user data (`%APPDATA%\com.ntv.app`) is removed by default via a pre-checked uninstall dialog option (uncheck interactively or pass `/KEEPDATA` for unattended uninstalls to preserve it); `%USERPROFILE%\Downloads\NTV` backup exports are never touched.
- Because `latest` skips drafts and prereleases, the rolling `mpv-windows` prerelease never interferes with desktop app updates.
- Development runs (`nsh run`) have no packaged `shellInfo().version`, so the update entry stays hidden in dev builds.

## Signing

### Android keystore

The Android release key is a PKCS12 keystore (RSA 4096, valid for 100 years, `CN=NTV`, alias `ntv`) with one password for the keystore and the key.

- **Never replace the key once a release is out.** Android only installs an update signed with the same key: with another key users would have to uninstall the app first and lose its data. The package name (`id` in `nsh.json`, `com.ntv.app`) is fixed for the same reason.
- **Keys never enter Git.** `keys/` and every `*.p12`, `*.jks`, `*.keystore`, and `*.secret` are ignored. Keep two backups outside the repository (an attachment in a password manager, an encrypted drive): a lost key means no more updates for the apps already installed.

### Windows desktop updater key (`latest.json.sig`)

To sign desktop update manifests with Ed25519 so packaged Windows builds reject any unsigned or tampered `latest.json`:

```sh
mkdir -p keys
nsh keygen keys/ntv-updater
```

1. Copy the single base64 line from `keys/ntv-updater.pub` into `nsh.json` under `"updater": { "github": "Ackites/NTV", "publicKey": "<base64>" }`.
2. Store the contents of `keys/ntv-updater.secret` as the `NSH_UPDATER_KEY` secret in the `release` environment (below), and keep offline backups of `keys/ntv-updater.secret`.
3. Once `updater.publicKey` is set in `nsh.json`, `tools/release-windows.mjs` requires `NSH_UPDATER_KEY` (or `--updater-key <file>` / `keys/ntv-updater.secret`) and emits `latest.json.sig` beside `latest.json`. Until `updater.publicKey` is set, `nsh/updater` still verifies HTTPS transport and the archive's SHA-256 against `latest.json` on GitHub Releases.

### The `release` environment (once per repository)

The workflow takes signing keys from the secrets of the `release` environment, which only the release build jobs can read. In the repository's settings:

1. **Environments → New environment** named `release`:
   - **Required reviewers**: yourself, so every release build waits for your approval;
   - **Deployment branches and tags**: selected ones only, the tag pattern `v*` and the branch `main` (for manual runs);
   - **Environment secrets**:
     - `ANDROID_KEYSTORE_BASE64`: the Android keystore in Base64: `base64 -w0 keys/ntv-release.p12` on Linux, `base64 -i keys/ntv-release.p12` on macOS, `[Convert]::ToBase64String([IO.File]::ReadAllBytes("keys/ntv-release.p12"))` in PowerShell;
     - `ANDROID_KEYSTORE_PASSWORD`: the Android keystore password (`keys/ntv-release.password`);
     - `NSH_UPDATER_KEY`: the Ed25519 secret key from `keys/ntv-updater.secret` (required once `updater.publicKey` is set in `nsh.json`).
   - **Environment variables**: `ANDROID_KEY_ALIAS`, only when the alias is not `ntv`.
2. **Rules → Rulesets → New tag ruleset** for `v*`: restrict creations, updates and deletions to the maintainers, so only they can start a release.
3. **Actions → General → Workflow permissions**: read repository contents (the `draft` job asks for write access itself).
4. **Advanced Security → Private vulnerability reporting**: enable it, since [SECURITY.md](../SECURITY.md) sends reports there.

### Keys of your own (forks)

A fork that publishes its own builds signs them with its own keys, gives the app its own package name, and updates the repository slug in `nsh.json` (`updater.github`) and `lib/app-update.ts` (`RELEASE`):

```sh
mkdir -p keys
keytool -genkeypair -storetype PKCS12 -keystore keys/ntv-release.p12 -alias ntv -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=<name>"
nsh keygen keys/ntv-updater
```

Then change `id` and `updater` in `nsh.json`, update `RELEASE` in `lib/app-update.ts`, and fill in the `release` environment as above.

## Release packages on your computer

### Android

`tools/release-android.mjs` is what the Android workflow job runs: it checks that the Rust dependencies are the versions of `Cargo.lock` ([development.md](development.md#the-apps-rust-lock); the workflow puts them in place before `nsh check`) before packaging and after, rebuilds the Java glue, uses the patched nsh runtime ([development.md](development.md#nsh-patches)), packages each ABI with the release key, generates the third-party notices again from the dependencies being built (`tools/licenses.mjs`, which needs the runner workspace `nsh check` writes), checks every signature and prints its certificate (a debug-signed APK fails) and that every APK carries the patched runtime, and writes the APKs, `update.json`, and `SHA256SUMS` to `build/`, which it empties first. The key is `keys/ntv-release.p12` and its password comes from `NSH_KEYSTORE_PASSWORD`, else `keys/ntv-release.password`.

```sh
node tools/release-android.mjs                         # all three ABIs
node tools/release-android.mjs --abi arm64-v8a         # only some
node tools/release-android.mjs --install               # also install the one of the connected device's ABI over the installed app
node tools/release-android.mjs --install --serial <id> # pick the device when adb has several (or set ANDROID_SERIAL)
```

Each ABI is packaged into `.nsh/release/<abi>`, deleted once its APK is taken out (also on a failure); the Rust build caches (`.nsh/rust-describe`, `.nsh/rust`, `target/`) stay for the next build.

A debug-signed app (`nsh package`, `nsh run`) and a release build cannot be installed over each other (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`): uninstall first with `adb uninstall com.ntv.app`, which deletes the app's data. Use debug builds day to day and release builds to check a release.

### Windows

`tools/release-windows.mjs` must run on Windows (native x86_64 host or `windows-latest` CI): it checks `Cargo.lock` before and after packaging, strictly audits the LGPL `libmpv-2.dll` via `tools/mpv-windows/audit.mjs` (GPL builds are rejected), regenerates third-party notices (`tools/licenses.mjs`), runs `nsh package --target windows`, copies `libmpv-2.dll` beside `NTV.exe`, deterministically packs `build/NTV-<version>-windows-x86_64.zip` with a single `NTV/` root directory (required by `nsh/updater`), compiles `tools/windows/installer.iss` with Inno Setup 6 (`ISCC.exe`) into `build/NTV-<version>-windows-x86_64-setup.exe`, writes `build/SHA256SUMS` covering both packages, and runs `nsh update-manifest` to write `build/latest.json` (plus `notes.zh.md` and `latest.json.sig` when signed).

```sh
node tools/mpv-windows/fetch.mjs                       # fetch audited LGPL libmpv-2.dll into .nsh/mpv-windows/
node tools/release-windows.mjs --installer             # build .zip + -setup.exe (requires Inno Setup 6 ISCC.exe) + latest.json + SHA256SUMS
node tools/release-windows.mjs --no-installer          # zip-only local build without Inno Setup 6
node tools/release-windows.mjs --mpv path/to/ntv-libmpv-windows-x86_64.zip  # use a specific local LGPL DLL or archive
```
