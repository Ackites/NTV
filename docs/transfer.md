# Parallel ranged transfer

Cloud drives (Quark and others) throttle the sustained throughput of a **single connection**, not the account: short requests run at full speed, long-lived connections get cut. Measured with quarkdrive-webdav (the same 20 GB file over the same direct link):

| Method | Throughput |
|---|---|
| One connection | About 10 Mbps |
| 4 connections fetching adjacent ranges at once | About 300 Mbps |
| 8 connections | About 62 Mbps (throttled) |

The player (ExoPlayer), the downloader (Media3) and a TV fetching a single file all use one connection only, so 4K discs (40 to 80 Mbps) stall forever. `ntv-player` therefore contains a transfer engine: it cuts the file into blocks, fetches them over several connections at once and hands them to the reader in order. Playback, downloads and the casting relay all use it.

## How a plugin uses it

A plugin only declares, it never touches the data (the sandbox has no streaming channel, and should not):

| Field | Written where | Description |
|---|---|---|
| `connections` | Episodes, resolved results | How many connections at once (1 to 8, 1 when omitted). Only effective for single files (mp4, mkv and so on); HLS is short requests by nature. When a resolved result sets it that wins, otherwise the episode's value is used |
| `key` | Episodes | A stable identity of the file (the cloud drive file id, say). When omitted it is the episode URL: in most cases that URL is already stable (the plugin's own playback URL, a page URL handed to a resolver), so it is only needed when the episode gives a signed direct link |

When a resolved URL carries `expiresAt` (the expiry time as a millisecond timestamp) the host **swaps in a new one a minute before it expires**: the playback page renews it quietly (retrying 30 seconds later if it fails) and the download poll renews when a download is about to expire; the new URL goes back to the same file identity and the transfer engine continues in place instead of hitting the expiry.

In addition, **resolved URLs can be renewed** (the episode is marked `resolve: true` and resolved by the playback source's own `source.resolve`, or it went through a web resolver): when the direct link expires during playback, download or casting (401 / 403 / 410) the host resolves a new one and continues from where it broke off. Plugins need do nothing for this.

The complete example is [the Quark example](../plugin-sdk/examples/quark/src/index.js) (the Quark cloud drive: episodes are marked `resolve: true` and its own `source.resolve` turns out the signed direct link before playback, with 4 connections).

## Data flow

```
Plugin: episode { url, resolve?, key?, connections? } ──source.resolve or web resolver──▶ { url (signed direct link), headers, connections? }
  │
TSX lib/playability.ts playUrlOf ──▶ PlayMedia { url, headers, key, connections, renewable }
  │                                    (ext/ntv-player/src/media.rs, Java com.ntv.player.Media reads the same JSON)
  ├─ Playback: <VideoPlayer media>          NtvPlayerView
  ├─ Download: Downloads.add({ media })     Downloads (the media is stored in DownloadRequest.data)
  └─ Casting: Cast.start({ media })         CastProxy (the media is stored in the session)
                      │
          Http.network(media): a single file with connections > 1 or renewable
                      ▼
          TransferDataSource (a Media3 data source) ──▶ TransferHub (one per process) ──▶ OkHttp (HTTP/1.1 only)
```

- **Cache identity**: for a single file `MediaItem.customCacheKey` / `DownloadRequest.customCacheKey` is set to `key`. The download cache is keyed by it: when the direct link changes, what was downloaded is still read locally and what was half downloaded continues. HLS is not set (its segments have their own URLs).
- **HTTP/1.1 & connection pools**: `Http.CLIENT` (shared by playback, downloads, updates and the casting proxy) uses a 16-connection pool (2-minute keep-alive); the transfer engine's OkHttp client speaks HTTP/1.1 only with its own 16-connection idle pool (1-minute keep-alive) so concurrent range connections stay warm. HTTP/2 would fold several requests into one TCP connection, making concurrency pointless on a site that throttles per connection.
- **Sites without range support**: when the response is a 200 (ignoring Range) or has no `Content-Range`, the site (scheme + host + port) is remembered and this and every later read falls back to a plain single connection.

## The engine (`ext/ntv-player/android/java/com/ntv/player/transfer/`)

It does not depend on Android, only on OkHttp and the JDK, so it can be tested on a desktop JVM.

| Class | Contents |
|---|---|
| `TransferHub` | The entry point: `open(spec)` hands out a `Reader`; reads of the same `key` share one `Stream`; sites without range support; renewal (`renew`, `RenewListener`); the table of URLs replaced by renewal |
| `Stream` | The state of one file: the blocks fetched, the requests in flight, the readers, the shadows, cached post-redirect CDN URL (`resolvedUrl`, guarded by monotonic `urlVersion`); scheduling (`plan`) |
| `Fetch` | One ranged request: streams socket reads directly into its exclusively-owned pooled `byte[]` blocks outside `Stream.lock`, publishing contiguous bytes via volatile `Block.filled` (acquiring the lock only on block completion or when readers are waiting); cached CDN URLs fall back once to the original URL on expiry/404/I/O error; a drop, timeout, 5xx / 429 retries from where it broke off (exponential backoff from 250 ms up to 4 seconds, giving up after 6 failures in a row) |
| `Reader` | One read: sequential reading of [start, end), pinning its current block (`Block.pins > 0`) for a lock-free `System.arraycopy` fast path and acquiring `Stream.lock` only at block boundaries, ramp thresholds or network waits; blocks while data has not arrived (throwing `InterruptedIOException` when the thread is interrupted, which is how the player cancels a load) |
| `BlockPool` | The block memory: pooled fixed-size `byte[]` arrays accounted against a budget and reused (no intermediate bounce copies or `ByteBuffer` wrapper allocations); idle arrays are released (`trim`) when there are no streams |
| `TransferConfig` | The parameters (the table below) |

The parameters (`TransferConfig.forBudget`):

| Parameter | Value | Why |
|---|---|---|
| Block | 2 MiB | The unit of caching, reading and accounting |
| Per request | At most 8 blocks (16 MiB) | Smaller makes the request count and the first-byte wait dominate (16 MiB measured on Quark, 10 MiB on OpenList) |
| Memory budget | 1/4 of the Java heap limit, 32 to 64 MiB | Across all streams; one reader prefetches at most half the budget. On ART, arrays of 12 KiB or larger live in the non-moving Large Object Space and count against the Java heap limit (256 MiB on most phones, unrelated to device memory), and the player's own buffer takes another 1/4 (`Http.playerBufferBytes`; Media3's default of 130 MB does not fit). It used to be 1/64 of device memory, 128 MiB on a 16 GB phone, which crashed with an OutOfMemoryError when seeking repeatedly in a 4K source |
| Keep after the reader leaves | 10 seconds | The player seeking or a TV reconnecting usually comes back right away |
| Waiting for renewal | 30 seconds | Without a new URL by then the reader gets the expired status code |

### Scheduling

- **Window & bounded probes**: each reader prefetches ahead from the block it is on. The amount grows by doubling with the bytes it has read sequentially (slow start): when it opens (level 0), only the current block is fetched, and if the open carries an explicit small `length` (such as a 40 KiB header/index probe), the request is clamped to `reader.end` instead of over-fetching a full 2 MiB block (later reads resume seamlessly from `block.filled`). Prefetching starts after 256 KiB of sequential reads and then doubles, together with the blocks per request, until each request takes 8 blocks and the window fills every connection. When the budget cannot fill them all, requests are cut smaller so that every connection is still used.
- **Requests & redirect caching**: by distance from the reader, requests are issued for contiguous blocks in the window that are neither fetched nor in flight, at most "connections" at a time. When the file length is unknown only one is issued (the first response brings the total length). After a 302 redirect from an origin API to a signed CDN edge, subsequent range requests target the cached post-redirect URL directly (dropping credential headers across origins) and snapshot a monotonic `urlVersion` bumped on every renewal so stale in-flight responses from a previous URL neither poison `resolvedUrl` nor falsely expire the renewed stream; if the cached CDN URL fails (401/403/410/404 or I/O error), it is cleared and retried once via the original URL.
- **Cancellation and reclamation**: a block a request is receiving that is no longer in any window (the reader jumped away) is cancelled; blocks outside the windows (each reader keeps one block behind it for small rewinds) are returned to the pool only once they have no active writer (`owner == null`) and no reader pins (`pins == 0`), preventing use-after-release during concurrent reads or stream shutdown.
- **Shadows**: after a reader closes, its position and prefetch amount are kept for 10 seconds: nearby blocks and requests in flight are kept (no new requests are issued for it) and a new reader opening nearby continues with them and inherits the prefetch amount. When a new reader needs a connection that shadows are holding, their requests are cancelled to make room.
- **Throttling & recovery**: on 429 / 5xx (such as 503) it backs off, lowers `throttleCap` by one connection (never fewer than one) and resets the clean-fetch counter; after 2 consecutive clean range fetches (`RECOVER_AFTER_CLEAN`), additive recovery raises the cap by one connection at a time back up to `connections`.

### Renewal

1. A renewable stream (`renewable`, the URL was resolved: by the playback source's own `source.resolve` or by a web resolver) receives a 401 / 403 / 410: it stops all requests and notifies the `RenewListener`.
2. The player (`NtvPlayerView`, when this episode's `key` matches) emits an `expired` event; the TSX playback page resolves a new URL (`resource.refetch`) and hands it back as the `media` of the same `key`; seeing that only the URL changed (`Media.renews`), `NtvPlayerView` passes it to `TransferHub.renew` and **does not reload**, so what is already buffered keeps playing.
3. Downloads (`Downloads`) mark the item `renew`; the TSX download poll (every 5 seconds while downloads are active, even with no page open) resolves a new URL from the original episode stored at download time (and its playback source instance) and `Downloads.renew` takes it: those in progress continue from where they broke off, those not in progress (failed, paused, queued) get the new URL, and paused ones stay paused (the original stop reason is carried over, otherwise Media3 would treat the merged request as a start).
4. Renewing early: for URLs with `expiresAt`, the playback page (`renewEarly` in `components/player/session.ts`: calls `playUrlOf` one minute before expiry and hands the result back with `resource.mutate`, without entering the error layer, retrying 30 seconds later on failure) and the download poll (`store/downloads.ts`: renews a download about to expire, at most once per 30 seconds per download, expired ones not subject to that limit) renew before the expiry, going through the same renewal path. When a running task is renewed Java does not touch the stored request; the new URL's expiry is recorded in `Downloads.latestExpiry` and reported to TSX from there.
5. Casting needs no extra handling: the TV fetches the episode through the proxy and the proxy uses the same transfer engine; the renewal is triggered by the playback page (the local player is paused while `media` is still there).

After a renewal the old URL may still be held elsewhere (the casting proxy's session, the request the downloader holds). `TransferHub` remembers the URLs each file was renewed away from (the last 32 files, 16 each): opening one of those old URLs maps to the newest, and an expired URL cannot turn a renewed stream back. Opening the same file with a new URL also counts as a renewal.

## Tests

`node ext/ntv-player/android/test-transfer.mjs` (desktop JVM, not part of `nsh test`): against a local fake drive (`android/test/.../FakeDrive.java`: a range server throttled per connection that can inject drops, ignore Range, serve 302 redirects, delay the first byte and expire tokens) it verifies byte-exact results, concurrency gains when throttled per connection (about 3.5 to 3.8 times with 4 connections on a fake drive limited to 2 MiB/s each), slow start, random ranges and out-of-range requests, two readers at once, reopening nearby after closing without refetching, resuming after a drop, no range support, expiry (an error immediately when not renewable, renewal mid-read, renewal timing out, the old URL mapping to the new after renewal, proactive renewal not poisoned by stale in-flight fetches via `urlVersion`), cached redirect URLs and fallback, level-0 bounded probes not over-fetching and resuming cleanly, concurrent shutdown never releasing in-use blocks, interrupting a wait, the memory budget, and connections yielding to a new position after a seek. `TransferHubTest` also includes desktop JVM benchmarks (`benchThroughput64MiB`, `benchRedirect302`, `benchBoundedProbe40KiB`, `benchThrottleRecovery`).

To see throughput on a device: while playing a large Quark file, run `adb shell cat /proc/net/dev` twice a few seconds apart and compare the received bytes; when `dumpsys` cannot show the connection count, run the speed-up case of the tests against the fake drive.
