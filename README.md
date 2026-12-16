<p align="center">
  <img src="docs/images/banner.png" alt="NTV" width="860">
</p>

<p align="center">
  <a href="https://github.com/Ackites/NTV/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/Ackites/NTV?style=flat-square&color=03a767"></a>
  <a href="https://github.com/Ackites/NTV/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Ackites/NTV/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square"></a>
  <img alt="Android 8.0+" src="https://img.shields.io/badge/Android-8.0%2B-3ddc84?style=flat-square&logo=android&logoColor=white">
  <img alt="Android TV" src="https://img.shields.io/badge/Android_TV-Leanback-0f9d58?style=flat-square&logo=android&logoColor=white">
  <img alt="Windows 10+" src="https://img.shields.io/badge/Windows-10%2B-0078d4?style=flat-square&logo=windows&logoColor=white">
  <img alt="nsh 0.9.0" src="https://img.shields.io/badge/nsh-0.9.0-5ee37e?style=flat-square">
</p>

<p align="center">
  English · <a href="README.zh-CN.md">中文</a>
</p>

A cross-platform media player and video-on-demand aggregator for **Android phones, tablets, Android TV / set-top boxes, and Windows desktop**. The app itself is a **minimal framework** (adaptive shells, the player, playback history and favorites, its own design system, the plugin runtime) and **the media library, playback sources, web play page resolution and UI themes are all provided by plugins**: the built-in Douban and TMDB (media library), Apple CMS, WebDAV and SMB shares (playback sources) and Liquid Glass (theme) are scripts just like third-party ones, alongside Stremio v3 addons and direct BitTorrent / link playback — subscribe by URL or paste a script without changing the app.

Built on [Native Shell (NSH)](https://github.com/longbridge/nsh) **0.9.0 stable** in TSX + nshm (mixed) mode: the UI in TSX, the plugin runtime, SMB client, BitTorrent engine and unified LGPL `libmpv` player in Rust nshm. Plugins are JavaScript files executed in a QuickJS sandbox (the same engine nsh runs the UI with).

## Download

Packages are on the [Releases](../../releases) page, with combined checksums in `SHA256SUMS`:

- **Android & Android TV** (8.0+): one APK adapts to phones, tablets, and Android TV / boxes (ships a `LEANBACK_LAUNCHER` entry with TV banner, D-pad 10-foot UI, and a manual **TV Mode** switch under Settings → Theme). `arm64-v8a` fits almost every modern phone, tablet and TV box, `armeabi-v7a` legacy 32-bit devices, and `x86_64` emulators.
- **Windows** (Windows 10 1809+, 64-bit): per-user installer `NTV-<version>-windows-x86_64-setup.exe` (zero UAC, Start Menu / optional Desktop shortcut, clean uninstall) or portable archive `NTV-<version>-windows-x86_64.zip` (extract and run `NTV\NTV.exe`); both bundle audited LGPL `libmpv-2.dll` and support 1-click in-app auto-update and restart via `nsh/updater`.

## Screens

### Windows Desktop

<p align="center">
  <img src="docs/images/showcase-desktop.png" alt="Windows Desktop: Home, media detail, player with chapters and audio passthrough, settings and plugins" width="900">
</p>

### Android

<p align="center">
  <img src="docs/images/showcase.png" alt="Android: Home, media detail, player, plugins" width="900">
</p>

Media information from [Douban](https://movie.douban.com); the clip playing is [Sintel](https://durian.blender.org) (CC BY 3.0, Blender Foundation).

## Highlights

| | |
|---|---|
| **Plugins & Stremio** | The media library, playback sources, web page resolution and themes are plugins; subscribe by URL, plugin repository or paste a script (6 built in), plus native Stremio v3 addons (catalog, meta, stream, subtitle, and WebView configuration) |
| **Unified `libmpv` & HDMI passthrough** | Cross-platform LGPL `libmpv` + `libplacebo` engine (hardware-first decode with `dav1d`/FFmpeg fallback and manual software toggle): 22 video containers, Blu-ray (`BDMV`, `.mpls` multi-clip ISOs) & unencrypted DVD ISOs, HDR10 / HLG / Dolby Vision, interactive chapter bar, dual subtitles (`libass`, PGS / VobSub / DVB, 9 external formats with CJK charset detection), and **HDMI / WASAPI audio passthrough** (`AC-3`, `E-AC-3`, `DTS`, `DTS-HD`, `TrueHD`) with hot-plug probing and automatic PCM fallback when speed ≠ 1× |
| **BitTorrent & Open Link** | Play local files (drag & drop or picker), HTTP / HLS / DASH URLs, `.torrent` files and `magnet:` links directly via the embedded Rust BitTorrent engine or an external TorrServer |
| **Your own storage & unified wall** | WebDAV directories and pure-Rust SMB shares as playback sources (multiple NAS boxes and accounts at once, automatic subtitle pairing), scraped into one unified poster wall across cloud drives, WebDAV and SMB; long-press fixes a wrong match |
| **Downloads, casting & ad stripping** | Resumable background downloads and DLNA casting on Android (keeping position, episode order and history with the screen off), plus automatic HLS ad-segment removal before playback, download and casting |
| **Four form factors** | Bottom tabs on phones; full-screen home with floating glass search and two-pane Settings on tablets; **Android TV 10-foot landscape UI** (D-pad focus navigation, 5% overscan gutters, remote fullscreen player, manual TV Mode toggle); and **native Windows desktop** (borderless sidebar shell, hidden title bar, keyboard shortcuts, drag & drop) |
| **Sync, backup & two languages** | Encrypted local backup and automatic WebDAV multi-device sync (keeping device-local settings such as TV Mode local); English and Simplified Chinese throughout the app and plugins (`@name:en` / `i18n.pick`, TMDB metadata follows app language) |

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
├── DESIGN.md                # UI design system tokens, spacing scale, form-factor specs (phone, tablet, Android TV, Windows desktop)
├── App.tsx                  # entry: the root navigation stack, reactive form-factor shell remount, and startup overlay
├── tests/                   # headless flow tests: feature tests (phone), tablet.test.tsx, desktop*.test.tsx, tv.test.tsx, audio-passthrough.test.tsx, shared fixtures in fixtures.ts
├── nav.ts                   # navigation: root stack, tablet/desktop/TV Settings right pane stack, route dispatcher and route types
├── pages/                   # pages: routes, Main (phone Tabs / main/TabletHome / main/TvShell / main/DesktopShell), Home, Search, Mine, Settings,
│                            #        MediaList, MediaDetail, Match, Player, OpenLink, TorrentOpen, History, Favorites, Downloads, DownloadDetail,
│                            #        Plugins, PluginDetail, PluginAdd, PluginIndex, Stremio*, Catalogs, Themes, Resolvers, Sources, SourceAdd, SourceEdit, BackupSync, About, AppUpdate, Licenses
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
    ├── ntv-torrent/         # embedded Rust BitTorrent streaming engine (local HTTP byte-range server for .torrent / magnet: playback)
    └── ntv-player/          # cross-platform player nshm (`ntv.player`): unified LGPL libmpv engine (Android SurfaceView + Windows D3D11 DirectComposition), HDMI / WASAPI audio passthrough, Android TV Leanback manifest & banner, ad stripping, background playback, Media3 offline downloads & cache, DLNA casting, parallel ranged transfer (transfer/)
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
