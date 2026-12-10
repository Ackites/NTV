# Playback source `source`

A playback source plugin answers two questions: **do you have this media** (`search`), and **if so, how does it play** (`detail` gives the lines and episodes). The media library says "what to watch", the playback source says "where to watch it".

The real examples are the built-in plugins: WebDAV (`ext/ntv-native/plugins/webdav.js`: authentication, caching, playback request headers, the connection count option, the library), SMB shares (`ext/ntv-native/plugins/smb.js`) and Apple CMS (`ext/ntv-native/plugins/maccms.js`): GBK and XML sites, snowflake ids, falling back to `ac=videolist` when `ac=detail` is not supported, the various play string forms, and putting search results into `cache` so the `detail` that follows makes no request.

## Plugins and instances

One playback source plugin can be added as **several playback source instances**: Apple CMS is one plugin and each resource site is one of its instances; each directory of the WebDAV plugin is one instance.

- An instance's config items are declared with `@field` (e.g. `@field api url API URL`), filled in by the user under "Mine → Playback sources → Add playback source", and then named (the "source" button on the detail page shows that name). When the first `@field` is a choice (`select`) and no name is given, the display name of the selected option is used: for a plugin serving several cloud drives, make "which one" the first config item (`@field DRIVE select Cloud drive`) and picking "Aliyun Drive" names it "Aliyun Drive".
- The plugin-level `@setting` items (an account token, say) are shared by all instances and filled in once on the plugin page.
- Account credentials can come from QR code login (`@login qrcode item`, see [QR code login](login.md)): when the credential is a `@setting` item there is one account per plugin; when it is a `@field` item each instance signs in on its own, so one plugin can serve several cloud drives and several accounts of the same one.
- A plugin without `@field` (nothing to fill in when adding, such as the Quark cloud drive whose account is a `@setting`) has exactly one instance: it is created automatically on install and named after the plugin. It is marked "unavailable" while plugin-level config items are incomplete and becomes usable once they are filled in; after the user deletes it under "Mine → Playback sources" it can be created again from the "playback source" row on the plugin page (which says "no playback source added") or under "Mine → Playback sources → Add playback source": the name defaults to the plugin name and "Test and save" goes straight through. Once it exists, it is marked "added" in the add list and cannot be tapped.
- During a call, `config` holds the plugin-level config items plus the config items of **this one instance**.

Instances are ordered by their position in the list (a new one goes last, the user reorders rows by long press) and the earlier ones are preferred when matching automatically. The user can disable an instance: its settings are kept, it takes no part in matching and media remembered on it count as not remembered, so matching starts over. When the plugin is deleted or required plugin-level config items are incomplete, its instances are marked "unavailable" and skipped when matching.

## Exported functions

