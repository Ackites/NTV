# Debugging and testing

## Running on a computer (command line)

The fastest way: without installing the app, call the plugin's exports directly on a computer and look at the result after the host normalized it (exactly the data the app gets). It uses the very same sandbox and normalization rules, only the network is the computer's.

```sh
cd ext/ntv-native
cargo run --features cli --bin ntv-plugin -- plugins/douban.js catalog.home
cargo run --features cli --bin ntv-plugin -- plugins/douban.js catalog.list movie_top250 1
cargo run --features cli --bin ntv-plugin -- plugins/maccms.js source.search 霸王别姬 --config api=https://site.example/api.php/provide/vod/
cargo run --features cli --bin ntv-plugin -- plugins/webdav.js source.search 请回答 --config url=https://dav.example.com/dav/ --config username=u --config password=p
```

| Call | Arguments |
|---|---|
| `catalog.home`, `theme.get`, `validate`, `source.validate` | none |
| `catalog.list` / `catalog.search` / `source.search` | the list id or the keyword, the page (1 by default) |
| `catalog.detail` / `catalog.related` / `source.detail` | the id |
| `source.resolve` | the episode URL (a `resolve: true` one), giving the media URL and headers |
| `source.browse` | the library path (empty or left out for the root) |
| `resolver.resolve` | the URL |
| `login.start` / `login.poll` | none / the session `start` gave: a QR code sign-in (`@login`), the QR content and session, then the status and, once done, the config items to write |
| `manifest` | the language tag (optional): prints the parsed and validated manifest without running the plugin |

Arguments that parse as JSON are taken as JSON (`1`, `true`, `[1,2]`), everything else as a string.

| Option | Description |
|---|---|
| `--config name=value` | A config item, repeatable (plugin level and instance level together) |
| `--fixture url=file` | Requests to this URL are answered with the file's content (status 200), repeatable; the URL must match exactly what the plugin requests (it is in the log) |
| `--fixtures index.json` | A whole fixture set at once, as `--record` writes it: url → file for a 200, url → `{ status, file, location }` for anything else (the files are relative to the index) |
| `--record dir` | Save the network's responses into this directory as fixtures, with an `index.json`: record one real run, then replay it offline. Redirects are kept with their target and errors such as 404 with their status and body; a server error, a timeout or a rate limit is not, since another run may answer it differently |
| `--offline` | Only the fixtures loaded; every other request fails: reproduce offline and build test samples |
| `--storage dir` | Keep plugin storage in this directory (by default it only lives in memory and is gone when the run ends): debug login state and caches |
| `--raw` | Print the plugin's raw return value without the host's normalization (to see which fields were dropped) |

The result (JSON) goes to standard output and the log to standard error: the plugin's `console` output, the URL, status, size and duration of every request, and finally the total time. Redirect with `> out.json` to keep only the result. On failure the exit code is 1 and the printed reason is the same as the app shows.

Record the API responses once (`--record fixtures`), then rerun with `--fixtures fixtures/index.json --offline` so changes to the plugin need no network each time; those files are also the samples of the automated tests (see below). A single response can be given by hand with `--fixture url=file`.

The [plugin SDK](sdk.md) wraps this runner: `ntvp run` and `ntvp record` take a project (building its TypeScript first) instead of a built file, and `ntvp test` runs a project's tests against the fixtures through the same sandbox.

## Trying it on a device

Put the plugin file in a directory, start a static server and forward the port to the phone (emulators alike):

```sh
python -m http.server 8092 --bind 127.0.0.1
adb reverse tcp:8092 tcp:8092
```

In the app go to "Mine → Plugins → Add plugin" and enter `http://127.0.0.1:8092/file.js`. After changing the file: bump `@version` and tap "Check for updates" on the plugin page. The same goes for plugin repositories (`http://127.0.0.1:8092/index.json`).

When the API you want to try is on the computer (a fake resource site, WebDAV), forward it the same way with `adb reverse tcp:<port> tcp:<port>` and use `http://127.0.0.1:<port>` in the plugin (`@hosts 127.0.0.1`). `tools/fake-cms.mjs` in the repository is a fake Apple CMS resource site you can model yours on.

## Read the log

`console.log` inside a plugin and the full information about a plugin failure (including the call stack inside the script) go to the app log with the prefix `ntv.plugin`:

```sh
adb logcat -v brief | grep ntv.plugin       # PowerShell: | Select-String ntv.plugin
```

