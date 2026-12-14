<p align="center">
  <img src="docs/images/banner.png" alt="NTV" width="860">
</p>

<p align="center">
  <a href="https://github.com/Ackites/NTV/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/Ackites/NTV?style=flat-square&color=03a767"></a>
  <a href="https://github.com/Ackites/NTV/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Ackites/NTV/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square"></a>
  <img alt="Android 8.0+" src="https://img.shields.io/badge/Android-8.0%2B-3ddc84?style=flat-square&logo=android&logoColor=white">
  <img alt="Windows 10+" src="https://img.shields.io/badge/Windows-10%2B-0078d4?style=flat-square&logo=windows&logoColor=white">
  <img alt="nsh 0.9.0" src="https://img.shields.io/badge/nsh-0.9.0-5ee37e?style=flat-square">
</p>

<p align="center">
  English · <a href="README.zh-CN.md">中文</a>
</p>

A video-on-demand aggregator for Android phones and tablets. The app itself is a **minimal framework** (navigation, the player, playback history and favorites, its own design system, the plugin runtime) and **the media library, playback sources, web play page resolution and UI themes are all provided by plugins**: the built-in Douban and TMDB (media library), Apple CMS, WebDAV and SMB shares (playback sources) and Liquid Glass (theme) are scripts just like third-party ones, and third-party plugins or plugin repositories can be subscribed by URL (or a script can be pasted directly) without changing the app.