All inside the exported object `source` (they do not collide with the media library's `catalog.search` and `catalog.detail`):

```js
export const source = { search, detail, validate };
```

| Function | Returns | Called when |
|---|---|---|
| `search(keyword, page)` | `{ items: SourceItem[], hasMore }` | Matching a playback source and the "Choose playback source" page. `keyword` is the media's title or another spelling (the main title without the season, the original title, an alias, see below), already trimmed; `page` is always 1 for now |
| `detail(id)` | `SourceDetail \| null` | The detail of a candidate video; a previously remembered video is also fetched every time the detail page is opened (to list episodes and "Resume"). Return `null` when it is gone |
| `validate()` | The normalized instance config items, or nothing | "Test and save" when adding a playback source. See below |
| `browse(path)` | `{ folders?, items? } \| null` | Optional. The library: list one directory level, see "Library" below. Only a playback source exporting it can be added to the library |
| `resolve(url)` | `{ url, headers?, connections?, expiresAt?, subtitles? } \| null` | Optional. Before playing (downloading, casting) an episode marked `resolve: true`, turn its `url` into a media URL. See "Resolving your own playback URLs" below |

### validate: test the connection and normalize config items

When an instance is added the host calls `source.validate()` with the config items the user filled in:

- **Throwing** → the form shows "connection failed: reason" and nothing is saved;
- **Returning an object** → the **instance-level** config items declared in it are saved with the returned values (types must match: `bool` needs a boolean, `select` must be a declared option), items not returned keep what the user filled in. Use it to normalize what the user wrote, e.g. Apple CMS dropping the query string and `/at/xml/`, WebDAV adding the trailing `/`;
- **Returning nothing** (or not exporting `validate`) → saved as is.

Two instances of the same plugin with completely identical config items cannot both be added ("this playback source has already been added"); the comparison uses the normalized values, so normalizing equivalent spellings into one is important.

Plugin-level config items (`@setting`, an account token say) are tested by the top-level `validate()` when "Save" is tapped on the plugin page and have nothing to do with instances; the two kinds of `validate` each handle their own config items. The switches and choices of an instance are changed under "Edit playback source" without testing again.

```js
async function validate() {
  const base = config.url.replace(/\/*$/, "/");
  const r = await http.request({ method: "PROPFIND", url: base, headers: { ...auth(), Depth: "0" } });
  if (r.status === 401) throw new Error("wrong user name or password");
  if (r.status !== 207) throw new Error(`WebDAV returned HTTP ${r.status}`);
  return { url: base };
}
```

## Videos `SourceItem`

| Field | Required | Description |
|---|---|---|
| `id` | yes | Unique within the instance, a string or a number, handed back to `detail(id)` unchanged. It gets remembered (bindings, playback history), so it must stay the same for the same media |
| `title` | yes | The title. Keep it to the title itself where possible; the host understands forms like "第二季", "2", "(国语)", "[HD]" and "剧版", but the cleaner the title the more accurate the match |
| `year` | | The year (a string or a number). Equal is best, one year off still counts (with lower confidence), two or more years apart is not the same media (unless the external id matches) |
| `poster` | | The poster URL, shown on the "Choose playback source" page |
| `remarks` | | A note such as "8 episodes available" or "HD", shown under the poster |
| `kind` | | `"movie"`, `"tv"` (series, variety, animated series) or `"extra"` (not the main feature: commentary, trailer, bloopers); leave it out when unsure. Those that disagree with the media library's kind and `extra` ones are never chosen automatically |
| `aliases` | | Alternative titles: an array of strings (translations, Traditional Chinese titles, English titles and so on), compared just like the title |
| `ids` | | External ids: `{ douban: "35235320" }` with the same keys as the media library detail's `ids` (`douban`, `tmdb`, `imdb`). **The strongest evidence**: provide it when you can |
| `people` | | The names of directors and main actors, an array of strings; overlapping with the media library's cast raises the confidence |

`kind`, `aliases`, `ids` and `people` are only used for matching and never shown. Malformed entries (`null` or objects inside arrays) are dropped without affecting the video; an unknown `kind` counts as absent.

## Detail `SourceDetail`

The fields of `SourceItem`, plus:

```js
{
  id, title, year,
  lines: [
    {
      name: "Line 1",
      episodes: [
        { name: "Episode 01", url: "https://…/index.m3u8" },
        { name: "Episode 02", url: "https://…/share/abc", playable: false },
        { name: "Original", url: "https://dav…/a.mkv", playable: true, headers: { Authorization: "Basic …" } },
      ],
    },
  ],
}
```

| Episode field | Description |
|---|---|
| `name` | The episode name, e.g. "Episode 01" or "HD"; empty ones become "Episode N" |
| `url` | The playback URL: a media URL, or a web play page that has to go through the [web resolver](resolver.md) |
| `resolve` | With `true`, the URL is handed to this plugin's `source.resolve(url)` before playback (see "Resolving your own playback URLs" below); the `url` is then a form of your own (such as `fid:123`) and playability is not decided from the URL |
| `playable` | Whether it can be handed to the player directly. **When omitted it is decided from the URL**: http(s) or `smb://` with a path ending in `.m3u8`, `.mpd` (DASH), or any of the 22 video container/disc extensions (`.mp4`, `.m4v`, `.mkv`, `.webm`, `.mov`, `.flv`, `.f4v`, `.avi`, `.divx`, `.wmv`, `.asf`, `.rm`, `.rmvb`, `.mpg`, `.mpeg`, `.ts`, `.m2ts`, `.mts`, `.vob`, `.3gp`, `.ogv`, `.iso`). Write `true` for a URL without an extension that is really a video (common with cloud drive direct links) |
| `headers` | Request headers sent during playback (`Referer`, `User-Agent`, `Authorization`, `Cookie`), applied to the playlist and all segments. Names containing whitespace or colons and values containing newlines are dropped. On a redirect to another site (a different scheme, host or port) `Authorization`, `Cookie` and `Proxy-Authorization` are no longer sent |
| `connections` | How many connections to use for parallel ranges (1 to 8, 1 when omitted). Only effective for single files (mp4, mkv and so on). Write 4 for a cloud drive that throttles per connection (measured on Quark: about 10 Mbps per connection, about 300 Mbps with 4, and 8 get throttled instead). See [parallel ranged transfer](../transfer.md) |
| `key` | A stable identity of the file (the cloud drive file id, say). Write it when the episode gives a different signed direct link every time: the download cache, resuming and renewal recognize the same file by it. When omitted it is the episode URL, and an episode URL resolved through a `resolver` is already stable, so it is usually unnecessary |
| `subtitles` | External subtitles: `[{ url, name?, language?, format? }]`, listed with the embedded subtitles under the player's "Subtitles". `url` must be http(s) or an `smb://` URL in an SMB share and is fetched lazily on selection with this episode's `headers`; `name` is the displayed name (named after the language when omitted); `language` is a BCP 47 language code (`zh-Hans`, `en`, `lang` is accepted as a shorthand); `format` is one of 9 formats — `srt` (`subrip`), `ass` (`ssa`), `vtt` (`webvtt`), `sup` (`pgs`), `sub` (`microdvd`), `idx` (`vobsub`), `smi` (`sami`), `ttml` (`dfxp`), `lrc` — guessed from the URL's extension when omitted. Entries with an unrecognized format or a bad URL are dropped; VobSub `.idx`+`.sub` pairs sharing the same URL stem deduplicate to `.idx` (the player fetches the companion `.sub` automatically); duplicates are removed by URL, at most 20. ASS is rendered natively by `libmpv`'s `libass`, and text subtitles are automatically detected and normalized to UTF-8 (GB18030/GBK, Big5, Shift-JIS, EUC-KR, UTF-16, Windows-1252). When a subtitle cannot be fetched or parsed it is simply absent and playback is unaffected; subtitle files are never cached by downloads. Episodes marked `resolve` may also provide them in the return value of `resolve` (signed URLs are often renewed together with the video), which takes precedence |

Normalization by the host:

- Episodes without a URL are dropped; lines without episodes are dropped; empty line names become "Line N";
- A line's `playable` is computed by the host from its episodes (plugins need not write it);
- **Lines that can play directly come first**, the rest keep the plugin's order;
- A detail without `id` or `title` is an error.

## How the framework uses it: matching and playback

When the user taps "Play" on a media detail page:

1. With a **remembered playback source** (chosen automatically or manually before: instance id + video id) whose media still has a playable line → use it directly;
2. Otherwise look **on all enabled and available instances at the same time**. On each instance:
   - **Search**: call `search(keyword, 1)` with a few keywords in order: the title as is → the main title without the season, brackets and release tags ("庆余年 第二季" → "庆余年") → the main title before the colon ("碟中谍7：致命清算" → "碟中谍7") → a Chinese alias from the media library; one that contains a previous keyword is skipped, at most 3 calls. A strong match stops further searching; if the first keyword throws, this instance counts as failed;
   - **Scoring**: each video is compared with the media library's: external ids (`ids`), title and aliases (ignoring whitespace, punctuation, full-width versus half-width and zero-width characters, understanding the various season notations, release and quality tags and a trailing year), year, kind (`kind`) and people (`people`). A different season, a year two or more apart (with different ids), a movie versus a series mismatch and `extra` ones are excluded. It is split into **strong matches** (same title and year, or the same id, and so on) and **weak matches** (a year off by one, the title only spelled differently, and so on);
   - **Detail**: the matching ones are sorted by confidence and the `detail` of the first **3** is fetched at the same time; the first one with a **playable line** means this instance found it;
   - The **list order** of instances decides: an instance earlier in the list that finds a strong match wins **without waiting for the later ones** (slow or timing-out sites cannot hold up playback); when the earlier one has not finished yet it is waited for. Without any strong match the earliest weak match is used. Once it is decided all remaining lookups are cancelled;
3. Found → remembered and played directly; not found → the button becomes "Choose playback source" and the user sees each instance's results on that page (searched with the same keywords, by default only the matching ones sorted by confidence, with a switch to all results) and picks one, which is remembered; all instances failing → "Search for a playback source again".

"Can play" does not only look at `playable`: an episode URL inside the `@match` of an installed [web resolver](resolver.md) plugin also counts as playable.

The playback page lists the episodes of the selected line; switching lines stays on the same episode where possible. Playback history is recorded per media (the same entry even after switching the playback source), and on resume the line is found by **name** and the episode by **name or index** on the new source. Keep line and episode names stable.

## Resolving your own playback URLs `resolve`

Some URLs cannot be given in advance: a cloud drive's download direct link is signed and expires within hours and is different on every request; some need a login state to obtain. In that case an episode is marked `resolve: true` and its `url` is a **stable** form that lets you recognize the file (such as `fid:file id`), and you export `source.resolve`:

```js
// In detail
episodes: files.map((f) => ({ name: f.name, url: `fid:${f.fid}`, resolve: true, connections: 4 }))

async function resolve(url) {
  const fid = url.slice(4);
  const link = await getDownloadLink(fid); // asks the cloud drive API with the login state
  return { url: link, headers: { Cookie: cookie(), Referer: "https://pan.example.com/" } };
}
export const source = { search, detail, resolve };
```

- It is only called when this episode is really played (downloaded, cast), not for every episode while listing them;
- During the call `config` holds the plugin-level config items plus the config items of **this one instance**, just as with `search` and `detail`;
- Returning `null` or throwing: the playback page shows "playback failed: ..." and the user can retry (which calls it again);
- **Renewal**: when the resolved URL expires during playback, download or casting (401 / 403 / 410) the host calls `resolve` again and continues from where it broke off, without interrupting playback;
- **Renewing early**: when you know when the URL expires (signed direct links usually carry `Expires`), return `expiresAt` (a millisecond timestamp) and the host swaps in a new URL one minute before it expires so playback never stutters: `return { url: link, headers, expiresAt: Number(expires) * 1000 }`;
- The `url` is the identity of the file: the download cache, resuming and renewal all recognize it (independently of the ever-changing direct link), so it must be stable;
- The division of labour with the [web resolver](resolver.md): `resolve` turns out **your own** URLs (only you understand them and they need your login state); the web resolver handles web play pages from **any playback source** by site host, installed and ordered by the user.

## Cloud drives, WebDAV and SMB

The built-in WebDAV plugin (`ext/ntv-native/plugins/webdav.js`) and SMB plugin (`ext/ntv-native/plugins/smb.js`) are complete examples of this kind of playback source, the key points being:

- The URL is filled in by the user, so `@hosts *`; when adding, the user sees "can access: any host". Each directory (share) is added as one instance with its own account, so several NAS boxes and several accounts can be used at once.
- Authentication: `Authorization: "Basic " + util.base64Encode(user + ":" + pass)`, the account and password declared as `@field` (one per directory) or `@setting` (shared by all directories), `secret` ones never echoed; the user name may be empty (public directories, SMB guests) and no auth header is sent then. WebDAV servers that only accept Digest must be told apart with a clear reason (the host only sends Basic) rather than reported as "wrong password".
- Listing: `http.request({ method: "PROPFIND", headers: { Depth: "1" } })`, status 207, reading `response` / `href` / `collection` with `util.parseXml`. The directory itself is in the listing too and every server encodes `href` differently (Chinese encoded or not, different case), so recognize it by the **decoded path**; `decodeURIComponent` throws on a bare `%` in a file name, so catch that.
- Episodes must carry the same `headers`: the player needs to authenticate when fetching the video too.
- Put directory listings into `cache` for a few minutes: matching looks up many videos concurrently. Put the URL and a digest of the account in the key: instances of the same plugin share the `cache` and the same URL may be added several times with different accounts (different permissions), so an instance that is not logged in or has a wrong password must not get a listing made by another account.
- **Finding videos**: storage has no search API, so directories have to be listed. The root directory alone misses videos inside category folders ("电影/肖申克的救赎/"); the built-in plugins list level by level from the root (at most 3 levels and 24 directories, concurrent within a level), expand the folders whose names match and classify them (at most 5), and videos recognized in that level whose title matches count too.
- **Recognition is the host's [`media.classify`](host-api.md#mediamedia-recognition)**: list one directory level and hand it over together with the directory's name to get the recognized videos (title, aliases, year, season, one line per version, episodes ordered) and the subdirectories to descend into. Do not write your own title regexes: mixed Chinese and English, file names with only a year and a quality tag, season folders and discs are all recognized there, shared by every plugin and improved together. A video `id` records its directory, the video's `key` and the directory name used for classification, and `detail` lists the same directory and classifies it again with the same name to find that video by `key`; a season folder's (`folder`) `id` records that subdirectory and its `context`.
- **External subtitles are `media.classify`'s job too**: it pairs the subtitles in a directory with the videos (same name prefix, by episode number, Subs / subtitle folders, everything goes to the only movie, recognizing language and display name) and the plugin turns the `subtitles` indexes into URLs in `detail`; subtitle folders have to be listed and classified once more in `detail` (see [external subtitles](host-api.md#external-subtitles)). WebDAV and SMB subtitle URLs can be used directly (with the episode's auth headers); for a cloud drive that needs signed direct links, `detail` records the paired subtitles in `cache` and `resolve` renews them together with the video URL and returns them in `subtitles` (what the Quark example does).
- Quark, Aliyun and other cloud drives do not offer WebDAV themselves; they can be mounted through AList / OpenList to get a WebDAV URL, but talking to the cloud drive's own API is better (`http.request` with POST, reading `setCookie`, signing with `util.hmac`), keeping the login state in `storage`. The complete example is [examples/quark/src/index.js](../../plugin-sdk/examples/quark/src/index.js) (the Quark cloud drive):
  - Search uses Quark's own full-drive search, so files are found no matter how deep they are (paging with `_page`, inspecting at most the first 500 entries: with many same-named subtitles and screenshots the video may sort behind the first page): folders whose names match are listed and handed to `media.classify` (several seasons inside a series folder and several versions inside a movie folder are all recognized), and scattered videos are grouped by their folder ("韩剧/机智的医生生活.S01E01.mkv" becomes one show);
  - The episode URL is `fid:file id` with `resolve: true` and the same plugin's `source.resolve` turns out the signed direct link before playback (see "Resolving your own playback URLs" above); when the link expires the host resolves it again without interrupting playback;
  - No `@field`: the playback source is created on install and works once the cookie is filled in;
  - `connections: 4`: mandatory for a cloud drive that throttles per connection, so that 4K discs play smoothly;
  - When a movie has several versions (4K HDR, 4K, Dolby Vision, 1080P) each version is one line, and the transcoded lines follow the first version;
  - Quality is expressed as lines: "Original" comes first (choosing a source and resuming both take the first playable line), followed by "Super HD", "HD" and "SD" which are the cloud transcoding of the Quark web player (`/file/v2/play` on `drive-pc.quark.cn`; the client's `/file/v2/play/project` currently answers `plf_invalid`); their episode URLs are `play:quality:fid` also marked `resolve: true` and resolve to HLS whose m3u8 and segments both need the login cookie (412 without it), with the expiry time written in `auth_key` (3 hours); the first playback on Quark needs transcoding first (`21002`) and the plugin waits a dozen seconds and asks again; the levels depend on the membership tier, unavailable ones (`accessable: false`) are skipped, a missing level falls back one level and with none at all it says "please use the original"; discs and ISOs are not transcoded and get none of these lines. The player's "Quality" setting only covers the levels inside one source (an HLS master playlist, DASH); for a cloud drive where each level is its own URL, lines are how you express it;
  - The cookie is a `@setting`, obtainable by QR code login (`@login qrcode COOKIE`, see [QR code login](login.md)) or pasted by hand; when the API rotates `__puus` it is updated in `storage` (and starts over from the new value when the user changes the cookie);
  - The `Expires` in the direct link is handed to the host (`expiresAt`) so it is renewed before it expires; API requests retry with backoff on network errors, 429 and 5xx, carrying the web player's `Origin`, `Referer` and the PC client's UA.
- SMB shares (Windows shared folders, NAS): the built-in `smb.js`, structured like the WebDAV one, listing directories with the host's `smb.list` (see [host capabilities](host-api.md#smbsmb-shares)); a Windows path the user writes (`\\host\share\dir`) is normalized into `smb://` in `validate`; episode URLs are `smb://host/share/path` with the account in an `Authorization: Basic` header (none for guests) and `playable` need not be written for video extensions; external subtitle URLs are `smb://` too.
- Blu-ray and DVD discs: an ISO image (Blu-ray UDF with `.mpls` multi-clip support, or unencrypted DVD UDF / ISO-9660) or a loose `.m2ts`/`.vob` is given as one episode directly (a URL without an extension is fine, the player recognizes it when playback starts); for disc folders (`media.classify` returns `disc: true` for directories containing `BDMV` or `VIDEO_TS`), the plugin finds the main feature — the largest `.m2ts` in `BDMV/STREAM` for Blu-ray or the largest title set's `VTS_XX_[1-9].VOB` files in `VIDEO_TS` for DVD (as WebDAV and SMB do).

## Library `browse`

The library scans the videos in a few directories the user picked, scrapes posters and facts by title from the home source (TMDB / Douban) and assembles a poster wall. A playback source must export `source.browse(path)` to be added to the library: resource sites (Apple CMS) that can only be searched and cannot list "what I have" do not export it.

```js
async function browse(path) {
  // path: an empty string is the root directory, otherwise a subdirectory path you produced yourself
  return {
    folders: [{ path: "d/123/电影", name: "电影" }],      // subdirectories to descend into
    items: [{ id: "w/123/m:肖申克的救赎:1994/电影", title: "肖申克的救赎", aliases: ["The Shawshank Redemption"], year: "1994", kind: "movie" }],
  };
}
```

- **List one level at a time.** The host uses it for two things: the directory picker descends level by level, and scanning descends from the selected directory (at most 8 levels and 2000 directories per playback source).
- **Recognize the videos in this level**: a video file is a movie; an episode folder (holding episodes) and a disc folder (holding `BDMV` or `VIDEO_TS`) are a work themselves and go into `items` rather than `folders`. Judge from the contents of this level only (the directory being listed) and do not list every subdirectory to decide: listing "剧集/请回答1988/" and finding only episodes there makes it a series in `items` with an empty `folders`.
- Videos use the same format as search results: `id` goes back to `detail`, `title` holds only the title itself, with the year and kind when they can be told (used for comparison when scraping); `aliases` holds the English title, the folder name and so on (used to search again when the title finds nothing in the media library).
- `path` is a form of your own (a cloud drive folder id, a WebDAV URL) and must be stable: the library remembers the directories the user picked by it and, when scanning, recognizes "this is another directory already added to the library" by it (nested directories, see below). Return `null` when the directory is gone.
- Put listings into `cache` for a few minutes: scanning lists one directory after another.
- Recognize videos with [`media.classify`](host-api.md#mediamedia-recognition): the `works` it returns are this level's videos and `folders` are the subdirectories to descend into (season folders and disc folders are already recognized as works and are not among them). Complete examples: [examples/quark/src/index.js](../../plugin-sdk/examples/quark/src/index.js) and the `browse` of the built-in `webdav.js` and `smb.js`.
- **Nested library directories** are handled by the host and need no work from the plugin: in the directory picker an already added directory shows "included" under it and cannot be added again; when a subdirectory was added first and a parent is added later, the parent's scan skips the subdirectory (it scans itself and counts its own videos); deleting such a subdirectory hands its videos to the parent (keeping the time added and the manually chosen media) and rescans the parent.

## Advice

- `search` must be fast: every "Play" calls it concurrently on all instances. When the search API already returns the lines, put the complete videos into `cache` for a few minutes so the `detail` that follows (called once per same-named candidate while matching) needs no request. Prefer an API search over fetching the whole list; when only a list is available (WebDAV, SMB), cache it and limit the levels and directories descended into.
- When nothing is found return `{ items: [], hasMore: false }` instead of throwing (a throw shows as "failed").
- When the site has a Douban id, aliases, cast or categories, hand them all over (`ids`, `aliases`, `people`, `kind`): same-named different versions (remakes, the series and the animated version, short dramas) are told apart by them, and very different spellings (only a translation) are recognized by the id. What the Apple CMS plugin does: `vod_douban_id` (0 meaning none), `vod_sub` split on `/`, commas and runs of whitespace, `vod_director` and `vod_actor`, `type_name` ("xx片" is a movie, "xx剧" and variety are series, commentary and trailers are `extra`, and animation is left out when unsure).
- When a series has several seasons, give each season as its own video (title and year of that season), which matches more easily than stuffing several seasons into one `detail`. When the media library has the whole show as one entry (TMDB) the user picks a season on the detail page and the framework compares the selected season's number and that season's year, searching "title season N" from season 2 on.
- For URLs that expire (signed direct links), fetch them in `detail`, or let a `resolver` fetch them before playback.