The log looks like this (the level and tag format at the start of the line depend on the platform's log output):

```
ntv.plugin[my-dav]: list /dav/影视/ {"count":12}
ntv.plugin: The plugin's detail failed: wrong user name or password
```

## Common errors

| What the user sees | Cause | What to do |
|---|---|---|
| The plugin's catalog.list failed: Not allowed to reach https://x.com/…: it is outside the hosts the plugin declares | The host (or the redirect target) is not in `@hosts` | Add it to `@hosts` |
| The plugin's catalog.list failed: The server returned HTTP 403 | The API wants a Referer / UA / token | `http.get(url, { Referer, "User-Agent" })` |
| The plugin's catalog.list failed: The request timed out | No response within 15 seconds | Use a faster API; page in smaller pieces |
| The plugin's catalog.list failed: it ran too long (an endless loop?) and was stopped | An infinite loop, or very heavy computation inside the script | Check the loops; leave heavy work to `util` |
| The plugin's catalog.home failed: TypeError: cannot read property 'map' of undefined | The API returns a different structure than expected | `console.log` what came back first; tolerate missing fields |
| the plugin does not export source.search | The function the extension point needs is not inside the same-named exported object (or is misspelled) | `export const source = { search, detail }` |
| the plugin uses the old API version 1 while the app needs 2, please update the plugin | The plugin still uses the old style (functions exported at the top level) | Move the functions into the exported objects per extension point and set `@api 2` |
| the plugin script has a syntax error: SyntaxError: ... | A syntax error | Copy it to a `.mjs` file and check it with `node --check file.mjs` first (plugins are ES modules) |
| the plugin script has a syntax error: ReferenceError: could not load module 'x.js' | It uses `import` | A plugin is a single file, so merge the code in |
| the plugin does not provide a playback source (@provides does not declare it) | The manifest does not declare that extension point | `@provides source` |
| the plugin returned invalid data: list should return { items, hasMore } | The overall shape of the return value is wrong | Return it as the extension point's docs say |
| "this row failed to load" on the home page | The `list` of that row failed | Read the reason in the log |
| Playback failed: Could not resolve the playback address: “X” could not resolve this address | `resolve` returned `null` | The page structure changed, update the regex |

## Automated tests

A plugin is purely functional ("give arguments, get JSON back"), which suits offline testing very well.

**Using the host's test framework**: the Rust tests in `ext/ntv-native` run plugins against real API samples with a fake network (`Fetcher`) and no network access:

| Reference | What it tests |
|---|---|
| `src/application/catalog/tests.rs` | The Douban plugin against the real responses in `tests/fixtures/douban/` |
| `src/application/catalog/tmdb_tests.rs` | The TMDB plugin: the token, 401, mixed results |
| `src/application/doc_examples.rs` | The example plugin `plugin-sdk/examples/quark/src/index.js`: a fake Quark API (full-drive search, directories, direct links, transcoding, QR code login, API error retries) |
| `src/application/source/webdav_tests.rs`, `smb_tests.rs` | The built-in WebDAV and SMB plugins: a fake WebDAV server (authentication, Digest, Chinese paths, finding videos a few levels down, subtitles, discs, caching) and a fake SMB share |
| `src/infrastructure/script/host_tests.rs` | Host capabilities: `http.request`, redirects, body decoding (GBK), `util` (including `parseJson` with big integers), `storage` |
| `src/application/source/maccms_tests.rs` | The built-in Apple CMS plugin against 18 real resource site samples: a fake resource site answering by `ac`, HTTP errors and network failures, GBK bodies |
| `src/infrastructure/script/tests.rs` | The sandbox: functions inside the exported object are called with the object as `this`, config items are given by type, a missing export |
| `src/application/builtins.rs` | The manifests of the built-in plugins; the Liquid Glass shader is checked with nsh's compiler |

To write a test for a new plugin: save the real API responses into `tests/fixtures/<plugin>/`, write a `Fetcher` that answers by URL the way `doc_examples.rs` or `source/webdav_tests.rs` does, and call the plugin through the use case functions such as `catalog::list` and `source::search`, asserting on the normalized result.

```sh
cd ext/ntv-native
cargo test                       # everything
cargo test doc_examples          # only the example plugin (Quark)
```

**Type checking**: `node tools/check-plugins.mjs` checks the built-in plugins and the Quark example against [ntv-plugin.d.ts](../../plugin-sdk/ntv-plugin.d.ts) using `plugin-sdk/tsconfig.json` (with the native TypeScript compiler that `nsh check` downloads). When you change a host capability or a return value format, change `ntv-plugin.d.ts` too and this step tells you which plugins have to follow.

**Headless UI tests**: `tests/*.test.tsx` use `open("../App.tsx", { storage, network })` (the entry relative to the test file) to preset subscriptions (`ntv.plugins.v1`), config items (`ntv.plugin-settings.v1`) and playback source instances (`ntv.instances.v1`), and to fake the network (keys are `"POST https://..."`, a bare URL is a GET), walking the whole flow from adding a plugin to playback. `nsh test` runs them too.

**Shaders**: `nsh_core::shader::Shader::compile(source)` returns the compile error (line, column and reason), the same as on a device; the tests in `ext/ntv-native` already enable nsh-core's `shader` feature.

## Performance

`cargo test --release bench -- --ignored --nocapture` prints the runtime timings (measured on the desktop):

| Item | Time |
|---|---|
| An empty call (a fresh context + a minimal module) | ≈ 0.12 ms |
| The Douban plugin's `catalog.home()` | ≈ 0.15 ms |
| Parsing 83 KB of JSON | ≈ 0.6 ms |
| The Douban plugin's `catalog.list()` (parsing one page of 20) | ≈ 0.7 ms |
| The Apple CMS plugin searching one page (87 KB of JSON) | ≈ 2.2 ms |
| The Apple CMS plugin searching one page (51 KB of Ocean CMS XML) | ≈ 2.4 ms |
| `html.parse` scraping a 60 KB list page and taking 300 entries (3 `selectOne` each) | ≈ 2.6 ms |
| The Apple CMS plugin taking a very long series (5 lines × 1000 episodes, 253 KB) | ≈ 13 ms (of which about 1.9 ms converts the result from JS back to Rust, the rest splits play strings) |

Plugins run on a dedicated plugin thread pool (2 to 4 threads, pooling clean `AsyncRuntime`s per thread with a fresh context per call) and never occupy the engine thread the UI runs on; the same source is compiled only once. Responses of several calls that arrive together are parsed in parallel: `cargo test --release pool_bench -- --ignored --nocapture` measures 8 Apple CMS searches arriving at once (`bench_host_and_plugins` and `bench_naming` measure host APIs and media naming). Even so, do not spend hundreds of milliseconds computing inside one call: it occupies a thread and every other call on that thread has to wait.

Every call leaves a line in the app log, `ntv.plugin: <plugin id> <call> queued ... ms, computed ... ms, total ... ms` (debug level; a warning when queueing or computing exceeds 100 ms): "computed" is the time the script really ran without waiting on the network, and "total" minus "computed" is roughly the network time.
