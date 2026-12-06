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
- **HTTP/1.1**: the transfer engine's OkHttp client only speaks HTTP/1.1. HTTP/2 would fold several requests into one TCP connection, making concurrency pointless on a site that throttles per connection.
- **Sites without range support**: when the response is a 200 (ignoring Range) or has no `Content-Range`, the site (scheme + host + port) is remembered and this and every later read falls back to a plain single connection.

## The engine (`ext/ntv-player/android/java/com/ntv/player/transfer/`)

It does not depend on Android, only on OkHttp and the JDK, so it can be tested on a desktop JVM.

| Class | Contents |
|---|---|
| `TransferHub` | The entry point: `open(spec)` hands out a `Reader`; reads of the same `key` share one `Stream`; sites without range support; renewal (`renew`, `RenewListener`); the table of URLs replaced by renewal |
| `Stream` | The state of one file: the blocks fetched, the requests in flight, the readers, the shadows; scheduling (`plan`) |
| `Fetch` | One ranged request: one connection fetches one range and writes into the blocks as it arrives; a drop, a timeout, 5xx / 429 retry from where they broke off (exponential backoff from 250 ms up to 4 seconds, giving up after 6 failures in a row) |
| `Reader` | One read: sequential reading of [start, end), blocking while the data has not arrived (throwing `InterruptedIOException` when the thread is interrupted, which is how the player cancels a load) |
| `BlockPool` | The block memory: off-heap buffers, accounted against a budget and reused; released when there are no streams |
| `TransferConfig` | The parameters (the table below) |

The parameters (`TransferConfig.forBudget`):

| Parameter | Value | Why |
|---|---|---|
| Block | 2 MiB | The unit of caching, reading and accounting |
| Per request | At most 8 blocks (16 MiB) | Smaller makes the request count and the first-byte wait dominate (16 MiB measured on Quark, 10 MiB on OpenList) |
| Memory budget | 1/4 of the Java heap limit, 32 to 64 MiB | Across all streams; one reader prefetches at most half the budget. On ART direct buffers count against the Java heap too (256 MiB on most phones, unrelated to device memory) and the player's own buffer takes another 1/4 (`Http.playerBufferBytes`; Media3's default of 130 MB does not fit). It used to be 1/64 of device memory, 128 MiB on a 16 GB phone, which crashed with an OutOfMemoryError when seeking repeatedly in a 4K source |
| Keep after the reader leaves | 10 seconds | The player seeking or a TV reconnecting usually comes back right away |
| Waiting for renewal | 30 seconds | Without a new URL by then the reader gets the expired status code |

### Scheduling

- **Window**: each reader prefetches ahead from the block it is on. The amount grows by doubling with the bytes it has read sequentially (slow start): when it opens, only the current block is fetched, so the player's probing (reading the file header, seeking to the end for the index) does not waste tens of MB; prefetching starts after 256 KiB of sequential reads and then doubles, together with the blocks per request, until each request takes 8 blocks and the window fills every connection. When the budget cannot fill them all, requests are cut smaller so that every connection is still used.
- **Requests**: by distance from the reader, requests are issued for contiguous blocks in the window that are neither fetched nor in flight, at most "connections" at a time. When the file length is unknown only one is issued (the first response brings the total length).
- **Cancellation and reclamation**: a block a request is receiving that is no longer in any window (the reader jumped away) is cancelled; blocks outside the windows (each reader keeps one block behind it for small rewinds) go back to the pool.
- **Shadows**: after a reader closes, its position and prefetch amount are kept for 10 seconds: nearby blocks and requests in flight are kept (no new requests are issued for it) and a new reader opening nearby continues with them and inherits the prefetch amount. When a new reader needs a connection that shadows are holding, their requests are cancelled to make room.
- **Throttling**: on 429 / 5xx it backs off and uses one connection fewer (never fewer than one).

### Renewal

1. A renewable stream (`renewable`, the URL was resolved: by the playback source's own `source.resolve` or by a web resolver) receives a 401 / 403 / 410: it stops all requests and notifies the `RenewListener`.
2. The player (`NtvPlayerView`, when this episode's `key` matches) emits an `expired` event; the TSX playback page resolves a new URL (`resource.refetch`) and hands it back as the `media` of the same `key`; seeing that only the URL changed (`Media.renews`), `NtvPlayerView` passes it to `TransferHub.renew` and **does not reload**, so what is already buffered keeps playing.
3. Downloads (`Downloads`) mark the item `renew`; the TSX download poll (every 5 seconds while downloads are active, even with no page open) resolves a new URL from the original episode stored at download time (and its playback source instance) and `Downloads.renew` takes it: those in progress continue from where they broke off, those not in progress (failed, paused, queued) get the new URL, and paused ones stay paused (the original stop reason is carried over, otherwise Media3 would treat the merged request as a start).
4. Renewing early: for URLs with `expiresAt`, the playback page (`renewEarly` in `components/player/session.ts`: calls `playUrlOf` one minute before expiry and hands the result back with `resource.mutate`, without entering the error layer, retrying 30 seconds later on failure) and the download poll (`store/downloads.ts`: renews a download about to expire, at most once per 30 seconds per download, expired ones not subject to that limit) renew before the expiry, going through the same renewal path. When a running task is renewed Java does not touch the stored request; the new URL's expiry is recorded in `Downloads.latestExpiry` and reported to TSX from there.
5. Casting needs no extra handling: the TV fetches the episode through the proxy and the proxy uses the same transfer engine; the renewal is triggered by the playback page (the local player is paused while `media` is still there).

After a renewal the old URL may still be held elsewhere (the casting proxy's session, the request the downloader holds). `TransferHub` remembers the URLs each file was renewed away from (the last 32 files, 16 each): opening one of those old URLs maps to the newest, and an expired URL cannot turn a renewed stream back. Opening the same file with a new URL also counts as a renewal.

## Tests

`node ext/ntv-player/android/test-transfer.mjs` (desktop JVM, not part of `nsh test`): against a local fake drive (`android/test/.../FakeDrive.java`: a range server throttled per connection that can inject drops, ignore Range, delay the first byte and expire tokens) it verifies byte-exact results, concurrency gains when throttled per connection (about 3.5 to 3.8 times with 4 connections on a fake drive limited to 2 MiB/s each), slow start, random ranges and out-of-range requests, two readers at once, reopening nearby after closing without refetching, resuming after a drop, no range support, expiry (an error immediately when not renewable, renewal mid-read, renewal timing out, the old URL mapping to the new after renewal), interrupting a wait, the memory budget, and connections yielding to a new position after a seek.

To see throughput on a device: while playing a large Quark file, run `adb shell cat /proc/net/dev` twice a few seconds apart and compare the received bytes; when `dumpsys` cannot show the connection count, run the speed-up case of the tests against the fake drive.
