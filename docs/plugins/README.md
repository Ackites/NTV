# NTV plugin development guide

NTV itself is only a framework: navigation, the player, playback history and favorites, the design system, the plugin runtime. **The home lists and media metadata, the playback sources, the resolution of web play pages and the UI theme are all provided by plugins.** The built-in Douban, TMDB (media library), Apple CMS, WebDAV, SMB shares (playback sources) and Liquid Glass (theme) are plugins too and follow the same contract as third-party ones.

A plugin is **a single JavaScript file** (an ES module) with a declaration block (the manifest) at the top and, after it, one exported object per extension point (`export const catalog = { ... })` holding that extension point's functions. Users subscribe to it by URL inside the app, with no app change and no rebuild.

## Contents

| Document | Contents |
|---|---|
| This page | What a plugin is, what it can do, write your first one in ten minutes |
| [Manifest](manifest.md) | Every field of the declaration block, validation rules, config items |
| [Host capabilities](host-api.md) | The global objects available in the sandbox: `http`, `util`, `html`, `crypto`, `storage`, `cache`, `smb`, `media`, `console`, `config`; limits, cancellation and errors |
| [Type definitions](../../plugin-sdk/ntv-plugin.d.ts) | TypeScript types for the global objects and each extension point's return values: editor completion and checking |
| [Media library `catalog`](catalog.md) | Home lists, media detail, search; how the home page is laid out |
| [Playback source `source`](source.md) | Playback source instances, matching by title, lines and episodes, playback request headers, external subtitles; cloud drives, WebDAV, SMB and the library |
| [Web resolver `resolver`](resolver.md) | Turn a web play page into a media URL |
| [Theme `theme`](theme.md) | Colors and the glass material (frosted glass, liquid glass shaders) |
| [QR code login `@login`](login.md) | "Sign in with a QR code": the code, polling the result, the credentials written into a config item; plugin level (on the plugin page) or instance level (each playback source signs in on its own) |
| [Publishing, subscribing and updates](publishing.md) | Hosting the plugin file, versions and permission confirmation, plugin repositories (indexes) |
| [Debugging and testing](debugging.md) | Run plugins from the command line on a computer, try them on a device, read logs, write automated tests, common errors |
| [Plugin SDK (`ntvp`)](sdk.md) | TypeScript across several files, bundled into one plugin file; scaffolding, checks, tests in the real sandbox against recorded responses, a dev server for the device, repository indexes |
| [`examples/quark/src/index.js`](../../plugin-sdk/examples/quark/src/index.js) | Example plugin: the Quark cloud drive (QR code login, the source resolving its own signed direct link, 4 connections with parallel ranges, renewing the link before it expires, transcoded quality lines, the library, external subtitles), kept running by automated tests. Real examples of the other extension points are the built-in plugins (see "Related code" at the end) |

## What a plugin can do

A plugin provides one or several **extension points** (the manifest's `@provides`):

| Extension point | The plugin exports | What the framework does with it | Built-in |
|---|---|---|---|
| `catalog` media library | `catalog.home`, `list`, `detail`, `search`, optionally `related` | The home page (the user picks one "home source") and the sections of the detail body, list pages, search | Douban, TMDB |
| `source` playback source | `source.search`, `detail`, optionally `validate`, `resolve`, `browse` | When "Play" is tapped, looks for the same title across all playback sources and lists lines and episodes; those exporting `browse` can be added to the library | Apple CMS, WebDAV, SMB shares |
| `resolver` web resolver | `resolver.resolve` | When an episode is not a media URL (a web play page and so on), turns it into a media URL with request headers before playback | — |
| `theme` theme | `theme.get` | Changes the color tokens and the glass material behind floating controls | Liquid Glass |

Testing a plugin-level config item (`@setting`) is the optionally exported top-level `validate()`. A plugin can provide several extension points at once, one exported object each, so same-named functions do not collide (see the [manifest](manifest.md#fields)).

A plugin **cannot** draw its own UI: every screen is drawn by the framework with its own components and the plugin supplies data (which sections the home and detail pages consist of, which layout each uses, theme colors and shaders and similar descriptions). That keeps the look consistent, and plugins never touch anything outside the UI.

A plugin can only use the few globals the host provides (see [host capabilities](host-api.md)): the network (only the hosts declared in the manifest), utility functions, the plugin's own storage, logging and the config items the user filled in. No file system, no other plugins' data.

## Write your first plugin in ten minutes

### 1. Write the file

Create `hello.js`:

```js
// ==NTVPlugin==
// @id          hello-catalog
// @name        你好媒体库
// @version     1
// @api         2
// @provides    catalog
// @description 最小的媒体库插件
// ==/NTVPlugin==

const MOVIES = [
  { id: "movie/1", kind: "movie", title: "The Shawshank Redemption", year: "1994", rating: 9.7 },
  { id: "movie/2", kind: "movie", title: "Farewell My Concubine", year: "1993", rating: 9.6 },
];

export const catalog = {
  home() {
    return [
      { id: "hot", title: "Trending", layout: "hero", list: "hot" },
      { id: "all", title: "All", layout: "posters", list: "all" },
    ];
  },
  list(id, page) {
    return { items: page === 1 ? MOVIES : [], hasMore: false };
  },
  detail(id) {
    return MOVIES.find((m) => m.id === id) ?? null;
  },
  search(keyword, page) {
    return { items: MOVIES.filter((m) => m.title.includes(keyword)), hasMore: false };
  },
};
```

Key points:

- The declaration block must consist only of `//` comment lines, from `// ==NTVPlugin==` to `// ==/NTVPlugin==`; `@id`, `@name`, `@version`, `@api` and `@provides` are required;
- The extension point's functions go into an exported object of the same name (here `catalog`) and may be synchronous or `async`; arguments and return values are JSON-representable values;
- The host normalizes the return value: entries without `id` / `title` are dropped individually without affecting the other entries on the page.

**Editor completion and checking** (optional, recommended): put [ntv-plugin.d.ts](../../plugin-sdk/ntv-plugin.d.ts) next to your plugin, add two lines at the top of the file (after the declaration block) and annotate the exported object:

```js
// @ts-check
/// <reference path="./ntv-plugin.d.ts" />

/** @type {NTV.Catalog} */
export const catalog = { home, list, detail, search };
```

VS Code and similar editors then complete the arguments of `http`, `util` and `html` and point out misspelled fields (`titel`), misplaced arguments and values that may be `null`. Both lines are comments and do not affect how the plugin runs. TypeScript 7 is strict by default, so untyped JS parameters report "implicitly has an 'any' type": add a `jsconfig.json` in the plugin directory with `{ "compilerOptions": { "strict": false, "strictNullChecks": true, "checkJs": true, "lib": ["ES2023"], "types": [] } }` (`lib` has no DOM: the sandbox has no `fetch` or `document`).

### 2. Try it on the phone

Put the file in a directory, start a static server on the computer and forward the port to the phone with adb:

```sh
python -m http.server 8092 --bind 127.0.0.1
adb reverse tcp:8092 tcp:8092
```

In the app go to "Mine → Plugins → Add plugin", enter `http://127.0.0.1:8092/hello.js`, confirm and then pick it under "Mine → Home source". Back on the home page you see the "Trending" and "All" rows.

After changing the file, bump `@version` and tap "Check for updates" on the plugin page to switch to the new version.

### 3. Go online

A real plugin calls APIs. Declare the hosts it needs in the manifest first, then use `http.get`:

```js
// @hosts api.example.com

async function list(id, page) {
  const data = JSON.parse(await http.get(`https://api.example.com/list/${id}?page=${page}`));
  return { items: data.items.map(toMedia), hasMore: data.page < data.pages };
}

export const catalog = { home, list, detail, search };
```

Hosts outside `@hosts` are always refused (every redirect hop is checked too). For an API key, declare it with `@setting` and let the user fill it in inside the app, read it from `config` and **never write the key into the plugin file**:

```js
// @setting API_KEY secret API key

const headers = () => ({ Authorization: `Bearer ${config.API_KEY}` });
```

### 4. Publish

Put the file anywhere reachable over http(s) (a GitHub repository, object storage, your own server) and hand the URL to users. Bump `@version` when you release a new version; adding a host makes users confirm once more. You can also build a [plugin repository](publishing.md#plugin-repository-index) that lists all your plugins behind a single URL.

## Design conventions

- **Stateless**: every call runs in a fresh environment, the module top level runs again each time and top-level variables are not kept between calls. Data that must survive calls (login state, tokens, directory caches) goes into [`storage`](host-api.md#storageplugin-storage). Keep only constants and function definitions at the top level and never issue requests there.
- **Error messages in both languages**: the app shows English or Chinese, so `throw new Error(i18n.pick({ en: "Reason", zh: "原因" }))`; the message is shown to the user as it is (prefixed with "plugin catalog.list failed: ").
- **Lenient in, strict out**: the host normalizes your return value (trims, fills defaults, drops invalid entries), but plugins should still provide clean, complete data: titles in the language used for matching against playback sources, the year as its own field.
- **Versions**: `@api` is the version of the plugin API (currently `2`) and must match the app's: a newer plugin asks the user to update the app, an older one asks to update the plugin.

## Related code

| Location | Contents |
|---|---|
| `ext/ntv-native/src/domain/plugin.rs` | Manifest parsing and validation |
| `ext/ntv-native/src/infrastructure/script/` | The sandbox runtime (QuickJS) and host capabilities |
| `ext/ntv-native/src/domain/{media,source,resolve,theme}.rs` | The format and normalization rules of each extension point's return values |
| `ext/ntv-native/plugins/` | Built-in plugins, also the real examples of each extension point: `douban.js`, `tmdb.js` (media library: home and detail sections, related recommendations, multiple seasons), `maccms.js` (playback source: GBK, XML, big integer ids, API fallback, lenient play string parsing), `webdav.js`, `smb.js` (storage-like playback sources: media recognition and subtitle pairing come from `media.classify`, library `browse`, auth headers), `liquid-glass.js` (theme: WGSL shader) |
| `plugin-sdk/examples/quark/src/index.js` | The example plugin: a cloud drive (private API, QR code login, `source.resolve` turning out a signed direct link, transcoded lines) |