Built on [Native Shell (NSH)](https://github.com/longbridge/nsh) **0.9.0 stable** in TSX + nshm (mixed) mode: the UI in TSX, the plugin runtime and the player in Rust nshm. Plugins are JavaScript files executed in a QuickJS sandbox (the same engine nsh runs the UI with).

## Download

Packages are on the [Releases](../../releases) page, with combined checksums in `SHA256SUMS`:

- **Android** (8.0+): `arm64-v8a` fits almost every phone and tablet, `armeabi-v7a` old 32-bit phones, and `x86_64` emulators.
- **Windows** (Windows 10 1809+, 64-bit): per-user installer `NTV-<version>-windows-x86_64-setup.exe` (zero UAC, Start Menu / optional Desktop shortcut, clean uninstall) or portable archive `NTV-<version>-windows-x86_64.zip` (extract and run `NTV\NTV.exe`); both bundle LGPL `libmpv-2.dll` and support 1-click in-app auto-update and restart via `nsh/updater`.

## Screens

<p align="center">
  <img src="docs/images/showcase.png" alt="Home, media detail, player, plugins" width="900">
</p>

Media information from [Douban](https://movie.douban.com); the clip playing is [Sintel](https://durian.blender.org) (CC BY 3.0, Blender Foundation).

## Highlights

| | |
|---|---|
| **Plugins for everything** | The media library, playback sources, web page resolution and themes are plugins; subscribe by URL or paste a script, and a plugin repository offers several at once. Six are built in |
| **Plays what players usually refuse** | Unified LGPL `libmpv` engine (full FFmpeg + `dav1d` software decoding with hardware-first auto fallback and a manual software-decode toggle): 22 video containers, Blu-ray discs (M2TS, BDMV, `.mpls` multi-clip ISOs) & unencrypted DVD discs (`VIDEO_TS`, UDF / ISO-9660 ISOs), HDR10 / HLG / Dolby Vision through a SurfaceView, TrueHD / DTS-HD / E-AC-3 / RealAudio / WMA audio, built-in `libass` & PGS / VobSub / DVB plus 9 external subtitle formats with CJK charset auto-detection |
| **Your own storage** | WebDAV directories and SMB shares (pure Rust, read straight over JNI) as playback sources: several NAS boxes and accounts at once, with subtitles paired automatically |
| **One library out of everything** | Scans the directories of cloud drives, WebDAV and SMB, scrapes posters and facts by title and assembles one poster wall; a wrong match is corrected by long press |
| **Downloads and casting** | Resumable background downloads (ads stripped too) and DLNA casting that keeps the position, the episode order and the history, both working with the screen off |
| **No ads in the stream** | Ads a resource site inserts into an HLS playlist are recognized by directory, host, name pattern, numbering, frame rate fingerprint and SCTE-35 markers, and removed before playback and before casting |
| **Phone and tablet** | Tabs on phones; on tablets a full-screen home with a floating glass search field and an iPad-settings-style two-pane "Mine". Rotating at any time loses no state |
| **Two languages** | English and Simplified Chinese, the system's by default; plugins follow with `@name:en` and `i18n.pick`. Film information follows the language with TMDB (Douban's API is Chinese only) |

The full feature list is in [docs/features.md](docs/features.md).

**Writing a plugin**: see [docs/plugins/README.md](docs/plugins/README.md). For larger plugins the [plugin SDK](docs/plugins/sdk.md) (`ntvp`, in [plugin-sdk/](plugin-sdk/)) writes them in TypeScript across several files and bundles, checks and tests them in the real sandbox.

## Disclaimer

NTV is a player and a plugin framework: it ships no video and points to no source of video. What it plays comes from the plugins and playback sources the user adds; the built-in ones read public film information (Douban, TMDB) or reach servers whose addresses the user enters (WebDAV, SMB, Apple CMS APIs). Users are responsible for having the right to access what they play; do not use NTV to infringe anyone's rights.

## Quick start

Windows, macOS and Linux work alike; the whole environment (Rust, MSVC tools on Windows, Android SDK + JDK 17 for Android, Node 22+) is described in [docs/development.md](docs/development.md).

```sh
curl -fsSL https://nsh.dev/install.sh | NSH_VERSION=v0.9.0 sh   # nsh 0.9.0 on macOS and Linux (Windows: docs/development.md)
nsh component add android                                       # its Android runtime (when targeting Android)

node tools/rust-lock.mjs                 # pin .nsh/ build workspaces to Cargo.lock
nsh check                                # type check (cargo check + tsc)
nsh test                                 # cargo test + headless UI tests
nsh package --target android --run       # Android: debug-signed package, launched on device or emulator

# Windows desktop (on Windows):
node tools/mpv-windows/fetch.mjs         # fetch audited LGPL libmpv-2.dll into .nsh/mpv-windows/
nsh run                                  # launch desktop dev host with hot reload
```

Release packages (signed Android APKs and Windows x86_64 installer + portable archive + update manifests) are built by GitHub Actions ([docs/release.md](docs/release.md)).

## Layout

```
NTV/
├── README.md / README.zh-CN.md # this documentation in English / Chinese
├── nsh.json / nsh.lock      # app configuration (package com.ntv.app, icon, rust crates, Android options)
├── Cargo.lock               # the version of every Rust dependency the app ships (tools/rust-lock.mjs puts it in nsh's build workspace)
├── theme.json               # theme tokens (a dark and a light palette plus radii; shadcn cssVars format), which theme plugins override
├── App.tsx                  # entry: the root navigation stack and the startup overlay
├── tests/                   # headless flow tests: one file per feature (phone form) and tablet.test.tsx (tablet form), shared fixtures in fixtures.ts
├── nav.ts                   # navigation: the root stack, the tablet "Mine" right pane's stack, the nav dispatching by route and the route types
├── pages/                   # pages: routes (route to page), Main (three Tabs on phones / main/TabletHome on tablets), Home, Search, Mine, Settings (the tablet "Mine" panes),
│                            #        mine/entries (the "Mine" entry list), MediaList, MediaDetail, Match, Player, History, Favorites, Downloads, DownloadDetail,
│                            #        Plugins, PluginDetail, PluginAdd, PluginIndex, Catalogs, Themes, Resolvers, Sources, SourceAdd, SourceEdit, About, AppUpdate, Licenses
├── components/              # components that know business data: media cards and poster grids, home and detail sections (sections/), the detail playback area, player controls, playback source result groups, config item forms, VideoPlayer
├── ui/                      # the app's own design system: buttons, icons, inputs, the tab bar, the glass material; pages take controls only from here
├── store/                   # persisted state: plugin subscriptions and config items, playback source instances, home source, theme, plugin repositories, bindings, history, favorites
├── lib/                     # logic that is not persisted (only runtime state such as caches and counters): plugin download / install / repositories, playability and web resolution, playback source matching and aggregated search, applying themes, title parsing and matching scores, paging, image loading, playback error messages
├── assets/                  # Android adaptive icon (SVGs + PNGs), Windows 1024×1024 icon, splash screen
├── tools/                   # Node scripts (any OS): Android & Windows release, Windows LGPL libmpv build/audit/fetch, third-party notices, patched Android runtime, Rust lock sync, locale & plugin checks
├── .github/                 # CI (Linux + Windows), multi-platform release, and LGPL libmpv (Android AAR + Windows DLL) workflows
├── rust-toolchain.toml      # the Rust toolchain, the same on every machine and in CI
├── LICENSE                  # Apache License 2.0
├── CHANGELOG.md             # the release notes of each version, which the release workflow puts into the GitHub release
├── THIRD_PARTY_NOTICES.md   # the third-party components the app ships and their licenses (generated by tools/licenses.mjs)
├── plugin-sdk/              # what plugin authors use: the SDK (ntvp: scaffolding, TypeScript bundling, checks, tests in the real sandbox, a dev server), the type definitions (ntv-plugin.d.ts) and the example plugin (examples/quark/src/index.js)
├── docs/                    # features, architecture, parallel ranged transfer, development, testing and release docs; plugins/ is the plugin development guide, images/ the README artwork (logo, banners, screenshots)
├── docs_zh/                 # the same documentation in Chinese
└── ext/
    ├── ntv-i18n/            # the Rust crates' texts in the language the app shows (the language setting and a locales/ reader)
    ├── ntv-smb/             # the SMB client (pure Rust smb2): the connection pool shared by plugin directory listings and player file reads
    ├── ntv-native/          # the plugin runtime nshm: manifests, extension points, the QuickJS sandbox and host capabilities; plugins/ holds the built-in plugins (Douban, TMDB, Liquid Glass, Apple CMS, WebDAV, SMB)
    └── ntv-player/          # the player nshm: the Android native component `ntv.player` (unified LGPL libmpv engine in src/mpv/ and android/mpv/, Media3 retained for offline downloads, cache and DataSource plumbing), ad stripping, background playback (media session and foreground service), offline downloads, casting (DLNA and the proxy), the parallel ranged transfer (transfer/)
```

## Documentation

- [docs/features.md](docs/features.md): every feature, and how far each data source follows the app's language
- [docs/plugins/](docs/plugins/README.md): **the plugin development guide**: manifest, host capabilities, the four extension points (media library / playback source / web resolver / theme), publishing and plugin repositories, debugging and testing, example plugins
- [docs/transfer.md](docs/transfer.md): the parallel ranged transfer (several connections at once for a cloud drive that throttles per connection, renewing an expired direct link automatically)
- [docs/architecture.md](docs/architecture.md): the layering of the framework and the plugin runtime, the data flow, the native component protocol, key design decisions
- [docs/development.md](docs/development.md): environment, commands, upgrading nsh, changing Java / Android dependencies, changing the icon, refreshing the README artwork
- [docs/testing.md](docs/testing.md): headless tests, on-device verification and the regression checklist
- [docs/release.md](docs/release.md): version numbers, releasing through GitHub Actions, signing
- [CONTRIBUTING.md](CONTRIBUTING.md): setting up, the checks a pull request passes, the conventions, translations
- [SECURITY.md](SECURITY.md): reporting a vulnerability privately

Chinese versions of all of the above are in [docs_zh/](docs_zh/), and this README's Chinese version is [README.zh-CN.md](README.zh-CN.md).

## License

[Apache License 2.0](LICENSE). The third-party components the app ships and their licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
