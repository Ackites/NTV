# Host capabilities

Plugin scripts run in a sandbox: the engine is QuickJS (the same one nsh uses to run the app UI), with a brand-new context for every call (pooling clean runtimes per worker thread). Everything outside the sandbox is limited to these few globals the host installs:

| Global | Purpose |
|---|---|
| [`config`](#configconfig-items) | The config items the user filled in (read-only) |
| [`http`](#httpnetwork) | The network: `get` fetches text, `request` makes any request |
| [`util`](#utilutilities) | Base64, hashes and HMAC, JSON (without losing big integers) and XML parsing, URL joining, sleeping |
| [`html`](#htmlparse-web-pages) | Parse web pages and find elements with CSS selectors |
| [`crypto`](#cryptociphers) | AES / DES / 3DES encryption and decryption, RSA public key encryption, random bytes, encoding conversion |
| [`storage`](#storageplugin-storage) | The plugin's own persistent key-values |
| [`cache`](#cachein-memory-cache) | The plugin's in-memory cache: with a time to live, shared across calls, never on disk |
| [`smb`](#smbsmb-shares) | List directories in an SMB share |
| [`media`](#mediamedia-recognition) | Recognize media from file and folder names: title, season and episode, versions, group one directory level into videos, pair subtitles with videos |
| [`console`](#consolelogging) | Write to the app log |

On top of that comes the JavaScript standard library (ES2023): `Promise` and `async/await`, `JSON`, `RegExp`, `Map`/`Set`, `Date`, `Math`, `BigInt`, `Proxy`/`Reflect`, `encodeURIComponent`, `atob`/`btoa`, `queueMicrotask` and so on.

**Not available**: `fetch`, `setTimeout`/`setInterval` (wait with `util.sleep`), the `URL` class (join URLs with `util.resolveUrl`), `TextEncoder`, `Intl` (`localeCompare` works but is not language aware), `structuredClone`, `require`, and you **cannot `import` other files**: a plugin is a single file.

## Call model

- The host calls the function the plugin exports, passing the arguments in order (JSON values) and waiting for the return value; for an `async` function it waits for the promise to settle.
- The return value is turned into JSON: `undefined` becomes `null`, values JSON cannot represent such as functions and `Symbol` are dropped. The return value is then normalized according to the extension point (see the docs of each extension point).
- **Every call is a fresh environment**: the module top level runs every time; top-level variables and caches in closures do not survive to the next call. Data that must survive goes into `storage`. Keep the top level cheap.
- The same plugin may be called several times at once (a dozen home lists loading concurrently) without affecting each other.

## Limits

| Item | Limit | When exceeded |
|---|---|---|
| Memory | 64 MB per call (documents from `html.parse` up to 128 MB more); 256 MB across all plugin calls running at once, documents included | The call fails: "The plugin's catalog.list failed: out of memory (at most 64 MB a call, 256 MB for all plugins running at once)" |
| Stack | 1 MB | `RangeError` (recursion too deep), which can be caught |
| Work | About 400 million instructions (time spent waiting on the network is not counted) | The call is interrupted: "The plugin's catalog.list failed: it ran too long (an endless loop?) and was stopped" |
| A single request | 15 second timeout; at most 5 redirects | Throws: "The request timed out" (`code` `TIMEOUT`) / "Too many redirects: …" |
| Concurrent requests to one site | 6 across all plugins | The rest are queued, one starts as another finishes (queue time counts against the call's 30 seconds) |
| A single call | 30 seconds (network waiting included) | The call is interrupted: "The plugin's catalog.list failed: it did not finish within 30 seconds and was stopped" |
| Plugin storage | 256 KB per plugin | `storage.set` throws |
| `util.sleep` | 10 seconds at most per call | Sleeps 10 seconds |
| Plugin file | 512 KB (downloaded on subscribe) | The plugin is refused |

Parsing a page of API data usually takes one or two milliseconds (measured on the desktop: about 0.7 ms to parse an 83 KB Douban list), far below the limits. Plugins run on dedicated plugin threads (2 to 4 in parallel) and never stall the UI; the same source is compiled only once.

**Cancellation**: when the UI no longer needs the result (the page was left, the keyword changed) the app cancels the call: pending requests and `util.sleep` immediately throw an error with `code` `CANCELLED` and the rest of the script no longer runs. Plugins need not do anything for this, but do not count on catching it and continuing.

## Errors

- `throw new Error("reason")` inside the plugin, and the user sees "The plugin's list failed: reason". Other kinds such as `TypeError` carry their type name ("TypeError: ...") for diagnosis.
- The full information (including the call stack inside the script) goes to the app log (see [debugging](debugging.md#read-the-log)).
- Failures of the host functions (network errors, a host that is not allowed, a non-2xx status) are ordinary `Error`s and can be handled with `try/catch` and degraded, e.g. returning only the basic facts when the cast request fails.
- Their message is for people and follows the app's language, so test `e.code` instead (`HostError` in the SDK): `CANCELLED` (the app no longer needs the result), `DEADLINE` (the call ran out of time), `TIMEOUT` (a request got no answer in time), `NETWORK` (DNS, connecting, TLS), `HTTP` (`http.get` got a non-2xx status, in `e.status`). Other failures have no code.

---

## `i18n`: the language

The language the app shows, for the texts a plugin makes itself (section titles, error messages) and for the requests whose answer depends on it (an API's `language` parameter).

| Name | Description |
|---|---|
| `i18n.language` | `"en"` or `"zh"`: the language the call runs in, the one the page that made it shows |
| `i18n.pick(texts)` | The text for it out of an object by language, else the English one, else the first given; anything but an object throws a `TypeError` |

```js
throw new Error(i18n.pick({ en: "Fill in the access token first", zh: "请先填写访问令牌" }));
const url = `${API}/movie/${id}?language=${i18n.language === "zh" ? "zh-CN" : "en-US"}`;
```

A plugin's `cache` is kept apart per language, so a result computed in one language is not served in the other. The manifest's own texts go in its suffixed lines (`@name:en`, see the [manifest](manifest.md#other-languages-nameen-)).

## `config`: config items

The config items declared by `@setting` and `@field` in the manifest, merged into one read-only object and given by type:

```js
// @setting TOKEN  secret Access token
// @setting HD     bool   HD only
// @setting REGION select Region
// @option  REGION cn Mainland China
// @option  REGION us United States
// @field   url    url    Site URL

const headers = { Authorization: `Bearer ${config.TOKEN}` };
const base = config.url;
if (config.HD) { /* true / false */ }
const region = config.REGION; // "cn" or "us", the first option "cn" when nothing was picked
```

- Only the names that were **declared**. Text-like items (`text` / `secret` / `url`) are trimmed strings and a value the user did not fill in **does not exist** (`config.TOKEN === undefined`); `bool` is always `true` / `false` (`false` when untouched); `select` is always the value of one option (the first when nothing was picked).
- When a playback source plugin is called, `config` holds the plugin-level config items plus the config items of **that one instance**.
- The object is frozen; modifying it throws `TypeError` in the module (strict mode).
- When something is missing, give a clear message rather than sending a request that is bound to fail:

```js
function token() {
  if (!config.TOKEN) throw new Error("Please fill in the access token under Mine → Plugins → Example first");
  return config.TOKEN;
}
```

---

## `http`: the network

Only the hosts declared by `@hosts` in the manifest (including subdomains, `*` for any) can be reached, only http / https, and every redirect hop is checked. Otherwise it throws "Not allowed to reach …: it is outside the hosts the plugin declares" and the request is never sent.

When no `User-Agent` is given the app default is sent (`Mozilla/5.0 (Linux; Android 15) NTV/0.1`).

### `http.get(url, headers?, options?)` → `Promise<string>`

The most common form: GET, following redirects, returning the response text (decoded by: BOM → the `Content-Type` charset → the XML declaration → valid UTF-8 → GB18030, so old GBK sites come out right too). **A non-2xx status throws**, with a message like "the server returned HTTP 404".

```js
const data = JSON.parse(await http.get(`${API}/movie/${id}`, { Referer: "https://m.douban.com/" }));
```

`options.cache`: cache seconds, see "Caching" below.

Telling "there is no such entry" from a real error:

```js
try {
  subject = JSON.parse(await http.get(url));
} catch (e) {
  if (e?.code === "HTTP" && e.status === 404) return null;
  throw e;
}
```

### `http.request(options)` → `Promise<Response>`

Any method, with a request body, reading response headers. It **does not throw on the status code** (network errors and hosts that are not allowed still throw).

| Option | Default | Description |
|---|---|---|
| `url` | required | The URL |
| `method` | `"GET"` | Any method name (letters), e.g. `POST`, `PUT`, `PROPFIND`, `DELETE`, `HEAD`; case insensitive |
| `headers` | `{}` | Request headers, values must be strings |
| `body` | none | The request body, a string (sent as UTF-8). `JSON.stringify` it yourself and set `Content-Type` |
| `redirect` | `"follow"` | With `"manual"` redirects are not followed: 3xx comes back as is with the target in `headers.location` |
| `responseType` | `"text"` | With `"base64"` the body is Base64 (images, binary) |
| `cache` | no caching | Cache seconds, see "Caching" below |

| Response field | Description |
|---|---|
| `status` | Status code |
| `url` | The URL of the last hop (different from the requested one when redirects were followed) |
| `headers` | Response headers with **lowercase** names; repeats are joined with ", " as the standard says |
| `setCookie` | The values of all `Set-Cookie` headers (an array; they cannot be merged) |
| `body` | The body: text (decoded like `http.get`) or Base64 |

Redirects follow the Fetch standard: 303 always becomes a GET without a body; a POST on 301 and 302 becomes a GET; 307 and 308 are resent unchanged. When a redirect goes to another origin (a different scheme, host or port than the previous hop, e.g. a cloud drive redirecting the download to a CDN) the `Authorization`, `Cookie` and `Proxy-Authorization` headers are dropped: credentials meant for the first site are not carried elsewhere. When another origin needs credentials too, use `redirect: "manual"`, take `headers.location` and send the request yourself.

```js
// Log in and remember the cookie
const r = await http.request({
  method: "POST",
  url: "https://api.example.com/login",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ user: config.USER, password: config.PASSWORD }),
});
if (r.status !== 200) throw new Error(`login failed (HTTP ${r.status})`);
const cookie = r.setCookie.map((c) => c.split(";")[0]).join("; ");
storage.set("cookie", cookie);

// List a WebDAV directory
const list = await http.request({
  method: "PROPFIND",
  url: root,
  headers: { Authorization: "Basic " + util.base64Encode(`${user}:${pass}`), Depth: "1" },
});
const tree = util.parseXml(list.body);
```

---


### Caching

When a request sets `cache: seconds`, a **completely identical** request (same method, URL, headers, body and redirect handling) within that window reuses the previous response without going online:

```js
// The category tree is not fetched again within ten minutes
const tree = JSON.parse(await http.get(`${API}/categories`, {}, { cache: 600 }));
// The same for http.request
const r = await http.request({ method: "PROPFIND", url: base, headers: { Depth: "1" }, cache: 600 });
```

- Only 2xx responses are cached; a single response over 2 MB is not cached; the time to live is at most one day (anything longer counts as a day; zero, negative or non-numeric means no caching);
- Isolated per plugin: other plugins cannot see your cache;
- The same request is issued only once at a time: when several calls (or several places in a `Promise.all`) request the same cacheable URL at once, the first one goes out and the others wait for its result; if it fails or is cancelled, the waiting ones request again on their own;
- It lives in memory, 16 MB across all plugins, least recently used evicted first, and is cleared when the app restarts. Data that must survive a restart (login tokens) goes into `storage`;
- Do not cache data that changes (search results, playback URLs, signed direct links), or cache it only briefly.

## `util`: utilities

Implemented in Rust, far faster than doing the same in the script. Arguments are converted to strings by the JS rules.

| Function | Returns | Description |
|---|---|---|
| `util.base64Encode(text)` | string | Encodes as UTF-8, then Base64 |
| `util.base64Decode(text)` | string | Base64 → text decoded as UTF-8; accepts the URL-safe alphabet (`-_`) and missing `=` padding; bytes that are not UTF-8 become replacement characters |
| `util.hash(algorithm, text, options?)` | lowercase hex | `"md5"`, `"sha1"`, `"sha256"`, `"sha384"`, `"sha512"`; UTF-8 by default. `options.input` / `options.output` change the input and output encoding (see the encodings under `crypto` below), e.g. `{ output: "base64" }` |
| `util.hmac(algorithm, key, text, options?)` | lowercase hex | HMAC with the same five algorithms; `options.key` / `input` / `output` select the encodings |
| `util.parseJson(text)` | value | The same as `JSON.parse`, except integers beyond the JS safe range (±2^53) come back as strings without losing precision (resource sites often use 18-digit snowflake ids); a leading BOM is ignored. As fast as `JSON.parse` when there are no numbers of 16 digits or more |
| `util.parseXml(text)` | element tree | See below |
| `util.resolveUrl(base, ref)` | string | Joins according to the WHATWG URL standard: `resolveUrl("https://a.com/x/index.m3u8", "../seg/1.ts")` → `https://a.com/seg/1.ts`; it also normalizes a URL (`resolveUrl(url, "")`, Chinese characters get percent-encoded) |
| `util.sleep(ms)` | `Promise` | Waits (at most 10 seconds), e.g. polling a transcoding status |

The elements of `util.parseXml`:

```js
{ tag: "response", attrs: { id: "1" }, text: "direct text (trimmed, CDATA too)", children: [/* child elements */] }
```

- `tag` has no namespace prefix: `<d:href>` gives the `tag` `"href"`;
- `text` is only this element's own direct text, not that of its children;
- Malformed input throws "XML format error: ...". A DOCTYPE is accepted, but a document declaring `<!ENTITY>` is refused (each reference repeats the entity, so a few KB can expand into gigabytes), as are more than 8 MB, more than 256 attributes in one element and more than 500,000 nodes.

```js
const hrefs = util
  .parseXml(xml)
  .children.filter((n) => n.tag === "response")
  .map((n) => n.children.find((c) => c.tag === "href").text);
```

A signing example:

```js
const ts = String(Math.floor(Date.now() / 1000));
const sign = util.hmac("sha256", config.SECRET, `${path}\n${ts}`);
```

---

## `html`: parse web pages

Playback sources that scrape web pages and resolvers use it instead of regular expressions: it parses by the browser rules (html5ever, tolerating broken tags and unclosed paragraphs) and finds elements with CSS selectors.

```js
const doc = html.parse(await http.get(`${base}/search?wd=${encodeURIComponent(keyword)}`));
const items = doc.select("ul.list > li").map((li) => {
  const a = li.selectOne("a");
  return { id: a.attr("href"), title: a.attr("title") || a.text, cover: li.selectOne("img")?.attr("data-src") };
});
// var player_aaaa = {...} inside a play page
const script = doc.select("script").find((s) => s.rawText.includes("player_aaaa"));
const player = JSON.parse(script.rawText.match(/player_aaaa\s*=\s*(\{.*?\})\s*</s)?.[1] ?? "{}");
```

`html.parse(text)` returns the document. The document and the elements are the same kind of node:

| Member | Description |
|---|---|
| `select(css)` | The descendants matching the selector, in document order; an invalid selector throws "invalid CSS selector: ..." |
| `selectOne(css)` | The first matching element, `null` when there is none |
| `attr(name)` | The attribute value, `null` when absent |
| `tag` | The lowercase tag name (`null` for the document) |
| `attrs` | All attributes (an object) |
| `text` | All text with runs of whitespace collapsed to one space and trimmed: use it for titles and synopses |
| `rawText` | All text as it is: use it for the code inside `<script>` |
| `html` / `outerHtml` | The inner / including-itself HTML |
| `children` | The child elements |
| `parent` | The parent node: the parent of the root element `<html>` is the document, and the document's is `null` |

- The selector is the common part of CSS Selectors Level 4: tags, classes, ids, attributes (`[href^="/v/"]`, `[data-id]`), combinators (space, `>`, `+`, `~`), `:first-child`, `:nth-child(2n)`, `:not(...)`, `:has(...)`, `:scope` (when called on an element it means the element itself: `li.select(":scope > a")`) and so on;
- A node is only a handle (the tree lives in the host) and every member access is computed then: store values used repeatedly in a loop in a variable; `JSON.stringify(node)` is `{}`, so pull out the fields you need to output;
- At most 8 MB are parsed at once, and the documents one call keeps hold at most 128 MB, counted against the 256 MB total as well (estimated from their nodes, attributes and text; a document stops counting once none of its nodes is referenced). Beyond that `html.parse` throws, so parse a page, take what is needed and let the document go. Parsing gives up after 5 seconds (an ordinary page takes milliseconds, crafted markup could take minutes). Complete relative URLs with `util.resolveUrl(pageUrl, href)`.

## `crypto`: ciphers

Sites often encrypt playback URLs, and login pages often encrypt the password with an RSA public key. This all happens in Rust (fast and hard to get wrong), so plugins do not have to ship crypto-js.

Binary is always written as a string, with the encoding chosen by `encoding`:

| Encoding | Description |
|---|---|
| `utf8` | Text |
| `hex` | Hexadecimal |
| `base64` | Base64; decoding accepts the URL-safe alphabet (`-_`) and missing `=` |
| `latin1` | One character per byte (crypto-js's `Latin1`) |

### `crypto.encrypt(options)` / `crypto.decrypt(options)` → string

| Option | Default | Description |
|---|---|---|
| `cipher` | required | `aes-ecb`, `aes-cbc`, `aes-ctr`, `aes-gcm`, `des-ecb`, `des-cbc`, `3des-ecb`, `3des-cbc`. AES-128/192/256 by the key length (16/24/32 bytes), DES 8 bytes, 3DES 16 or 24 bytes |
| `key` | required | The key |
| `iv` | none | The initialization vector: the block size for CBC / CTR (16 for AES, 8 for DES); a 12-byte nonce for GCM; unused for ECB |
| `data` | required | The plaintext when encrypting, the ciphertext when decrypting |
| `padding` | `pkcs7` | Padding for ECB / CBC: `pkcs7` (the crypto-js default), `zero` (zero padding), `none` (the length must be a multiple of the block size) |
| `encoding` | see below | `{ key, iv, data, output }`: the key and iv default to `utf8`; when encrypting `data` defaults to `utf8` and the output to `base64`, the other way round when decrypting |

The GCM authentication tag is appended to the ciphertext (the same as WebCrypto). A failed decryption (wrong key, iv or padding) throws a reason in the app's language.

```js
// In the page: var key = "0123456789abcdef", iv = "fedcba9876543210"; play(decrypt(data))
const url = crypto.decrypt({ cipher: "aes-cbc", key, iv, data: encrypted });
// The key is hex and so is the ciphertext
const url2 = crypto.decrypt({ cipher: "aes-ecb", key: keyHex, data: hexData, encoding: { key: "hex", data: "hex" } });
```

### `crypto.rsaEncrypt(options)` → string

| Option | Default | Description |
|---|---|---|
| `publicKey` | required | The public key: PEM (`BEGIN PUBLIC KEY` or `BEGIN RSA PUBLIC KEY`, one line is fine too), or only the Base64 key body; at most 8192 bits, with the exponent below the modulus |
| `data` | required | The plaintext |
| `padding` | `pkcs1` | `pkcs1` (what JSEncrypt uses), `oaep-sha1`, `oaep-sha256` |
| `encoding` | `{ data: "utf8", output: "base64" }` | As above |

It uses random padding: the same input gives a different result every time, which is normal.

### Others

| Function | Description |
|---|---|
| `crypto.randomBytes(n, encoding?)` | `n` (1 to 1024) random bytes, hex by default: for nonces and device ids |
| `crypto.convert(text, from, to)` | Encoding conversion: `crypto.convert(hexText, "hex", "base64")` |

## `storage`: plugin storage

The plugin's own persistent key-values, isolated by plugin id (plugins cannot see each other's), kept across app restarts and plugin updates and **deleted when the plugin is removed**. Use it for login state, refreshed tokens and directory caches.

| Function | Description |
|---|---|
| `storage.get(key)` | A string, `null` when absent |
| `storage.set(key, value)` | The value **must be a string** (`JSON.stringify` objects first, otherwise it throws `TypeError`); the write takes effect immediately (later `get`s and other calls see it) and is flushed to disk when the call ends (any number of writes in one call write the file once) |
| `storage.remove(key)` | Removes one entry |
| `storage.keys()` | An array of all keys |

Keys and values together are limited to 256 KB per plugin, and `set` throws "The plugin storage is full (at most 256 KB)" beyond that. Storage is synchronous.

A cache with a time to live:

```js
async function cached(key, ttlMs, load) {
  const hit = storage.get(key);
  if (hit) {
    const { at, value } = JSON.parse(hit);
    if (Date.now() - at < ttlMs) return value;
  }
  const value = await load();
  storage.set(key, JSON.stringify({ at: Date.now(), value }));
  return value;
}

const token = await cached("token", 50 * 60 * 1000, refreshToken);
```

Note: several calls of the same plugin may run at once and they read and write the same storage, so a later write overwrites an earlier one. Do not count on nobody stepping in between a read and a write; data where overwriting does not matter, such as caches, is the best fit.

---

## `cache`: in-memory cache

Put "results just computed" here and the next call uses them directly: with a time to live, shared across calls and plugin threads, in memory only (no disk on read or write), cleared when the app restarts.

| Function | Description |
|---|---|
| `cache.get(key)` | The value (a string) while it is valid, `null` when absent or expired |
| `cache.set(key, value, seconds)` | Stores a string for `seconds` seconds (at most one day); a value that is not a string throws `TypeError`, a time to live that is not positive throws; an entry over 1 MB is not stored |
| `cache.remove(key)` | Removes it |

```js
// Apple CMS: search results already carry each video's lines, keep them for ten minutes for the detail call that follows
// (saving one request per candidate when the user taps play)
for (const v of items) cache.set(`detail ${api} ${v.id}`, JSON.stringify(v), 600);
// Look in the cache first in detail
const hit = cache.get(`detail ${api} ${id}`);
if (hit) return JSON.parse(hit);
```

- Isolated per plugin: other plugins cannot see it; several instances of the same plugin (several resource sites) share it, so put the instance URL in the key; when the same URL gives different content per account (WebDAV and SMB directory listings) also put a digest of the account in the key (never the password itself);
- 8 MB across all plugins, each item counted by its key and value plus about 256 bytes; when full, the least recently used go first, down to nine tenths at once: **a miss is always possible**, fetch the data as usual then;
- The division of labour with `storage`: what must survive a restart (login tokens) goes into `storage`; what can be recomputed and only saves a request goes into `cache`;
  when a whole HTTP response can be reused as is, a `cache: seconds` on the request (see "Caching" above) is less work.

## `smb`: SMB shares

Windows shared folders and NAS boxes on the LAN (SMB 2/3, no SMB1). Write the URL as `smb://host[:port]/share/path`, percent-encoding Chinese and the like by the URL rules (`encodeURIComponent` each level); the host must be in `@hosts` (use `*` when the user fills the address in).

| Function | Description |
|---|---|
| `smb.list(url, { username?, password? }?)` | Lists a directory: `[{ name, dir, size }]`, sorted by name, without `.` and `..`, at most ten thousand entries; without a user name it logs in as a guest. After the server refuses a login, the same user name and password are not tried again for 10 minutes: the call fails at once with the login reason (Windows locks an account after 10 failures in 10 minutes by default). Failures throw a reason in the app's language ("SMB sign-in failed: wrong user name or password", "The SMB share has no such file or directory", "Cannot reach the SMB server: ...") |

```js
const entries = await smb.list("smb://192.168.1.10/%E5%BD%B1%E8%A7%86/", { username: config.username, password: config.password });
// [{ name: "The Shawshank Redemption (1994).mkv", dir: false, size: 8589934592 }, { name: "Reply 1988", dir: true, size: 0 }]
```

Reading files does not happen here: an episode carries an `smb://` URL and the account goes into the `headers` as `Authorization: "Basic " + util.base64Encode(user + ":" + password)` (as with WebDAV, never in the URL: URLs end up in playback history and download records), and the host reads it for playback, downloads and casting. External subtitle URLs may be `smb://` too. Every call connects to the server (one connection shared by the same server and user) and the listing is put into `cache` for a few minutes. The complete example is the built-in SMB plugin `ext/ntv-native/plugins/smb.js`.

## `media`: media recognition

Storage-like playback sources such as cloud drives, WebDAV and SMB only have file names. The recognition rules live in the host (Rust, `domain/naming`) so every plugin shares one implementation that improves together; plugins only list directories.

| Function | Description |
|---|---|
| `media.parseName(name)` | One file or folder name → `{ title, aliases, year, season, episode, part, version, extra, video }`; `title` is an empty string when no title can be recognized |
| `media.classify(folder, entries)` | One directory level → `{ works, folders, subtitleFolders }`: `folder` is the name of this directory (an empty string at the root), `entries` is `[{ name, dir?, size?, folder? }]` (other fields are allowed and passed through untouched); `folders` are the subdirectories to descend into and `subtitleFolders` are the indexes in `entries` of subtitle folders (`Subs`, `字幕`); files inside a subtitle folder carry `folder` (the index of that subtitle folder), see "External subtitles" below |

Forms `parseName` recognizes:

- Release names: `生化危机：爆发夜.Resident.Evil.2026.2160p.WEB-DL.HDR.DV.mkv` → title "生化危机：爆发夜", alias "Resident Evil", 2026, version "4K 杜比视界"; the title runs up to the first season/episode marker, release tag (resolution, source, codec, audio, HDR) or Chinese tag (中英双字, 国语, 高码率, 蓝光原盘, 全16集, ...);
- Years: standalone or in brackets; digits inside a title do not count ("请回答1988", "流浪地球2"), and with two years the later one wins ("Blade Runner 2049 2017");
- Seasons and episodes: `S01E02`, `1x02`, `E02` / `EP 02`, 第二季 / 第3集 / 第五期, `Season 2`, a fansub group's `[120]`, `Show - 01`, a file name that is only a small number (`05.mp4`); parts: `CD1`, `Part 2`, （上）/（下）;
- Site adverts (`【xx网 www.xx.com】`, `[电影天堂www…]`), fansub group and category tags (`[GM-Team][国漫]`) are removed; whatever is inside 《》 is the title; a split anti-censorship form such as "【标.准.人】" is joined back into "标准人"; a leading alphabetical filing prefix such as "H 好搭档" is removed;
- Mixed Chinese and English is split: the Chinese part is the title and the English part goes into `aliases` (used for scraping when the title finds nothing);
- `extra`: trailers, bloopers, samples; `video`: the extension is one of the 22 recognized video/disc extensions (including `m2ts`, `vob`, `rmvb`, `wmv`, `iso`, etc.).

The `works` of `classify` are the recognized videos:

```js
{
  key: "m:生化危机爆发夜:2026",  // the identity within this directory: written into the video id, found again by
                                 // classifying the same directory when the detail is opened
  kind: "movie",                 // "movie" | "tv"
  title: "生化危机：爆发夜",     // series carry "第N季" (scraping reads the season from it)
  aliases: ["Resident Evil"],
  year: "2026",
  season: null,
  lines: [                       // one line per version, higher quality first (within the same resolution HDR10, SDR, Dolby Vision)
    { name: "4K 杜比视界", files: [{ index: 0, name: "正片", subtitles: [{ index: 2, format: "ass", name: "简体中文", language: "zh-Hans" }] }] },
    { name: "1080P", files: [{ index: 1, name: "正片", subtitles: [] }] },
  ],
}
```

- When the file name has no recognizable title (`2026.2160p.WEB-DL.mkv`, `第05集.mp4`) the folder name is used; when only one video is recognized in a directory and the folder name looks more like a title (it has a year or a release tag, it is Chinese while the file name is not, or one contains the other) the folder's name becomes the title and the file's goes into the aliases. Filing folder names such as "电影", "影视" or "来自：分享" are not taken as titles;
- Series: videos with an episode number are merged into one per "title + season", ordered by episode in the line (episode names "第N集"), several versions become separate lines; movies: parts merge into one line ("第N部分"); samples and bloopers do not count;
- With a single version and no quality tag the line name is an empty string and the plugin uses its own name ("原画", "SMB");
- A season folder (`Season 1`, "第2季（2026）【共16集】") is one work: it carries `folder` (its index) and `context` (the name to pass to `classify` as `folder` when listing that directory, e.g. "好搭档 第1季 (2024)") and an empty `lines`;
- A directory containing `BDMV` (Blu-ray) or `VIDEO_TS` (DVD) is a disc itself: `disc: true` and an empty `lines`, the main feature found by the plugin in `BDMV/STREAM` (the largest `.m2ts`) or `VIDEO_TS` (the largest title set's `VTS_XX_[1-9].VOB` files, skipping menus);
- Bloopers, subtitles and system folders (`Extras`, `@eaDir`) are skipped.

### External subtitles

`classify` pairs the subtitle files in a directory across all 9 supported formats (`.srt`, `.ass` / `.ssa`, `.vtt`, `.sup`, `.sub`, `.idx`, `.smi` / `.sami`, `.ttml` / `.dfxp`, `.lrc`) with the videos and writes them into each file's `subtitles` in the lines: `{ index, format, name?, language? }`, Chinese first. When a VobSub `.idx` index and its matching `.sub` payload share the same stem in the same folder, only `.idx` is kept (the player fetches the companion `.sub` automatically), while standalone `.sub` text subtitles stay as is. The plugin turns `index` into the subtitle file's URL and puts it into the episode's [`subtitles`](source.md#detail-sourcedetail) (copy `format` as is: a cloud drive direct link has no extension to tell it from).

A subtitle finds its video by the following rules in order, and stops at the first that pairs it:

1. **Same name prefix**: the subtitle name starts with the video name (without its extension) and is followed by a separator or nothing (`电影.mkv` pairs with `电影.chs.ass` and `电影.srt`); when several videos match, the longest name wins (`S01E01.Extended`);
2. **Episode number**: an episode number is recognized in the subtitle name (`Show.S01E02.chs.srt`, `第02集.ass`, `02.chs.srt`) and it is paired with the same season and episode, all versions of it; with several shows in the directory the title (or an alias) must match too;
3. **The only movie**: when exactly one movie (not split into parts) is recognized in the directory, all remaining subtitles go to each of its versions (`Subs/2_English.srt`).

A tag at the end of the subtitle name becomes the language and display name: `chs` / `sc` / `简体` / `zh-CN` → 简体中文 (`zh-Hans`), `cht` / `tc` / `繁中` / `zh-TW` → 繁体中文 (`zh-Hant`), `chi` / `中文` → 中文 (`zh`), `eng` / `英文` → 英语, `jpn` → 日语, `kor` → 韩语; a bilingual tag such as `简英` or `chs&eng` is written as "简体中文 / 英语" and the language follows the Chinese one; an unrecognized note follows ("英语 SDH"); a leading number (`2_English`'s 2) is dropped; a subtitle with nothing written has no name (the player calls it "字幕 N").

**Subtitle folders**: the subdirectories in `subtitleFolders` (`Subs`, `Sub`, `Subtitles`, `字幕`) are not descended into. On detail, list them as well, append their files with `folder` (the index of the subtitle folder) set to `entries` and classify again; entries with `folder` are only used for pairing and do not count as videos. Only files directly inside a subtitle folder are used (no further levels):

```js
async function shelveWithSubtitles(dir, name) {
  const entries = await list(dir);
  const shelf = media.classify(name, entries);
  if (shelf.subtitleFolders.length === 0) return { entries, works: shelf.works };
  const all = [...entries];
  for (const i of shelf.subtitleFolders) {
    for (const e of await list(entries[i].url).catch(() => [])) if (!e.dir) all.push({ ...e, folder: i });
  }
  return { entries: all, works: media.classify(name, all).works };
}
```

`search` and `browse` do not need subtitles and need not list the subtitle folders.

It only computes and never goes online, at most 20000 entries at once. The built-in WebDAV and SMB plugins (`ext/ntv-native/plugins/webdav.js`, `smb.js`) and the `search`, `detail` and `browse` of [the Quark example](../../plugin-sdk/examples/quark/src/index.js) all use it.

## `console`: logging

`console.log` / `info` / `debug` (information), `console.warn` (warning), `console.error` (error) write to the app log with the prefix `ntv.plugin[plugin id]`. Arguments are joined with spaces and objects are written as JSON.

```js
console.log("list", id, { page, count: items.length });
// ntv.plugin[douban]: list movie_top250 {"page":1,"count":20}
```

Users never see the log; it is for developers (see [debugging](debugging.md#read-the-log)). Never print secrets from config items.
