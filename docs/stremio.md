# Stremio Addons & P2P Playback

[中文](../docs_zh/stremio.md)

NTV natively supports the **Stremio Protocol v3** addon ecosystem alongside its own JavaScript plugin system, including composable Home/Discover/Search catalogs, dual-pipeline stream selection, runtime subtitles with OpenSubtitles hashing, Live TV streams, and P2P BitTorrent playback (embedded `librqbit` or an external Stremio Streaming Server).

## Protocol v3 Coverage

The protocol client lives in `ext/ntv-native/src/stremio/` and is exported to TSX as the native `Stremio` module (reusing `ntv-native`'s HTTP transport, per-host concurrency limiter, TTL cache, and cooperative cancellation):

| Resource | Support |
|---|---|
| `manifest.json` | Normalizes string and object `resources`, `types`, `idPrefixes`, `catalogs`, `addonCatalogs`, `behaviorHints` (`adult`, `p2p`, `configurable`, `configurationRequired`), and `config[]` fields. Rejects malformed manifests and oversized responses (> 512 KiB). |
| `catalog` | Fetches `/catalog/{type}/{id}[/{extra}].json` with RFC 3986 encoding for `search`, `genre`, `skip`, and custom `extra` keys. Powers pinned Home rows (`StremioCatalogRow`), Discover (`StremioDiscover`), and parallel Search fan-out (`Search.tsx`). |
| `meta` | Fetches `/meta/{type}/{id}.json` with originating-addon priority and cross-addon fallback (e.g., third-party catalog addon → Cinemeta meta). Maps `videos[]` into seasons/episodes while preserving exact `video.id` values and inline `videos[].streams`. Parses optional `credits_cast`/`credits_crew` photos (expanding validated TMDB-style relative `profile_path` values while rejecting unsafe URLs) and renders photo-less cast lists cleanly as compact chips (`PeopleRow`). |
| `stream` | Fetches `/stream/{type}/{id}.json` across all matching enabled addons concurrently. Classifies `url` (+ `behaviorHints.proxyHeaders.request`), `infoHash` (+ `fileIdx`, `sources`, `filename`), `ytId`, `externalUrl`, and unsupported payloads (`nzbUrl`, archive URLs). |
| `subtitles` | Fetches `/subtitles/{type}/{id}[/{extra}].json` with `videoHash`, `videoSize`, and `filename` extras. Deduplicates and injects tracks into active playback via `addSubtitles` without reloading the stream. |
| `addon_catalog` | Browses Stremio's built-in read-only official community/official directory (`v3-cinemeta.strem.io`) plus any installed `addon_catalog` addons (`StremioAddonCatalog`), grouped by Directory Source × localized Type with 1-tap preview/install. |

**Exact resource routing** (`lib/stremio-match.ts` & Rust `StremioManifest::handles`): an enabled addon handles `(resource, type, id)` iff a matching `resources` descriptor includes `type` (falling back to top-level `manifest.types`) and, when `id` is present, `id` matches at least one prefix in `resource.idPrefixes ?? manifest.idPrefixes` (empty/absent matches all IDs).

## Installing & Configuring Addons

Installed addons are persisted under `"ntv.stremio-addons.v1"` (`store/stremio.ts`), keyed by a UUID `instanceId` so multiple configured instances of the same `manifest.id` (e.g., different debrid providers) coexist cleanly in user-defined priority order.

### Install paths
1. **OS deep links (`stremio://` & `magnet:`) and `.torrent` files**: `nsh.json` registers `"schemes": ["stremio", "magnet"]` and `.torrent` (`application/x-bittorrent`) `fileTypes`. `App.tsx` reads `UrlScheme.url()` on launch and subscribes to `UrlScheme.on("open", ...)` (deduplicated across launch replay and top-route checks), routing `stremio://` to `StremioInstall` preview (**never** silent install) and `magnet:` to `TorrentOpen`, while `Application.on("openFiles", ...)` routes `.torrent` files to `TorrentOpen`.
2. **Manual URL / `PluginAdd.tsx`**: Entering a `stremio://...` URL or an `http(s)://.../manifest.json` URL in either `Mine → Plugins → +` or `Mine → Stremio Addons → +` automatically routes to `StremioInstall`.
3. **Addon Directory & 1-tap presets**: `StremioAddons` offers explicit one-tap presets (official Cinemeta and OpenSubtitles v3; nothing is pre-installed silently). `StremioAddonCatalog` works out of the box via a built-in read-only official Stremio directory fallback (deduplicated if Cinemeta is installed) alongside any installed third-party `addon_catalog` directories, filtered by Directory Source × localized Type.

### Configuration paths
- **Native `manifest.config[]` form** (`components/stremio/StremioConfigForm.tsx`): renders `text`, `number`, `password`, `checkbox`, and `select` fields using NTV's `ui` controls, validates required/numeric inputs, builds the encoded URL via `Stremio.buildConfiguredUrl`, and verifies the manifest before saving.
- **In-app `<WebView>` `/configure`** (`pages/StremioConfigureWeb.tsx`): opens the addon's hosted `/configure` page in NSH's WebView, intercepts `stremio://` and `*/manifest.json` navigations/messages, and hands back to `StremioInstall` for confirmation.
- **System browser fallback**: opens the hosted `/configure` URL (strictly validated `http(s)`) in the external browser; tapping Install on the web page triggers the `stremio://` deep link back into NTV.

## Dual Playback, Subtitles & Live TV

- **Media identity**: Stremio items use `catalog = "stremio:<instanceId>"` and `id = "<type>/<stremioId>"` (splitting on the first `/`, preserving colons like `kitsu:123` or `tmdb:550`), reusing NTV's history, favorites, and bindings natively.
- **Parallel pipelines**: `MediaDetail` and `components/playback/controller.ts` run NTV `source` matching and Stremio `stream` fan-out independently without blocking each other. Users can pick any Stremio stream in `StreamPicker` (on `MediaDetail` or in-player) or use NTV playback sources seamlessly.
- **`bingeGroup` auto-next**: when an episode played from a stream with `behaviorHints.bingeGroup` finishes (or Next is pressed), `lib/stremio-playback.ts` queries the next episode's streams and automatically picks the matching `bingeGroup` stream from the same addon instance.
- **Runtime subtitles & `onVideoHash`**: `Player.tsx` starts `createStremioSubtitleLoader` immediately on playback start and re-queries once `VideoPlayer`'s `onVideoHash` emits the OpenSubtitles 64 KiB head+tail hash (`StreamBridge.java` / `mpv/stream.rs`). New tracks are appended via `addSubtitles` with `format: "auto"` (transparent gzip decompression capped at 16 MiB + format sniffing) and `isolateHeaders: true`.
- **Live TV**: streams marked `live: true` (or `type === "tv" | "channel"`) and unbounded streams skip watch-progress history, hide seek scrubbers/duration in favor of a `LIVE` badge, and keep `components/player/session.ts` from stalling on zero duration.

## P2P BitTorrent & External Streaming Server (`ext/ntv-torrent`)

P2P playback is isolated in its own native module crate (`ext/ntv-torrent`, exported as `Torrent`), configured under `Mine → Torrent & P2P` (`pages/TorrentSettings.tsx`, persisted in `"ntv.torrent-settings.v1"`):

- **Zero idle overhead**: `App.tsx` pushes persisted settings via `Torrent.configure` at startup, which only updates `ACTIVE_CONFIG` without creating Tokio worker threads or initializing `librqbit`. Threads spin up lazily on the first torrent stream or external server check.
- **Embedded `librqbit` engine (`mode: "embedded"`)**:
  - Builds magnet URIs from `infoHash`, addon `sources` (`tracker:` / `dht:`), and fallback public trackers; installs `rustls::crypto::ring::default_provider()` idempotently before initializing `Session` so `ring` and `aws-lc-rs` coexist safely.
  - Serves sequential `FileStream` (`AsyncRead + AsyncSeek`) reads over a loopback-only HTTP/1.1 Range server (`http://127.0.0.1:<ephemeral>/<128-bit-token>/<fileIdx>/<safeName>`), supporting `GET`/`HEAD`, `200`/`206`/`416`, `403` on token mismatch, and automatic piece prioritization for MP4 `moov` atoms, MKV Cues, and OpenSubtitles tail hash reads.
  - Because streams flow over loopback HTTP, they automatically inherit `OkHttpDataSource`, `DiscDataSource` (Blu-ray/DVD ISOs inside torrents), DLNA `CastProxy`, and `onVideoHash`.
  - Enforces a single active streaming torrent, LRU cache directory eviction (`cacheMaxMb`, default 2048 MiB), upload bandwidth limit (`maxUploadKbps`, default 512), and DHT/uTP toggles.
  - **Lifecycle**: `Player.tsx` displays `TorrentHud` (live peers, speed, progress) and stops the handle on unmount or stream switch; `App.tsx` automatically calls `pauseActiveTorrent()` when `lifecycle()` moves to `"background"` while neither on the `player` route nor actively casting.
- **External Stremio Streaming Server (`mode: "external"`)**:
  - Connects to a user-configured server (e.g. `http://127.0.0.1:11470`), probes `GET {baseUrl}/settings` (4 s timeout), builds `{baseUrl}/{infoHash}/{fileIdx}` playback URLs, and polls `{baseUrl}/{infoHash}/{fileIdx}/stats.json` into the same `TorrentStats` HUD shape.
- **Unified Open Link (`pages/TorrentOpen.tsx`, `lib/direct-torrent.ts`, `lib/direct-link.ts`)**:
  - Reachable from `Mine → Open Link`, `Mine → Torrent & P2P → Open Link`, OS `magnet:` deep links, or OS `.torrent` file open/share (`Application.on("openFiles")` & `Picker.pickFiles`, capped at 16 MiB).
  - Handles `magnet:` URIs and `.torrent` files (`Torrent.inspectMagnet` / `inspectTorrentBytes` / `inspectTorrentPath`, persisting as `catalog: "direct"`, `id: "torrent:<infoHash>"`, auto-launching single-video torrents and presenting a naturally sorted episode picker for multi-file season packs with `ntv-torrent://<infoHash>/<fileIdx>`), direct video/playlist URLs, and HTML web pages (`Resolvers.fetchPageMeta` `og:title`/`og:image` + matching web resolver plugins), with preview card, stream selector, Play, Open details (`MediaDetail`), and 1-tap Favorite.

## Douban → IMDb Bridge

Because Douban entries do not carry IMDb IDs, `ext/ntv-native/src/stremio/bridge.rs` and `store/imdb-cache.ts` (`"ntv.imdb-bridge.v1"`) resolve Douban titles to `tt...` IDs on demand:

1. Checks the bounded persistent LRU cache (max 500 entries: 30-day TTL for hits, 24-hour TTL for misses).
2. Queries Cinemeta (`v3-cinemeta.strem.io`) and scores candidates by normalized title, `originalTitle`, aliases, and release year (±1), rejecting ambiguous or wrong-year matches.
3. Optionally falls back to TMDB `/search` + `/external_ids` when the user has configured a TMDB token.

TMDB media details already carry `ids.imdb` and `tmdb:<id>` candidates directly without extra lookups.

## Security & Privacy Guarantees

- **Secret URL redaction**: configured Stremio URLs frequently embed debrid API keys or tokens in their path segment or query string. `Stremio.redactUrl` masks sensitive path segments and query parameters everywhere URLs are displayed in UI trees, error messages, or logs (`StremioInstall`, `StremioAddons`, `StremioAddonDetail`).
- **No silent installation**: OS `stremio://` deep links and WebView `/configure` redirects always route through `StremioInstall` preview so users inspect host, capabilities, `P2P`, and `18+` badges before confirming.
- **Subtitle header isolation**: Stremio subtitles are passed to `ntv-player` with `isolateHeaders: true` so video `Cookie`, `Authorization`, or `Referer` headers are never forwarded to third-party subtitle hosts.
- **Scheme & payload limits**: only `http`/`https` URLs are passed to `openUrl` from WebView/external streams; playable stream URLs are restricted to `http`, `https`, `rtmp`, `rtsp`, `rtsps`, `ftp`, `ftps`; manifest/API bodies are size-bounded; gzipped subtitles are decompressed with a hard 16 MiB cap; embedded torrent HTTP streams bind strictly to `127.0.0.1` with per-session 128-bit random URL tokens.
