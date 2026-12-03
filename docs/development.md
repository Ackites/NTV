# Development

## Environment

Windows, macOS and Linux all work and run the same commands. The commands in these docs are written for a POSIX shell (bash or zsh; Git Bash on Windows); where PowerShell differs it is noted.

| Tool | Version | Notes |
|---|---|---|
| nsh | 0.8.0 exactly | The CLI, its Android runtime and the nsh crates go together (below) |
| Rust | Pinned in `rust-toolchain.toml` | Install [rustup](https://rustup.rs): the first cargo command in the repository installs the toolchain with rustfmt, clippy and the three Android targets |
| Android SDK | `platforms;android-36`, `build-tools;36.0.0`, `platform-tools`, `ndk;27.1.12297006` | `ANDROID_HOME` pointing at the SDK (Android Studio's default place is found without it); the NDK is the one the release builds use |
| JDK | 17 | `JAVA_HOME`, or `java` and `javac` on the PATH: builds the player's Java glue and signs |
| libclang | | For QuickJS's bindgen (nsh's UI runtime and the plugin runtime share this QuickJS and there are no pregenerated bindings for the Android targets). Linux: `libclang-dev` (Debian, Ubuntu) or `clang-devel` (Fedora); macOS: Xcode's command line tools; Windows: LLVM (`winget install LLVM.LLVM`), with `LIBCLANG_PATH` set to its `bin` when bindgen does not find it |
| Node | 22 or newer | Runs `tools/*.mjs` and the Java build scripts, with no npm packages |
| nsh-maven | | Only when changing Android dependencies: `cargo install nsh-maven` |
| make, bash, CMake | | Only when rebuilding the FFmpeg audio decoding extension, on Linux or macOS (WSL on Windows), with the SDK's `cmake;3.22.1` |

Installing nsh 0.8.0 and its Android runtime (on Linux the prebuilt CLI needs glibc 2.39, that is Ubuntu 24.04 or newer):

```sh
curl -fsSL https://nsh.dev/install.sh | NSH_VERSION=v0.8.0 sh                          # macOS, Linux
# PowerShell on Windows: $env:NSH_VERSION = 'v0.8.0'; irm https://nsh.dev/install.ps1 | iex; Remove-Item Env:NSH_VERSION
nsh component add android
```

## Common commands

```sh
nsh check                               # cargo check + tsc, the types exported to TSX are generated in .nsh/types
nsh build                               # build the JS bundle: reports what tsc cannot see (unknown class names, bare text inside a View)
nsh test                                # cargo test of the app's crates + the *.test.tsx headless tests
node tools/check-plugins.mjs            # type-check the built-in plugins and the Quark example against plugin-sdk/ntv-plugin.d.ts
node tools/locales.mjs                  # after editing locales/: check the translations and regenerate lib/i18n-keys.ts
cargo run --manifest-path ext/ntv-native/Cargo.toml --features cli --bin ntv-plugin -- <plugin.js> <call> [args...]   # run a plugin on the computer (docs/plugins/debugging.md)
nsh package --target android --run      # debug-signed package, install, launch
```

CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs all of these on every push and pull request, plus `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` in each crate, the SMB crate's tests, `build-glue.mjs --check` and the two desktop JVM test runners; a pull request should pass them before review.

`nsh check` and `nsh build` complement each other and both must pass. `.nsh/` is a generated directory that can be deleted and rebuilt at any time.

## nsh versions

The CLI, the host and the crates must be the same version:

- In `ext/*/Cargo.toml`, `nsh-core` and `nsh-platform-android` are pinned exactly with `=0.8.0`;
- The `rquickjs` (that is, `quickjs-jit`) the plugin runtime of `ext/ntv-native` uses must be **exactly the same version** as the one nsh's `nsh-js` depends on (0.8.0 takes `=0.14.2`, as 0.7.2 did): with matching versions the build graph contains one QuickJS; otherwise two copies of the C library get linked. When upgrading, look up the `quickjs-jit` version in `~/.cargo/registry/src/*/nsh-js-<version>/Cargo.toml` and change it along;
- CI installs the CLI from `.github/actions/setup-nsh` (its version and the archive's SHA-256), and `rust-toolchain.toml` pins Rust (at least the version nsh-core's `rust-version` asks for): both move with nsh;
- To upgrade, install the new CLI first (`nsh update stable`, or the install script with `NSH_VERSION`), then change these versions together, run `cargo update` and go through the checks, the tests (including `cargo test --release bench -- --ignored --nocapture` to compare the plugin runtime timings) and the on-device regression (see testing.md).
- `#[native_components]` in the 0.6.x releases does not support `android`, hence the 0.7.0 minimum.

## nsh patches

The Java part of nsh's Android runtime is a precompiled `classes.dex` in `runtime/android/{release,dev}` of nsh's installation (beside its `bin/`). Fixes that cannot wait for an upstream release live in `tools/nsh-patches/` (diffs written against the nsh repository paths, each starting with a note for upstream) and are applied by `tools/nsh-runtime.mjs`:

- It takes the Java sources of the same `nsh-platform-android` version from the cargo cache (the same sources the precompiled `classes.dex` was built from: for 0.8.0 every class, method and field the sources declare was compared, 3566 in all with the compilers' own lambda classes left out, and they are identical), applies the patches, compiles them with `javac` + `d8` (min-api 26) into `classes.dex` and copies `libnsh.so` unchanged. A patch must not change class names or method signatures called over JNI.
- It writes `.nsh/nsh-runtime` and the build sets `NSH_RUNTIME` to it: `NSH_RUNTIME=$(node tools/nsh-runtime.mjs) nsh package ...` (PowerShell: `$env:NSH_RUNTIME = node tools/nsh-runtime.mjs`). `tools/release-android.mjs` already does this; set it for your own debug builds too, otherwise a build packages whichever runtime nsh copied last (the stock one in a fresh checkout). When the nsh version and the patches are unchanged the previous result is reused.
- nsh keeps its own copy of the runtime's `classes.dex` in `.nsh/rust/android-<profile>/` and replaces it only with a newer file (seen on 0.7.2), so a reused result could lose to a newer stock copy and the packages would silently go without the patches: the script dates the result's `classes.dex` anew on every call, and `tools/release-android.mjs` checks that every APK's `classes.dex` is the patched one, byte for byte. To compare with the stock runtime, set `NSH_RUNTIME` to a fresh copy of nsh's `runtime` directory (the copy is dated now).
- When upgrading nsh the script applies the patches to the new sources and fails if one no longer applies: if upstream already fixed it, delete that patch, otherwise redo it against the new sources. Once all patches are gone, delete `tools/nsh-runtime.mjs` and the lines setting `NSH_RUNTIME` in the build script.
- The existing patches: `0001-box-backdrop-only-on-screen.patch`: controls whose shader reads the backdrop (`sample_backdrop`, as in the Liquid Glass theme) grabbed a picture every frame even off screen (`Box.takePictures`), so the glass play button on every landscape card on home kept computing after scrolling away; it now only takes one while visible, like frosted glass (`Backdrop`).
- `0002-backdrop-off-ui-thread-half-resolution.patch`: a visible control used to wait synchronously on the UI thread for the backdrop to be drawn and read back (`Pictures.take`'s `setWaitForPresent(true)`), waiting for the render thread and the GPU every frame; the backdrop is now drawn on the render thread (`Pictures.takeLater`) and handed to libnsh by an `ImageReader` callback, usually before the next frame renders the shader (of 150 to 230 grabs per second on a phone only 2 to 7 hit a previous one that was not finished). It is also taken at half the control's resolution (no less than one pixel per point) with shaders sampling linearly in normalized coordinates, so only a quarter of the pixels are read back and uploaded.
- `0003-backdrop-after-window-sync.patch`: the `HardwareRenderer` that grabs the backdrop also draws the backdrop views' render nodes, and whoever syncs the nodes first takes its changes; it used to grab before the window's frame, so the window side saw no changes and marked no dirty region, and when the screen only partially redraws (EGL partial update on Adreno and others) things that only move there (the search page spinner) froze. It now grabs after this frame is handed to the render thread (`post`).
- `0004-response-bodies-at-most-64-mib.patch`: `fetch` hands every chunk of a body to the core, which keeps it whole until the request ends when a Rust task made it (every plugin request), and the image loader reads an image whole; neither had a limit, so a huge or endless response (a URL a plugin requests, a poster a resource site names) grew the app until the system killed it: on MuMu one plugin request to an endless body took in 1.7 GB in the 15 seconds before its timeout and the native heap passed 1 GB. A body past 64 MiB now fails the request, at once when its Content-Length declares it (HEAD, 204 and 304 answers excepted) and otherwise once that much has arrived: a fetch fails with "the response body is larger than 64 MiB" (after "Network error:" for a plugin), an image does not load. Checked on a device as testing.md "Response size limit" describes.

## The player (Java glue and Android dependencies)

- **nsh does not compile Java when packaging.** After changing `ext/ntv-player/android/java/` or `android/AndroidManifest.xml` run `node ext/ntv-player/android/build-glue.mjs` and commit the generated `android/glue/ntv-player-glue.aar`; otherwise the installed app still runs the old code. The release script runs it first automatically. The script writes the AAR itself (uncompressed, entries sorted, fixed dates), so the same sources and the same JDK 17 give the same bytes on every host: CI runs it with `--check` and fails when the committed AAR does not match the sources.
- The glue is packaged as an AAR rather than a jar: nsh merges the `<service>`, `<provider>` and permission entries of an AAR manifest into the app manifest (the download foreground service, startup initialization); `${applicationId}` may be used in that manifest. `nsh.json` itself can only configure permissions.
- Media3 and other AARs/JARs live in `ext/ntv-player/android/maven/`, are maintained by nsh-maven and are listed in `Cargo.toml` under `[package.metadata.nsh.android] libraries`; the first two entries are this crate's own glue and FFmpeg extension (`nsh-maven add` deletes the comment above the library list, so put it back, and check that these two entries are still there). Added directly are `media3-exoplayer`, `media3-exoplayer-hls`, `media3-exoplayer-dash`, `media3-datasource-okhttp` (HTTP goes through OkHttp, see architecture.md), `media3-ui` (only its `SubtitleView` to draw subtitles) and `io.github.peerless2012:ass-media` (libass, to draw ASS subtitles; MIT), the rest are their dependencies. The ass-media version must match the Media3 version (0.6.0-beta01 for 1.11.1, the stable 0.5.1 for 1.8.0), so change it together when upgrading Media3.
- After changing `ext/ntv-smb` run `cargo test` in its directory (set `NTV_SMB_TEST` and the other environment variables when a share you can log in to is available, see testing.md); it is not an nsh module, only a path dependency of ntv-native and ntv-player. The same goes for `ext/ntv-i18n` (the Rust crates' texts).
- After changing `android/java/com/ntv/player/disc/`, `Texts.java` or `ByteRange.java` run `node ext/ntv-player/android/test-disc.mjs` (it only compiles the few classes that do not depend on Android or Media3: M2TS, UDF, format detection, the texts, the casting proxy's Range headers); `transfer/` likewise with `test-transfer.mjs`.
- The scripts use only Node's built-in modules (Node 22 or newer); the shared helpers (finding the JDK, the Android SDK and nsh, the deterministic ZIP writer) are in `tools/lib/` and the AAR helpers in `android/aar.mjs`.
- **The FFmpeg audio decoding extension** (`android/ffmpeg/media3-decoder-ffmpeg-<Media3 version>.aar`): Media3's `decoder_ffmpeg` module plus FFmpeg, generated by `node ext/ntv-player/android/ffmpeg/build.mjs` on Linux or macOS (on Windows use WSL, or start the *FFmpeg extension* GitHub workflow by hand and take the AAR from its artifacts) and committed (about 3 minutes; the sources are cached in `.nsh/ffmpeg`). Google does not publish this module and Jellyfin's prebuilt package is GPL-3.0 and behind, so it is built here: the version is pinned to the app's Media3 (the script's `MEDIA3_VERSION`, which fails when it does not match `android/maven`) and FFmpeg is pinned at `n6.0.1` (Media3 recommends 6.0) with only audio decoders enabled (listed in the script, all LGPL-2.1, no `--enable-gpl`). FFmpeg's configure / make run in `build-ffmpeg.sh` with the NDK's `<target><api>-clang`, the JNI wrapper is built with the SDK's CMake + NDK (Media3's unmodified `CMakeLists.txt`, 16 KB page alignment) and the Java classes with javac (they need `checker-qual`'s nullability annotations at compile time, downloaded by version and SHA-256 and not packaged into the AAR). The AAR contains `arm64-v8a`, `armeabi-v7a` and `x86_64` (nsh requires the libraries to cover every ABI in the package), about 1.4 MB each. **When upgrading Media3, change `MEDIA3_VERSION` and the file name in `Cargo.toml`, rebuild and verify on a device** (testing.md "audio decoding"). `libffmpegJNI.so` statically links FFmpeg (LGPL-2.1): when distributing, include FFmpeg's license notice and provide the FFmpeg sources and what is needed to relink (Media3's JNI sources and this repository's build scripts).
- Media3 1.11.1 requires compileSdk ≥ 36, hence `android.targetSdk` 36 in `nsh.json`.
- Resource site APIs and CDNs are mostly plain http, so `android.usesCleartextTraffic` is enabled.

## Third-party notices

- `THIRD_PARTY_NOTICES.md` (the list) and `assets/licenses.json` (the list with every license text, shown under "Mine → About → Open source licenses") are generated by `node tools/licenses.mjs` from what the app ships: the Rust crates of the Android runner workspace nsh writes in `.nsh/rust` (so after `nsh check`), the Maven artifacts of `android/maven/maven.json`, and the native libraries (FFmpeg, libass and what it links, libc++, the Rust standard library) listed in the script.
- Run it and commit both files after changing dependencies; the release build runs it again, so an APK always lists what it was built from (nsh resolves the runner workspace's lock file itself, so the list can drift slightly between machines).
- A Maven group the script does not know stops it: check the library's license and add the group to `MAVEN`. A crate without license files gets the standard text of its license from `tools/licenses/spdx-*.txt` (SPDX license-list-data v3.29.0); the native libraries' upstream license files are kept beside them, as are the own texts of Maven groups whose standard text would leave the copyright holder blank (checker-qual, ass-kt: the fourth column of `MAVEN`).

## Plugins

- How plugins are written, the conventions and examples are in [plugins/README.md](plugins/README.md).
- Built-in script plugins live in `ext/ntv-native/plugins/` (`douban.js`, `tmdb.js`, `liquid-glass.js`, `maccms.js`) and are compiled into the app by `include_str!` in `application/builtins.rs`; add a new built-in to `SCRIPTS` there and add tests (see `application/catalog/tests.rs` and `application/source/maccms_tests.rs`).
- The ids of built-in plugins cannot be taken by a subscribed plugin; when changing a built-in plugin, increase its `@version` too (subscription decisions and re-applying the theme both look at it).
- The tests of the built-in plugins (`ext/ntv-native/plugins/`) are in `application/catalog/`, `application/source/` and `builtins.rs`; the only example plugin, `plugin-sdk/examples/quark.js`, is tested by `application/doc_examples.rs`. When a host capability or a convention changes, the built-in plugins, the example and the docs change together.
- When the host gains a capability or a convention changes: changing the `@api` version needs care (`@api` must match the app and old plugins are refused at install); adding only optional capabilities does not change the version.

## Theme and icon

- Colors live only in `theme.json` (the `light` / `dark` palettes with the same color values, dark only; extra tokens: `highlight` (the only accent color), `success`, `warning`, `scrim`, `scrim-foreground`, `glass`, `glass-border`, `glass-active` (the selected block on glass), `player`, and the `tile-*` gradients of the category tiles), in the `#rrggbb` / `#rrggbbaa` format. Theme plugins override colors on top of it (`lib/theme.ts`); when adding a token update the token table in [plugins/theme.md](plugins/theme.md) as well.
- The app icon is an Android adaptive icon (a green gradient background with a white rounded play button whose lower left corner is turned up, over a fanned stack of green cards). The SVG is redrawn pixel by pixel from the design: coordinates inside a group are design pixels (1254px, the rounded square about 945px on a side) scaled to the middle 72dp the launcher shows. The design sources are the three SVGs under `assets/icon/` (a 108×108dp canvas with the body inside the central 33dp safe circle): `foreground.svg`, `background.svg` and `monochrome.svg` (the Android 13+ themed icon, which only takes the alpha). After changing an SVG run `node tools/gen-icon.mjs`: it renders each to a 864×864 PNG of the same name with a headless Chromium based browser, Edge or Chrome (the three `nsh.json` references), generates the launch logo `assets/launch/logo@3x.png` (288×288, the rounded square icon shown by the app's startup overlay `ui/launch-cover.tsx`; the system splash screen is only a background color, so changing that color means changing `android.launchScreen.background` in `nsh.json` and `background` in `theme.json` together) and writes a composite preview to `.nsh/icon-preview.png`; when none is found, point the `NTV_BROWSER` environment variable at one. The icon's colors are independent of the app theme and do not read `theme.json`.

## Conventions

- Every crate in `"rust"` needs `#[native_module]`; `ntv-player` only registers native components and exports an empty UI set.
- Pages only import controls from `ui/`; a new control is implemented in `ui/` first and added to `pages/UiGallery.tsx` ("Mine → Component showcase", which only exists in development builds such as `nsh run` and `nsh dev`, not in release packages). Controls that float over the picture use `GlassBackdrop` for the glass behind them and never write their own blur and base color (a theme plugin must be able to change it).
- **Tablet adaptation**: margins, readable width, the wide-layout check and grid columns come only from `ui/layout.ts` (`GUTTER_X`, `READABLE`, `wideLayout()`, `posterColumns` and so on, see [architecture.md](architecture.md#ui)), never a device check or a hardcoded `px-4` in a page; the body of list and form pages uses `PageBody`.
- **Navigation**: pages only use `nav.push / pop / replace` (`nav.ts`) and never touch `rootStack` / `paneStack` directly; when adding a page under "Mine", add its route name to `PANE_ROUTE_NAMES` in `nav.ts` (for a left-pane entry also add it to `SIDEBAR_ROUTES` and `pages/mine/entries.ts`) and wire the page up in `pages/routes.tsx`. The outermost element of a page must be `Page` (`NavStack` requires the outermost element rendered for each route to be a `NavPage`).
- **Keyboard and taps**: scroll views containing an input field, or on the same screen as one, set `keyboardShouldPersistTaps={TAP_THROUGH}` (`ui/keyboard.ts`; `PageBody`, `Panel` and the poster grid already do). nsh's default `"never"` makes the first tap only dismiss the keyboard while it is up, so saving a form takes two taps. `Button` and `Pressable` dismiss the keyboard on press.
- **No explanatory text on pages**: no captions under a group, no hints under an input, no guidance in empty states, no feature description paragraphs. The UI explains itself through titles, icons, badges and control states (disabled and so on) and only shows information and status (version, count, error reason, "in use"). That is why `ListSection` has no footer and `Field` has no hint.
- Storage keys carry a version (e.g. `ntv.history.v3`, all keys are in [architecture.md](architecture.md#plugin-state-store)); when the structure changes a new key is used, the old one is no longer read, corrupt data falls back to the default and no migration is done.
- Identifiers are English, test function names included: Rust tests are `snake_case` sentences of the behavior checked (`refused_login_fails_without_going_online`), Java tests are `testCamelCase` (the runners pick methods by the `test` prefix).
- **Every text a user reads** (titles, labels, captions, screen reader labels, errors) comes from `locales/` with its English and Simplified Chinese, read with `t()` where it is shown ([architecture.md](architecture.md#languages)); run `node tools/locales.mjs` after editing `locales/`, which regenerates `lib/i18n-keys.ts` and checks both texts are there.
- Commit messages are English with the prefixes `feat:` / `fix:` / `refactor:` / `perf:` / `test:` / `style:` / `chore:` / `docs:`.
