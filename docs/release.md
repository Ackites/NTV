# Release

Releases are built on GitHub Actions ([`.github/workflows/release.yml`](../.github/workflows/release.yml)): pushing a version tag builds one APK per ABI, signs each with the release key and drafts a GitHub release holding the APKs and their `SHA256SUMS`, with the notes of that version from [`CHANGELOG.md`](../CHANGELOG.md). The draft is published by hand after reading it over.

## Version numbers

In `nsh.json`:

- `version`: the version users see, three numbers (`1.2.0`);
- `build`: a whole number that grows with every release (Android's versionCode). Android refuses an update whose `build` is not higher than the installed one.

Before building, the workflow runs `node tools/check-release.mjs <tag>`: the tag has to be `v` followed by `version`, and `build` has to be above the previous release tag's.

## Releasing a version

1. Write the version's section in `CHANGELOG.md` (`## 1.2.0 - <date>`, English then Chinese, as 1.0.0 does): what changed, anything users have to know and the known limits. It becomes the release notes; without an entry GitHub generates them from the commits, grouped by the labels of the pull requests they came in through (`.github/release.yml`).
2. Raise `version` and `build` in `nsh.json`, commit and push with the changelog entry; wait for CI to pass on that commit.
3. Tag the commit and push the tag:

   ```sh
   git tag v1.2.0
   git push origin v1.2.0
   ```

4. Approve the run when the `release` environment asks for it (see below).
5. Open the draft under Releases: read its notes, install the APK of a device's ABI and go through the regression checklist in [testing.md](testing.md), then publish it. `gh release edit v1.2.0 --notes-file <file>` replaces the notes of a draft whose changelog entry needs a change.

| File | For |
|---|---|
| `NTV-<version>-arm64-v8a.apk` | Almost every phone and tablet |
| `NTV-<version>-armeabi-v7a.apk` | Old 32-bit phones |
| `NTV-<version>-x86_64.apk` | Emulators |
| `SHA256SUMS` | The checksums, for `sha256sum -c SHA256SUMS` |
| `update.json` | The manifest the installed app reads to find this release (below) |

Running the Release workflow by hand (Actions → Release → Run workflow) builds and signs the same way without drafting a release: the APKs stay with the run as an artifact, to try a build before tagging it.

## In-app updates

The installed app finds a new release through `update.json`, an asset of the release beside the APKs (`tools/update-manifest.mjs`, which `tools/release-android.mjs` runs after the APKs): the version, the build number, the release notes in English and Chinese (the two halves of the version's `CHANGELOG.md` entry, split at its `---`) and, per ABI, the APK's file name, SHA-256 and size.

- The app reads it from `releases/latest/download/update.json` and resolves each APK name against the same path, so the manifest carries no repository and a fork only changes `RELEASE` in `lib/app-update.ts`. `latest` skips drafts and prereleases, which is why **a draft release offers no update until it is published**.
- It needs no GitHub API call, so there is no rate limit and no token.
- It is not signed, and does not need to be: it is fetched over HTTPS from github.com, the APK is checked against the manifest's SHA-256 before it is installed, and Android refuses an APK that is not signed with the release key anyway. A tampered manifest can therefore only name a version that does not install, not get other code installed.
- Every release must raise `build`: the app offers an update only when the manifest's build is higher, and Android refuses to install one that is not (`tools/check-release.mjs` checks it against the previous release's).
- A release built for only some ABIs (`--abi`) describes only those, and a device of another ABI is told the release has no package for it.

## Signing

The release key is a PKCS12 keystore (RSA 4096, valid for 100 years, `CN=NTV`, alias `ntv`) with one password for the keystore and the key.

- **Never replace the key once a release is out.** Android only installs an update signed with the same key: with another key users would have to uninstall the app first and lose its data. The package name (`id` in `nsh.json`, `com.ntv.app`) is fixed for the same reason.
- **The key never enters Git.** `keys/` and every `*.p12`, `*.jks` and `*.keystore` are ignored. Keep two backups outside the repository (an attachment in a password manager, an encrypted drive): a lost key means no more updates for the apps already installed.

### The `release` environment (once per repository)

The workflow takes the key from the secrets of the `release` environment, which only the signing job can read. In the repository's settings:

1. **Environments → New environment** named `release`:
   - **Required reviewers**: yourself, so every signing run waits for your approval;
   - **Deployment branches and tags**: selected ones only, the tag pattern `v*` and the branch `main` (for manual runs);
   - **Environment secrets**:
     - `ANDROID_KEYSTORE_BASE64`: the keystore in Base64: `base64 -w0 keys/ntv-release.p12` on Linux, `base64 -i keys/ntv-release.p12` on macOS, `[Convert]::ToBase64String([IO.File]::ReadAllBytes("keys/ntv-release.p12"))` in PowerShell;
     - `ANDROID_KEYSTORE_PASSWORD`: the password (`keys/ntv-release.password`);
   - **Environment variables**: `ANDROID_KEY_ALIAS`, only when the alias is not `ntv`.
2. **Rules → Rulesets → New tag ruleset** for `v*`: restrict creations, updates and deletions to the maintainers, so only they can start a release.
3. **Actions → General → Workflow permissions**: read repository contents (the job that drafts the release asks for write access itself).
4. **Advanced Security → Private vulnerability reporting**: enable it, since [SECURITY.md](../SECURITY.md) sends reports there.

### A key of your own (forks)

A fork that publishes its own builds signs them with its own key and gives the app its own package name, so it installs beside the official app instead of clashing with it:

```sh
mkdir -p keys
keytool -genkeypair -storetype PKCS12 -keystore keys/ntv-release.p12 -alias ntv -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=<name>"
```

Then change `id` in `nsh.json` and fill in the `release` environment as above.

## Release packages on your computer

`tools/release-android.mjs` is what the workflow runs: it checks that the Rust dependencies are the versions of `Cargo.lock` ([development.md](development.md#the-apps-rust-lock); the workflow puts them in place before `nsh check`) before packaging and after, rebuilds the Java glue, uses the patched nsh runtime ([development.md](development.md#nsh-patches)), packages each ABI with the release key, generates the third-party notices again from the dependencies being built (`tools/licenses.mjs`, which needs the runner workspace `nsh check` writes), checks every signature and prints its certificate (a debug-signed APK fails) and that every APK carries the patched runtime, and writes the APKs and `SHA256SUMS` to `build/`, which it empties first. The key is `keys/ntv-release.p12` and its password comes from `NSH_KEYSTORE_PASSWORD`, else `keys/ntv-release.password`.

```sh
node tools/release-android.mjs                         # all three ABIs
node tools/release-android.mjs --abi arm64-v8a         # only some
node tools/release-android.mjs --install               # also install the one of the connected device's ABI over the installed app
node tools/release-android.mjs --install --serial <id> # pick the device when adb has several (or set ANDROID_SERIAL)
```

Each ABI is packaged into `.nsh/release/<abi>`, deleted once its APK is taken out (also on a failure); the Rust build caches (`.nsh/rust-describe`, `.nsh/rust`, `target/`) stay for the next build.

A debug-signed app (`nsh package`, `nsh run`) and a release build cannot be installed over each other (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`): uninstall first with `adb uninstall com.ntv.app`, which deletes the app's data. Use debug builds day to day and release builds to check a release.
