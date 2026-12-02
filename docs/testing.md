# Testing

## Automated tests

`nsh test` runs `cargo test` for the two crates first, then the `*.test.tsx` files:

| Location | Coverage |
|---|---|
| `ext/ntv-native/src/domain/` | Plugin manifest parsing and validation (required fields, API version, extension points, config items, `@match`); normalization of media library, playback source (playability inference, line ordering, header normalization), resolved results and theme data; title recognition (`naming/parse_tests.rs`: splitting Chinese and English in release names, digits inside a title not taken as a year, file names with only a year and a quality tag, the various season and episode notations, fansub group brackets, site adverts, alphabetical prefixes, anti-censorship dots, 《》 book titles, glued-on tags, full-width digits, parts and bloopers; `naming/classify_tests.rs`: real directories from users' cloud drives — falling back to the folder name when the file name has no title, several versions of a movie as separate lines with HDR10 before Dolby Vision, using the folder name when it looks more like a title, differently written movies of the same year in a release folder merged into one (collections split by year), filing folders not taken as titles, season folders handed back to the plugin to be listed with English episodes under the Chinese title, bare episode numbers, parts merged into one line, samples recognized by size, versions of the same quality told apart by source or index, disc folders, stable identities, classifying a directory of thousands of movies not slowing down quadratically; `naming/subtitles_tests.rs`: external subtitle pairing — the same name prefix having to break at a separator with the longest video name winning, different names paired by season and episode number with all versions of an episode paired, other seasons not paired, bare episode numbers, titles having to match when several shows are scattered, subtitle folders not descended into with their subtitles going to the only movie, collections and split movies not mispaired, discs not paired, and subtitle names and languages (Simplified and Traditional Chinese, zh-CN / zh-TW, bilingual, notes, indices)) |
| `ext/ntv-native/src/infrastructure/script/` | The QuickJS sandbox: synchronous and async exports, the host allowlist (parsed by the standard, not bypassable with special spellings, `*`), hop-by-hop redirect checking and its limit, interrupting infinite loops, the per-call memory limit (its own 64 MB blocked, a Chinese reason, working as usual afterwards) and the global total accounting (`memory.rs`, a refused reservation never failing another thread's), read-only config items, syntax errors and missing exports, cancellation (a pending request, a caught exception, a busy script, before it starts), timeouts, the bytecode cache; `host_limit.rs`: queuing beyond the per-site limit, one starting as another finishes, a queued request that is no longer awaited yielding, no leftovers once the slots are freed; `worker.rs`: plugins running on plugin threads with the network done on the caller's thread, concurrent calls going to different threads, modified storage flushed when a call ends, cross-thread cancellation, one call panicking without affecting later ones; host capabilities (`host_tests.rs`): `http.request` with any method and body, response headers and Set-Cookie, the 303 downgrade and manual redirects, no credentials on a redirect to another origin (kept for same-origin ones), Base64 bodies, GBK bodies decoded by encoding, the response cache (only one request within the window, identical concurrent requests going online once, the waiting ones retrying when the leader gives up, isolated per plugin, only 2xx cached, the least recently used dropped beyond the total), `util` (including `parseJson` without losing precision, and `parseXml` building 100,000 nested levels without overflowing the stack, refusing entity declarations and too many attributes in one element while a plain DOCTYPE parses), `html` (broken tags, child selectors and `:scope`, raw `<script>` text, the reasons for an invalid selector and for `this` not being a node, documents counted against the memory limits: three held and the fourth refused, a tag flood refused before parsing, memory back once let go; parsing in pieces giving the same document, crafted nesting given up at the limit and a cancelled call stopping before the next piece), `crypto` (every algorithm decrypting back, matching known ciphertexts, Chinese reasons for bad arguments, several forms of RSA public key, oversized keys and exponents refused, PKCS#1 v1.5 and OAEP padding decrypted back with a test private key), `storage` kept across calls and isolated per plugin (`host/storage.rs`: writes only hitting disk on flush, read back after reopening, the limit counting bytes, concurrent writes from several threads losing nothing), `cache` kept across calls, expiring, isolated per plugin, the reasons for a bad value and time to live (`host/ttl_cache.rs`: only finite positive times to live, oversized ones clamped to a day, no overflow, a full cache freed down to nine tenths at once; 40,000 one-byte items do not all stay), `JSON.parse`, which globals the sandbox has, `storage.get` / `cache.get` / `attr` giving `null` (not `undefined`) for a missing value; `bench.rs` holds the timing measurements (not run by default) |
| `ext/ntv-native/src/application/` | The plugin runtime (`@provides` checking, calls by "extension point.function name", only declared config items handed over and converted by type, plugin-level and instance-level validate kept apart); the built-in Apple CMS plugin (`source/maccms_tests.rs`: JSON/XML/xmlsea parsing on the real samples in `tests/fixtures/maccms`, GBK and snowflake ids, API URL normalization, the `ac=videolist` fallback, lenient play strings, sites forbidding search, the detail that follows search results carrying lines making no request and matching the real one, several resource sites not mixing, search results carrying the kind / Douban id / aliases / cast used for matching, with blooper, trailer and commentary categories being extra); normalization of home and detail sections; the built-in Douban and TMDB plugins on real API samples; the playback source, web resolver and theme use cases (same-named functions of several extension points staying apart, light appearance and radii chosen by config items); the Liquid Glass shader checked with nsh's compiler; the built-in WebDAV plugin (`source/webdav_tests.rs`, a fake WebDAV server: testing the connection normalizes the URL, with distinct reasons for a wrong password, a missing account, a missing directory, a non-http URL and a Digest-only server; the directory itself recognized even when its href is unencoded; finding videos a few levels down from the root (episodes and discs inside category folders), listings cached (isolated per account: an instance that is not logged in or has a wrong password does not use a listing made by another account), nothing found not being an error; details carrying auth headers, the connection count defaulting to 1 and 4 when chosen, same-named subtitles and subtitles paired by episode number inside a subtitle folder, the main feature of a disc; the library level by level with subtitle folders not descended into; public directories carrying no auth header); `doc_examples.rs` runs the only example plugin, `plugin-sdk/examples/quark.js` (the Quark cloud drive: cookie testing and invalidation, API 502 retries and failing after the limit, cloud drive API calls carrying Origin, the direct link's Expires handed to the host, QR code login (fetching the token, waiting, the cookies of the last two hops merged after confirmation, expiry, reusing the request_id; the login declared at plugin level), full-drive search (the title losing the year and quality tags while keeping "请回答1988", search results cached, episodes scattered several levels down grouped into one show by folder, "WALL·E 2008" not taken as an episode), episodes ordered by number, episodes being the plugin's own playback URLs with 4 connections, the resolved direct link carrying the rotated cookie, the PC client UA and the Referer, and external subtitles resolved into direct links at resolve time (same-named ones and those paired by episode number in a Subs folder, for both the original and the transcoded lines, empty when none are paired)) |
| `ext/ntv-native/src/cli.rs` | The command line plugin runner: argument parsing, running the Douban plugin offline on local samples (the normalized versus the raw return value, the reason for a missing sample when offline, missing arguments, an undeclared extension point) |
| `ext/ntv-player/android/test-transfer.ps1` (desktop JVM, not part of `nsh test`, run it after changing `transfer/`) | The parallel ranged transfer (see [transfer.md](transfer.md#tests)): against a local fake drive throttled per connection, byte-exact results, 4 connections speeding up (about 3.5 to 3.8 times), slow start, random ranges and out-of-range requests, two readers sharing one stream, reopening nearby after closing without refetching, resuming after a drop, no range support, expiry and renewal (not renewable, renewal mid-read, renewal timing out, the old URL mapping to the new after renewal), interrupting a wait, the memory budget, connections yielding after a seek |
| `ext/ntv-player/android/test-disc.ps1` (desktop JVM, not part of `nsh test`, run it after changing `disc/`) | Blu-ray: M2TS recognized, position conversion (source packet headers, across packets, an incomplete last packet); UDF 2.50 (metadata partitions) finding BDMV/STREAM and playlists, case insensitive, null when absent; the ISO's main feature being the largest m2ts with the logical stream byte-identical to the original file; DVD and encrypted discs reported as unsupported; an incomplete image reporting an error without crashing; 3000 rounds of randomly corrupting the descriptor bytes read while parsing only ever reporting `DiscException` (never leaking an array index out of bounds); the player's error carrying the disc format's reason along the cause chain; ordinary data not being taken for a disc format |
| `tools/check-plugins.ps1` (not part of `nsh test`, run it separately) | Type checking the example and built-in plugins against `plugin-sdk/ntv-plugin.d.ts`: the shape of the exported objects, the arguments of host functions, values that may be `null` |
| `tests/*.test.tsx` (phone-shaped flows, split by feature into `home`, `history`, `sources`, `player`, `plugins`, `navigation`; shared fixtures and stubs in `tests/fixtures.ts`) | The media library home (from the plugin's section layout) and detail (plugin facts, text, a poster row loading on demand into its list page, a failed section collapsing), search, automatic and manual playback source matching (several instances, one answering 500; an earlier instance that finds something not waiting for a slow later one; a later strong match used when the earlier one only has a weak match, and the earlier one used when all are weak; searching again with the Douban alias when the title finds nothing and picking by the Douban id; a multi-season show opening the last watched season, searching "title season 2" first, bindings kept per season and favorites for the whole show; a manually chosen differently named video marked selected and "Match automatically" withdrawing it), disabled playback sources not taking part in matching, matching in the new order after a long-press reorder, switching lines during playback, the hardware keyboard toggling fullscreen (not while a panel is open), downloading from the detail page (searching first, then opening the panel), unreadable old downloads deleted with their data, the downloads page and offline playback still writing the source name after the source is deleted, the web resolver plugin unlocking web play page lines and reporting a resolution failure, a resolved URL being renewable (the downloaded file identity being the original episode URL, resolving once more after the link expires and the new URL handed to the native download), lines becoming unplayable again after disabling the resolver, playback history and favorites, plugins (choosing TMDB after filling in its token on the home source page, subscribing and confirming, a playback source plugin without `@field` having its playback source created on install (and recreated from the "playback source" row after deletion), a playback source resolving its own URLs (episodes marked `resolve` matching, playing and downloading, resolved again by the plugin after the link expires; a download with an expiry renewed before it expires and not repeatedly within 30 seconds), QR code login (plugin level: the QR code, waiting and scanned, "needs login" before signing in, the token written into the config item and the connection tested after confirmation; instance level: scanning by the chosen cloud drive, the name defaulting to the selection, two playback sources with their own credentials, scanning again to replace the credentials when editing), no entry for the web resolver in "Mine" when none is installed, adding by pasting a script (local, no update checks, pasting a new version updating it and listing the new hosts, the same script, an invalid script, a name clash with a built-in or subscribed one), a name clash / not a plugin / an API version too new or too old / a failed download, automatic updates, new hosts needing confirmation, falling back to Douban after removal), filtering plugins by capability (an all-in-one plugin appearing under each filter), third-party playback source plugins (plugin-level validate testing the token, switch and single-choice instance config items, filling in plugin settings before adding an instance by field, removing the instances when the plugin is removed, being unavailable with incomplete settings), Apple CMS playback source management (deduplicated after normalization, renamed, removed), themes (choosing Liquid Glass and a light theme under Mine → Theme, re-applying after changing an option on the plugin page, not choosing one that fails), plugin repositories (filtering by capability, adding one by one, removing the repository), the component showcase page |
| `lib/*.test.tsx` | Plugin URL normalization and update decisions, the permission wording; plugin repository parsing (format 2, only recognized capabilities); playback error messages; assembling "you may also like"; download state text |
| `tests/library.test.tsx`, `lib/library/wall.test.tsx` | Scraping: a video without a poster on the choose playback source page scraping one from Douban by title, written into the library index, and not scraped again when returning. The library flow: picking a playback source → clicking into a directory → adding, scanning and scraping into a poster wall (scraped ones with posters, unscraped ones as text posters), then adding another playback source's directory and the same video merging into "2 sources", choosing which one to play opening the Douban detail with that choice as the binding; a manually chosen media for an unscraped video merging into the same poster and written into the index. Pure logic: the poster wall grouping (the same media as one poster, unscraped ones grouped by title, no duplicates from one source, sorted by most recently added, seasons), the level-by-level scan (each directory listed once, a failed subdirectory skipped and marked incomplete, a failed root reported, stopping beyond the level limit), merging into the index (keeping the time added and the manual match, complete and incomplete listings, other directories untouched). The Quark example's quality lines (original first, Super HD / HD / SD episodes one to one, going through drive-pc's `/file/v2/play`, member-only levels skipped with a fallback one level down, waiting a while when transcoding and asking again, the transcoded URL carrying the login cookie and `auth_key`'s expiry, reporting "please use the original" when it cannot be streamed, no transcoded lines for discs) and series folders expanded by season (the alphabetical prefix of "H 好搭档", season folders with a year and a note, English episodes as aliases, seasons recognized in the library too) are also in `doc_examples.rs`. Scraping searches again with the alias a plugin gives when the title finds nothing (`tests/library.test.tsx`). The Quark example's `browse` (the root, movies, a series folder being a work itself, season folders, scattered episodes merged into a show, discs; null when `browse` is not exported) is in `doc_examples.rs` in `ext/ntv-native`, and those of the built-in WebDAV and SMB plugins in `source/webdav_tests.rs` and `smb_tests.rs`. Nested library directories (`tests/library.test.tsx`): adding a subdirectory first and then the root makes the root skip it, each counting its own videos and recording `within`; with the root already added, clicking into a directory below it shows "included"; deleting the subdirectory hands its videos to the root and the counts add up after the rescan; `walk` skipping another library directory, recording it in `skipped` and not counting it as incomplete (`wall.test.tsx`) |
| `store/*.test.tsx` | Media keys and snapshots (each season of a multi-season show separate, the key of the whole show, the season name and that season's poster and year); playback history (one entry per multi-season show, the last watched season) |
| `lib/match/*.test.tsx` | Title parsing (zero-width characters, the various season notations and Chinese numerals, brackets and release tags, a trailing year, digits that are not season numbers); matching scores (strong and weak tiers, season / year / kind conflicts, the Douban id, remakes sharing an id ranked later, aliases and translations, the same prefix); search keywords |
| `components/player/media-actions.test.tsx` | Notification and lock screen actions reaching the local player or the TV: play, pause, seeking limited to the current episode, no skipping when the duration is unknown, no episode change without a next episode |
| `ext/ntv-smb` (`cargo test`) | SMB: address parsing (port, Chinese and spaces decoded, lowercase host, root directory, refusing addresses with a user name and password and those with `..`, including one hidden behind an encoded `/`), taking the account from `Authorization: Basic` (a colon inside the password, a guest when absent, no password in debug output), failure reasons, the connection pool keyed by the password as well as the user name, a refused login not retried for 10 minutes and answered without going online. `live_tests.rs` against a real server: with `NTV_SMB_TEST=smb://host[:port]/share/dir` (containing a non-empty file, read only) plus `NTV_SMB_TEST_USER` and `NTV_SMB_TEST_PASSWORD` set it lists directories, reads a file whole (across several request blocks) matching a ranged read, reads to the end and past the end, lists again on the same connection, treats a file as a directory and a directory as a file, reports not found and a wrong password; it is skipped when unset |
| `host_tests.rs` and `source/smb_tests.rs` in `ext/ntv-native` | `media.parseName` / `media.classify`: the fields given to plugins, entries with missing fields or sizes as strings accepted, season folders carrying `folder` and `context`, the paired subtitles and subtitle folders (entries under a `folder` index only pairing subtitles), the reasons for bad arguments. `smb.list`: credentials and guests, Chinese encoded in the URL, the port not affecting `@hosts`, undeclared hosts and addresses carrying a user name and password never going online, failure reasons handed to the plugin as they are; the built-in SMB plugin against a fake share: testing the connection and normalizing the address (including the Windows form `\\host\share`), finding videos (including shows inside category folders), movie and series details (URL encoding, credentials in `Authorization`, the host's paired subtitles carrying a language, ordered by episode number), the main feature of a disc, the library level by level, listings cached and isolated per account, guests carrying no credentials |
| `ext/ntv-player/src/downloads.rs`, `media.rs` | Download states read by the names Java writes, unknown ones counting as queued; this episode and the renewal flag; an unreadable item skipped individually; the defaults of `PlayMedia` and whether it goes through the ranged transfer |
| `ext/ntv-player/src/cast/` | Casting: SSDP answers, description documents (embedded devices, URLBase, relative URLs), SOAP requests and responses (escaping, non-conforming XML, time formats), HTTP responses (length / chunked / read to close, a chunk size near the integer limit, an endless line, a response trickling past its deadline), one device flooding the search with addresses, playlist rewriting (the master playlist through the proxy, direct and relayed, ads stripped first, URL encoding), a complete session against a local fake TV, and switching to the next episode only leaving the previous session without stopping the TV. When it cannot cast the casting layer states the reason (`tests/player.test.tsx`) |
| `ext/ntv-player/src/ads/` | Ad stripping: real playlists from Liangzi (a separate directory, numbering skipped within the same directory) / Baofeng / Feifan / Ruyi (frequent separators not misdeleted); frame rate fingerprints, file name patterns, restarted numbering, ads mixed in without a separator, a feature changing directory not misdeleted, CUE markers, keyword directories, deleting too much counting as a false positive, live streams not processed, keys carried over |

Headless tests can use `open({ storage, network })` to preset storage (plugin subscriptions `ntv.plugins.v1`, config items `ntv.plugin-settings.v1`, playback source instances `ntv.instances.v1` and so on, see [architecture.md](architecture.md#plugin-state-store)) and fake network responses (keys are `"POST https://..."`, a bare URL is a GET); the native player can be mounted in a headless environment too. How to write plugin tests is in [plugins/debugging.md](plugins/debugging.md#automated-tests).

Plugins run on plugin threads, so their results arrive a few milliseconds after the rest of the UI updates: in tests, `waitFor` the content a plugin provides (a poster, a section) before tapping it, and wait for loaded states with `waitUntil` (such as `app.enabled("role:button[收藏]")`); do not assume a plugin's data is on screen right after `open`.

## On-device verification (MuMu or any adb device)

`tools/adb.ps1` is a set of adb helpers (device `127.0.0.1:16448` by default, screenshots saved to `.nsh/shots/`):

```powershell
. tools/adb.ps1
Restart                      # restart the app
TapLabel '我的'              # tap by text or screen reader label (uiautomator)
Shot home                    # screenshot to .nsh/shots/home.png
Posters (Dump)               # read the titles on the home poster wall
AppCrash                     # the app's crash log
```

Notes:

- The playback controls hide after 3 seconds while one `uiautomator dump` takes more than a second: tap the picture before reading the progress and do the next step immediately after reading.
- The `SIGSEGV` in `Shutdown thread` in the log is `uiautomator` crashing on exit and has nothing to do with the app; judge app crashes by `AppCrash`.
- adb cannot type Chinese, so use digits (such as "2026") as search keywords.
- Pictures in the middle of a gesture: a screenshot taken while `input swipe` runs shows the old picture and no gesture hint. To screenshot with the finger down, use `A shell "input motionevent DOWN x y; input motionevent MOVE ..."` and `input motionevent UP x y` afterwards.
- Two `input tap`s less than 0.3 seconds apart count as a double tap (play / pause).
- When a release-signed package is installed on the device a debug-signed one cannot be installed over it (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`). To avoid uninstalling (which clears data), build to another place with the release key: `nsh package --target android --abi x86_64 --out .nsh/devpkg --keystore keys/ntv-release.p12 --key-alias ntv` (the password comes in through `NSH_KEYSTORE_PASSWORD`, see `tools/release-android.ps1`), then `adb install -r`.
- Tablet layout: `A shell wm size 1920x1200; A shell wm density 240`, and `wm size reset; wm density reset` afterwards (MuMu's default 1080×1920 @280 is already a tablet, about 617×1097dp). Rotation: `A shell settings put system accelerometer_rotation 0` then `A shell settings put system user_rotation 1` (landscape) / `0` (portrait), and set `accelerometer_rotation` back to 1 afterwards.
- Headless tests are phone shaped by default; `tests/tablet.test.tsx` switches to a tablet with `modules: { nsh: { "platform.idiom": "pad" } }` and tests navigation, expanding and collapsing search and pushing and popping the "Mine" panes (`TABLET` is decided at startup, so every `open` has to pass it). Layouts and animations can only be judged on a device, so after any UI change walk through both orientations: the home page (the top bar's search field and download and mine buttons, the hero card showing the edge of the next one), search (tapping the field expanding it with a spring while the home page fades out, cancel collapsing it; record it with `screenrecord` and look at frames with ffmpeg), the detail page (landscape: backdrop filling the screen, the left column aligned left, episodes showing at the bottom of the first screen; portrait: centred; "Resume" and similar states surviving rotation), the search and history grids (left and right edges lining up with section headers), "Mine" (the two panes: the grouped list in the left one with the selection highlighted, pushing and popping in the right one; in portrait the right pane's poster grid using phone margins), list pages such as plugins and playback sources (one centred column), the playback page (outside fullscreen stacked vertically: video, cover and title, synopsis, episodes, cast, with the video in portrait staying put while the content below scrolls on its own (the controls still come up when tapping the video after scrolling to the bottom and the episodes underneath are not pressed), the whole page scrolling in landscape with the back button always visible; vertical drags on the video adjusting brightness and volume without scrolling the page; playback continuing after rotating and entering and leaving fullscreen; the playback settings sliding in from the right), the detail page's download panel (centred at the bottom, at most 600 wide).

## Background playback

- Press Home during playback: `A shell dumpsys activity services com.ntv.app` should show `NtvPlaybackService` with `isForeground=true types=0x00000002`; `A shell dumpsys media_session` should show the session with `package=com.ntv.app` as `PLAYING`, its description being "title, source name · episode name".
- Drive it in the background with the system media controls (going through the whole session → TSX → player chain): `A shell cmd media_session dispatch pause | play | fast-forward | rewind | next`; after a pause the session's `position` should differ from the previous one by about the elapsed time (proving it kept playing in the background), `fast-forward` should move about 10 seconds forward and `next` should change the description to the next episode.
- Screen off: on MuMu the power key (26) does not really turn the screen off, so use `A shell input keyevent 223` (`dumpsys power` showing `mWakefulness=Asleep`) and 224 to wake it. MuMu has no Doze (`deviceidle force-idle` has no effect), so deep sleep can only be verified on a real device.
- After leaving the playback page the service, session and notification should all be gone.

## Downloads

- From Android 14 on downloads are kept alive by a user-initiated data transfer job: after adding one, `A shell dumpsys jobscheduler com.ntv.app` should show `NtvDownloadJob` with `started as UIJ: true`; the notification "downloading N items" carries progress; the job ends and the notification collapses within 3 seconds of finishing. In the background `du -sh` should keep growing and `dumpsys activity processes com.ntv.app` should show `isFrozen=false`.
- Continuing after a restart: while downloading, install over the app with `adb install -r` (or kill the process), open the app again and the unfinished downloads should continue on their own with the job reappearing.
- Downloads live in `/sdcard/Android/data/com.ntv.app/files/downloads` (`A shell du -sh ...` for the size, which should be back to a few dozen KB after deleting).
- Whether the downloaded playlist was stripped: a small `.exo` file starting with `#EXTM3U` in the cache directory is the cached playlist; compare its segment count and ad directories with the online original.
- Whether offline playback goes online: MuMu is not rooted, so the app's network cannot be cut on its own; compare the received bytes on eth0 / wlan0 in `/proc/net/dev` over 30 seconds of playback (a fraction of a MB offline, about 8 MB online).
- Headless tests use `open({ modules: { "ntv-player": { "Downloads.list": ..., "Downloads.add": ... } } })` stubs (stub calls always return promises and `store/downloads.ts` accepts both).

## Casting

`node tools/fake-dlna.mjs` starts a fake TV on the PC: it answers SSDP (MuMu's multicast reaches the PC through NAT) and serves its description document and SOAP on 8092; after receiving a cast it fetches the playlist like a TV (following it level by level) and the first segment, printing the segment count, duration and separator count, and whether the first segment came straight from the CDN or through the phone. The PC cannot reach the phone proxy's LAN address, so it automatically `adb forward`s the same port to 127.0.0.1.

- Tapping "Cast" on the playback page should list "Fake TV (PC)"; after casting the log should show: cast (proxy URL) → play → master playlist → media playlist (segment count after ad stripping) → seek to the start position → first segment (straight from the CDN);
- The relay path (an episode with headers, or one downloaded locally): the first segment should be "relayed through the phone" in the log; fetch a media playlist through the proxy once and request a segment from it as `.../s?u=<segment URL>` with `Range: bytes=1000-1999`, which should return 206 and the matching 1000 bytes;
- The allowlist: requesting an address outside the list with the same session prefix (`.../s?u=https%3A%2F%2Fexample.com%2F`, or a segment's `/s` address in direct mode) should return 403 with `ntv.cast: not a URL handed out by the proxy, refused` in the log; a wrong session id should return 404;
- Screen off and the next episode automatically: start the fake TV with `$env:FAKE_DLNA_DURATION='40'` so every episode "ends" after 40 seconds; cast from the beginning of an episode (starting beyond 40 seconds stops immediately and does not count as finished), turn the screen off with `input keyevent 223` and the log should keep showing "status query 10 times" every 10 seconds and "finished → stop → cast (next episode)" every 40 seconds, with every episode's playlist and first segment fetchable (on the same proxy port); `dumpsys power` should show the `ntv:cast` wake lock held, released after casting ends with the proxy port no longer listening (`A shell ss -ltn`).
- Afterwards run `A forward --remove-all`.

- On the Rust side `src/cast/tests.rs` starts a local fake TV and runs the real session thread (including non-conforming response XML).

## Stream drops and error retries

Do not cut the network with `svc wifi disable`: MuMu's adb also goes through the emulator's network and would drop too. A system proxy (`settings put global http_proxy`) has no effect on a playing ExoPlayer. Use a controllable fake resource site instead:

```powershell
# Generate 3 minutes of test HLS (once)
ffmpeg -f lavfi -i testsrc=size=640x360:rate=25 -f lavfi -i sine=frequency=440 -t 180 `
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 50 -c:a aac -b:a 64k `
  -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_filename .nsh/hls/seg%03d.ts .nsh/hls/index.m3u8

node tools/fake-cms.mjs                 # 8090: fake Apple CMS API + HLS; 8091: the control port
. tools/adb.ps1; A reverse tcp:8090 tcp:8090
```

Add the playback source (Apple CMS) `http://127.0.0.1:8090/api.php/provide/vod/` in the app, play "Retry test clip", then:

- `Invoke-WebRequest http://127.0.0.1:8091/down`: HLS requests return 503 and existing connections are dropped; once the buffer runs out (about 40 seconds) "playback failed: video server error (503)" should appear;
- after `.../up` restores it, tapping "Retry" should resume from the error position (compare the seconds in the corner of the testsrc picture).

Delete this playback source afterwards and run `A reverse --remove tcp:8090`.

## Ad stripping

`tools/fake-cms.mjs` can replace that clip's playback URL with any m3u8, to play a real source with ads on a device:

```powershell
node tools/fake-cms.mjs https://v.fengbao14.com/video/shiwankuanghuarumenglai/83a54c6b1c74/index.m3u8
. tools/adb.ps1; A reverse tcp:8090 tcp:8090
```

After adding the playback source `http://127.0.0.1:8090/api.php/provide/vod/` and playing "Retry test clip", the log should show "removed 2 ads (18 segments, 51.5 seconds)" with a total duration of 45:24 (46:16 with the ads); seeking to around 4:50 should get past the former ad position (about 5:03) and keep playing. The source URL expires; when it does, find another episode on a similar site from `ext/ntv-player/tests/fixtures/ads/`.

When bringing up the controls tap the left side of the picture (such as `120,450`): the row in the middle is back 10 seconds, play/pause and forward 10 seconds, and tapping it seeks or pauses.

## Audio decoding (the FFmpeg extension)

MuMu's system audio decoders are only AAC and FLAC (`A shell "cat /vendor/etc/media_codecs*.xml /apex/com.android.media.swcodec/etc/media_codecs*.xml"` shows them), which makes it ideal for verifying that AC-3 / E-AC-3 / DTS / TrueHD are all decoded by FFmpeg. Generate a test clip with 5 audio tracks (each in a different language, so they are easy to tell apart in the menu) and give it to the app through the fake resource site:

```powershell
$pan = 'pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0'
ffmpeg -y -f lavfi -i testsrc2=size=1280x720:rate=25:duration=180 -f lavfi -i sine=frequency=440:duration=180 `
  -filter_complex "[1:a]asplit=5[a0][a1][a2][a3][a4];[a1]$pan[s1];[a2]$pan[s2];[a3]$pan[s3];[a4]$pan,aresample=48000[s4]" `
  -map 0:v -map '[a0]' -map '[s1]' -map '[s2]' -map '[s3]' -map '[s4]' -c:v libx264 -preset veryfast -b:v 500k `
  -c:a:0 aac -ac:a:0 2 -c:a:1 ac3 -c:a:2 eac3 -c:a:3 dca -c:a:4 truehd -strict -2 `
  -metadata:s:a:0 language=chi -metadata:s:a:1 language=eng -metadata:s:a:2 language=jpn -metadata:s:a:3 language=fre -metadata:s:a:4 language=ger .nsh/hls/codecs.mkv
node tools/fake-cms.mjs http://127.0.0.1:8090/hls/codecs.mkv
. tools/adb.ps1; A reverse tcp:8090 tcp:8090
```

Add the playback source `http://127.0.0.1:8090/api.php/provide/vod/`, switch any media's "choose playback source" to "all results", pick "Retry test clip" and play it:

- The log should contain `DefaultRenderersFactory: Loaded FfmpegAudioRenderer.`;
- The playback settings' "Audio tracks" should list 5: Chinese · AAC stereo, English · AC-3 5.1, Japanese · E-AC-3 5.1, French · DTS 5.1, German · TrueHD 5.1 (only the first without the extension);
- Switch through them one by one: the picture keeps going and no error appears, `A shell dumpsys media.audio_flinger` shows the output thread with `Standby: no` (PCM being written) and the log shows no new `c2.android.*` audio decoder.

Afterwards switch that media's playback source back, delete this playback source and run `A reverse --remove tcp:8090`. When switching tracks repeatedly close the panel by tapping the background instead of pressing back twice: with no panel open it leaves the playback page and then the app.

## Subtitles

Media3's test assets include PGS and VobSub samples (about 1.2 seconds each), looped with `-stream_loop` over a stretch of test picture, plus one SRT (italic, colored) and one ASS (a style at the top, inline color and bold, a `\move` animation), muxed into one clip with 4 subtitles:

```powershell
$m = 'https://raw.githubusercontent.com/androidx/media/1.11.1/libraries/test_data/src/test/assets/media/mkv'
Invoke-WebRequest "$m/sample_with_pgs_subtitles.mkv" -OutFile .nsh/subs/pgs.mkv
Invoke-WebRequest "$m/sample_with_vobsub.mkv" -OutFile .nsh/subs/vobsub.mkv
# write a few dozen lines into text.srt and styled.ass yourself, one every 4 seconds
ffmpeg -y -f lavfi -i testsrc2=size=1280x720:rate=25:duration=118 -f lavfi -i sine=duration=118 `
  -stream_loop 94 -i .nsh/subs/pgs.mkv -stream_loop 94 -i .nsh/subs/vobsub.mkv -i .nsh/subs/text.srt -i .nsh/subs/styled.ass `
  -map 0:v -map 1:a -map 2:s -map 3:s -map 4:s -map 5:s -c:v libx264 -c:a aac -c:s:0 copy -c:s:1 copy -c:s:2 srt -c:s:3 ass `
  -metadata:s:s:0 title=PGS -metadata:s:s:1 title=VobSub -metadata:s:s:2 title=SRT -metadata:s:s:3 title=ASS -t 118 .nsh/hls/subs.mkv
node tools/fake-cms.mjs http://127.0.0.1:8090/hls/subs.mkv
```

Play it the way "Audio decoding" describes and "Subtitles" lists PGS, VobSub, SRT and ASS: PGS and VobSub show the sample's "This is the first subtitle." (bitmaps); SRT keeps its italic and gold; ASS is drawn by libass, so the "green" and "bold" of the bottom line take effect, the top is yellow text with a blue edge and the "moving animation →" travels from left to right (log `AssHandler: subtitle track changed to ... text/x-ssa`); switching to another subtitle clears the ASS picture; while the controls are shown a subtitle in the default position moves above the progress bar (check once in portrait and once in fullscreen).

## External subtitles

Apple CMS has no subtitle field, so a test plugin is used (put it in `.nsh/hls/subtest.js`, served alongside the fake resource site): `source.detail` gives two lines (`codecs.mkv`, `index.m3u8`) with three `subtitles` per episode: `text.srt` (zh-Hans), `styled.ass` and a nonexistent `missing.srt`. Fill `http://127.0.0.1:8090/hls/subtest.js` into "Mine → Plugins → Add plugin" (no config items, so its playback source is created on install) and pick "External subtitles test clip" in some media's "choose playback source":

- "Subtitles" lists "External SRT", "External ASS" and "Nonexistent subtitle"; when playback starts the fake resource site's log has **no** request for the subtitle files (they are fetched only when selected);
- Selecting "External SRT" shows the italic and gold; selecting "External ASS" is drawn by libass (log `AssHandler: subtitle track changed to Format(2:1001, 外挂 ASS ...`);
- Selecting "Nonexistent subtitle": `missing.srt` 404s a few times in the log and **playback goes on** without an error layer;
- Switching to the HLS line and selecting "External SRT" shows it too.

Formats: add three more lines to the same test plugin — DASH (`ffmpeg ... -f dash -seg_duration 4 dash/manifest.mpd`), TS (`-pix_fmt yuv420p -f mpegts sample.ts`) and AVI (`-c:v mpeg4 -c:a mp3 sample.avi`) — and each should play with a picture; "Download" of a DASH episode should show "downloaded" (the fake resource site's log showing both the audio and video `chunk-stream*-*.m4s` fetched to the last segment). Generate the test clips with `yuv420p` video: `testsrc` is RGB and libx264 encodes High 4:4:4 by default, which a phone's hardware decoder cannot decode (reporting "video decoding failed", a problem with the clip).

Afterwards delete this plugin on the plugin page (together with its playback source), delete the test downloads and switch that media's playback source back.

## Quality and video info

Have ffmpeg make a three-level HLS (10 minutes; anything shorter gets buffered entirely and no segments are fetched after switching, so the change cannot be seen):

```powershell
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=25:duration=600 -f lavfi -i sine=duration=600 `
  -filter_complex "[0:v]split=3[v1][v2][v3];[v2]scale=1280:720[v2o];[v3]scale=854:480[v3o]" `
  -map "[v1]" -map "[v2o]" -map "[v3o]" -map 1:a -map 1:a -map 1:a -c:v libx264 -preset ultrafast -pix_fmt yuv420p `
  -b:v:0 3000k -b:v:1 1500k -b:v:2 700k -g 50 -c:a aac -f hls -hls_time 4 -hls_playlist_type vod -master_pl_name master.m3u8 `
  -var_stream_map "v:0,a:0 v:1,a:1 v:2,a:2" -hls_segment_filename "abr/v%v/seg%03d.ts" "abr/v%v/index.m3u8"
```

Put it in `.nsh/hls/abr/` and give `abr/master.m3u8` through the test plugin as "External subtitles" describes. The playback settings' "Quality" lists Auto · 1080p · 720p · 480p with "Auto" followed by the level being played; after choosing 720p / 480p / 1080p the fake resource site's log switches its segments to `v1` / `v2` / `v0`; after choosing 480p, restart the app and play again and `v2` is fetched from the start. The picture size in "Info" follows. Subtitle style: select a text subtitle (SRT) with subtitle size "extra large" and background "translucent" and check once in portrait and once in fullscreen.

Delay: on the clip from the "Subtitles" section select SRT (one line every 4 seconds, shown for 3) and set the subtitle delay to +2.0 seconds, then bring up the controls and check the time: a line should appear 2 seconds later than its original interval (at 00:37, say, line 10 used to be shown and now nothing is). With an audio delay of +1.0 second the dropped frame count in "Info" should jump (the picture catching up) without a playback error; whether sound and picture really stay in sync can only be heard on a real clip.

## Blu-ray

Make a 2-minute test clip: 1080p H.264 with five audio tracks — TrueHD 5.1, 24-bit LPCM stereo, AC-3, E-AC-3 and DTS — plus the PGS subtitle copied from Media3's test assets (the sample from the "Subtitles" section), muxed with ffmpeg's m2ts mode (192-byte source packets, Blu-ray stream type numbers):

```powershell
$pan = 'pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0'
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=24:duration=120 -f lavfi -i sine=duration=120:sample_rate=48000 -stream_loop 96 -i .nsh/subs/sample_with_pgs_subtitles.mkv `
  -filter_complex "[1:a]asplit=5[a0][a1][a2][a3][a4];[a0]$pan[t];[a1]aformat=channel_layouts=stereo[l];[a2]$pan[c];[a3]$pan[e];[a4]$pan[d]" `
  -map 0:v -map '[t]' -map '[l]' -map '[c]' -map '[e]' -map '[d]' -map 2:s -c:v libx264 -preset ultrafast -pix_fmt yuv420p -b:v 3000k `
  -c:a:0 truehd -c:a:1 pcm_bluray -sample_fmt:a:1 s32 -c:a:2 ac3 -c:a:3 eac3 -c:a:4 dca -c:s copy -strict -2 -t 120 -f mpegts -mpegts_m2ts_mode 1 .nsh/hls/bd.m2ts
```

Copy one more without an extension (`bdclip`, simulating a cloud drive's `fid:` URL), put it in `BDMV/STREAM` and burn a UDF 2.50 ISO with IMAPI2 (`FileSystemsToCreate = 4`, `UDFRevision = 0x250`, called through COM from PowerShell with the image stream written to a file by a small piece of C#). The fake resource site supports Range; give three lines through the test plugin as "External subtitles" describes (M2TS, the extension-less one with `playable: true`, and the ISO):

- Each one plays and seeking jumps; "Audio tracks" lists PCM stereo, TrueHD 5.1, AC-3 5.1, E-AC-3 5.1 and DTS 5.1, each of which has sound when switched to (`Standby: no` in `dumpsys media.audio_flinger`), and "Info"'s "audio decoder" reads FFmpeg's ac3 / eac3 / truehd / dca respectively, PCM having no such line;
- "Subtitle 1" is PGS and shows the sample's "This is the first subtitle.";
- The extension-less line makes the fake resource site log one read of the beginning (probing) when playback starts; the ISO line makes it log a few dozen small range reads first (UDF).

## SMB

With no SMB server at hand, Windows' own SMB service can verify connecting and signing in: on the emulator run `A reverse tcp:4450 tcp:445`, then in "Mine → Playback sources → Add playback source" pick the built-in "SMB share" with the URL `smb://127.0.0.1:4450/Users`:

- With any made-up account: "Test and save" reports "SMB login failed: wrong user name or password" (negotiation and NTLM both ran);
- With the port changed to 4451 where nothing listens: a few seconds later it reports "cannot reach the SMB server: connection failed or interrupted" without hanging.

With a share you can sign in to (a NAS, or a shared folder plus a local account on Windows, needing administrator rights) verify playback too: put a movie, a series folder (with a same-named `.chs.srt` subtitle) and a disc folder in the share and add the playback source by its real URL (write a LAN host's address directly from the emulator; use the reverse port above for this machine):

- Finding videos, detail, playback, seeking; the external subtitle listed and shown; the bitrate in "Info" normal and playback smooth;
- Downloading an episode with the downloads page showing progress and offline playback after it finishes;
- Casting (relayed through the proxy);
- Adding this playback source's directory to the library and scanning a poster wall;
- Playing after changing to a wrong password: the playback page shows "SMB login failed: wrong user name or password".

## Request headers (Referer)

```powershell
node tools/referer-proxy.mjs            # only allows requests with the Referer https://ntv.test/
. tools/adb.ps1; A reverse tcp:8899 tcp:8899
```

Play `http://127.0.0.1:8899/x36xhzz/x36xhzz.m3u8`: without the header it returns 403 and with `Referer: https://ntv.test/` it should play.

## Regression checklist (before upgrading nsh or releasing)

1. Home: with playback history the first row is "Continue watching" (with progress), followed by the category tiles and the poster rows of each list; "All" opens the list page and scrolling to the bottom loads more. After switching the home source to TMDB on the plugin page (filling in the token) the home page and search use TMDB.
2. Detail → playback: autoplay, back / forward 10 seconds, seeking, fullscreen locking landscape, back leaving fullscreen first, the next episode, autoplay of the next episode.
3. Leaving and reopening the detail shows "Resume"; after killing the process and restarting, history, favorites, plugins and playback sources are all still there.
4. Opening a media: after matching a playback source automatically "Play" and the episodes appear; tapping "source" opens the choose playback source page with the results grouped by playback source.
5. Stream drops and retries, ad stripping, audio decoding (the three sections above). Picture: fit / fill / 16:9 / 4:3 once outside fullscreen and once in fullscreen (fill must not spill onto the content below the video), and the picture comes back after going to the background and returning; HDR sources can only be checked on a real device with an HDR screen.
6. After playing a while and going back: the detail button reads "Resume" and the first home row is "Continue watching"; favoriting on the detail page shows up in Mine → Favorites; the history and favorites pages can delete after "Edit".
7. Plugins: subscribe to a plugin and a plugin repository by URL (see [plugins/debugging.md](plugins/debugging.md#trying-it-on-a-device)), check for updates; choose the Liquid Glass theme and look at the glass of the bottom navigation and the back button, then restore the default.
