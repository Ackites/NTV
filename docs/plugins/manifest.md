# Manifest

The declaration block at the top of the plugin file: who the plugin is, which extension points it provides, what it may access and what the user has to fill in. The app reads it when installing and updating and on **every call** (the call then decides which functions may be called, which hosts may be reached and which config items are handed over).

```js
// Other comments may precede the declaration block (copyright notes and so on)
// ==NTVPlugin==
// @id           my-dav
// @name         我的网盘
// @version      3
// @api          2
// @provides     source
// @description  把网盘目录里的视频当作播放源
// @hosts        *
// @setting      TOKEN secret 访问令牌
// @field        url url 目录地址
// @field        username text 用户名
// @field        original bool 原画优先
// ==/NTVPlugin==
```

Format rules:

- From `// ==NTVPlugin==` to `// ==/NTVPlugin==`, **every line in between must be a `//` comment**, otherwise "the declaration block may only consist of // comment lines" is reported;
- One field per line: `// @field value`, with at least one blank between the field name and the value;
- Repeatable fields (`@provides`, `@hosts`, `@match`, `@setting`, `@field`, `@option`) accumulate when written on several lines;
- Unknown fields are ignored (reserved for later API versions); comment lines that do not start with `@` are ignored and may be used as notes.

## Fields

| Field | Required | Description |
|---|---|---|
| `@id` | yes | Lowercase letters, digits, `-`, `_`, `.`. The same id means the same plugin: updates are recognized by it and storage and config items are kept under it. It must not collide with a built-in plugin (`douban`, `tmdb`, `liquid-glass`, `maccms`, `webdav`, `smb`) or one already added, subscribed or pasted. Do not change it after publishing |
| `@name` | yes | Display name |
| `@version` | yes | Positive integer. Compared when updating a subscription, **a new release must increase it** |
| `@api` | yes | Plugin API version, currently `2`, which must match the app's: a larger one asks the user to update the app, a smaller one asks to update the plugin (old API versions are no longer supported) |
| `@provides` | yes | The extension points provided: `catalog`, `source`, `resolver`, `theme`, space separated, at least one; an unknown one is an error |
| `@description` | no | A paragraph shown on the plugin page and in the add confirmation |
| `@hosts` | no | Hosts the script may reach, space separated. See "Hosts" below |
| `@imageReferer` | no | The Referer sent when loading images the plugin provides (posters, stills, avatars), must be an http(s) URL. Douban images return 418 without it |
| `@setting` | no | Plugin-level config item: `@setting name type description`. See "Config items" below |
| `@field` | no | Instance-level config item (**only for `source`**): `@field name type description` |
| `@option` | required for `select` items | One option of a `select` config item: `@option item value display name` |
| `@match` | required for `resolver` | Hosts of the URLs it can resolve, written like `@hosts` |
| `@login` | no | QR code login: `@login qrcode item`, where the item is the one the credentials are stored in (a declared text-like config item). With `@setting` the login happens on the plugin page, with `@field` when adding or editing a playback source. See [QR code login](login.md) |

A plugin can provide several extension points at once, e.g. a site that has metadata, plays video and ships a color scheme: `@provides catalog source theme`.

The functions of each extension point live in **an exported object of the same name**, the host calls them as "extension point.function name" (with that object as `this`); the plugin-level `validate` is exported at the top level. Same-named functions of several extension points (both the media library and playback sources have `search` and `detail`) therefore do not collide:

```js
export function validate() {}                         // plugin level: tests @setting (optional)
export const catalog  = { lists, list, detail, search, related };
export const source   = { search: findPlayable, detail: playableDetail, validate: checkSite };
export const theme    = { get };
```

The framework only calls a plugin when it declares the matching extension point; declaring one but not exporting the function it wants to call reports "the plugin does not export catalog.list". Same-named functions of several extension points (both the media library and playback sources have `search` and `detail`) stay apart, and the "one plugin, several extension points" test in `ext/ntv-native/src/application/runtime.rs` is exactly such a plugin.

A plugin providing several extension points takes one row in "Mine → Plugins" (the subtitle lists the capabilities it provides) and appears under each matching capability filter; a plugin repository index states them with `provides` (see [publishing](publishing.md#plugin-repository-index)).

## Other languages (`@name:en` …)

The app shows English or Simplified Chinese. A line whose key carries a language tag gives that language's text; where the app shows the language, the line takes the place of the unsuffixed one, and whatever has no such line keeps the unsuffixed text. Write the unsuffixed lines in the plugin's main language and add the others:

```js
// @name         豆瓣
// @name:en      Douban
// @description  豆瓣电影与剧集榜单
// @description:en Douban's movie and series rankings
// @setting      TOKEN secret 访问令牌
// @setting:en   TOKEN Access token
// @setting      REGION select 地区
// @setting:en   REGION Region
// @option       REGION cn 中国
// @option:en    REGION cn China
```

| Line | Gives |
|---|---|
| `@name:xx name` | The display name |
| `@description:xx text` | The description |
| `@setting:xx item label` / `@field:xx item label` | The label of an item declared by the unsuffixed line of the same key (its type and `?` come from there) |
| `@option:xx item value label` | The label of a declared choice |

`xx` is a language tag (`en`, `zh`); the app looks for its language's tag and then a shorter one (`zh` for `zh-CN`). A suffixed line naming an item or a choice the plugin does not declare is an error. The texts a plugin shows itself (section titles, error messages) follow `i18n.language` and `i18n.pick` (see the [host API](host-api.md#i18n-the-language)).

## Hosts (`@hosts`, `@match`)

| Written as | Matches |
|---|---|
| `example.com` | `example.com` itself and all of its subdomains (`api.example.com`, `a.b.example.com`) |
| `*.example.com` | The same (equivalent to omitting `*.`) |
| `*` | Any host |

- Case insensitive; ports and paths take no part in the comparison; only http / https are allowed.
- URLs are parsed according to the WHATWG URL standard before comparing (the same parse result is used for the actual request), so tricks like `https://evil.com\@example.com/` do not get through.
- Every redirect hop is checked again: an open redirect on a declared host cannot carry the request elsewhere.
- Without `@hosts` the plugin cannot go online at all.

**Use `*` with care**: when adding or updating, the user sees "can access: any host". Only plugins whose URL the user fills in anyway (WebDAV, self-hosted services) need it.

## Config items (`@setting`, `@field`, `@option`)

```js
// @setting  TMDB_TOKEN  secret   API read access token
// @setting  PROXY       url?     Proxy URL
// @setting  ADULT       bool     Show adult content
// @setting  REGION      select   Region
// @option   REGION      cn       Mainland China
// @option   REGION      us       United States
// @field    api         url      API URL
```

| Part | Rule |
|---|---|
| Name | Starts with a letter, then letters, digits, `_`. `@setting` and `@field` together must not repeat a name. In the script it is `config.name` |
| Type | See the table below; text-like types (`text`, `secret`, `url`) are optional when followed by `?` |
| Description | The label of the input, switch or option row; the name is used when omitted |

| Type | UI | When empty | The value the plugin gets |
|---|---|---|---|
| `text` | Input field | Required (`text?` may be empty) | A string (trimmed); an empty optional item is absent |
| `secret` | Hidden input, not echoed on the edit page | Same as above | Same as above |
| `url` | URL keyboard | Same as above | Same as above |
| `bool` | Switch | Off | `true` / `false` |
| `select` | A "choose one" row that opens the options on tap | The first option | The value of the selected option (a string) |

The options of a `select` are declared with `@option item value display name`, in the order written; the value is stored and handed to the plugin, the display name is for the user (the value when omitted). Changing a display name does not affect values users already picked, changing a value sends existing users back to the first option. `bool` and `select` always have a value, so they cannot take `?` and never make the plugin "needs configuration".

The difference between the two kinds of config item:

| | `@setting` plugin level | `@field` instance level |
|---|---|---|
| How many | One per plugin | One per playback source instance |
| Filled in at | "Mine → Plugins → plugin page" | "Mine → Playback sources → Add playback source" |
| Typical use | API tokens, accounts, content preferences, theme colors | Site API URLs, WebDAV directories, line preferences |
| Testing | The top-level `validate()` (optional), called when saving on the plugin page | `source.validate()` (optional), called by "Test and save" |
| Available to | All extension points | `source` only |

- When a required plugin-level config item is incomplete the plugin cannot be used as the home source, chosen as the theme or used for web resolution, and playback sources added with it are marked "unavailable".
- Values are stored only on the user's device and never enter the plugin file or the package. The script only sees the items **declared in the manifest**, see [host capabilities · config](host-api.md#configconfig-items).
- Both kinds of `validate` may return normalized values (a normalized URL, say): the host only adopts items declared at that level with a matching type (`bool` needs a boolean, `select` must be a declared option), see [playback source · validate](source.md#validate-test-the-connection-and-normalize-config-items) and [media library · validate](catalog.md#validate-optional).
- The switches and choices of a playback source instance can be changed directly under "Edit playback source" without testing again; text-like instance config items require deleting the instance and adding it again.

## Messages when validation fails

| Case | Message (after "Invalid plugin manifest: ") |
|---|---|
| No declaration block | No // ==NTVPlugin== block |
| No closing line | No // ==/NTVPlugin== end line |
| Code inside the block | The block may only hold // comment lines |
| Invalid id | @id should be lowercase letters, digits, -, _ and . |
| Missing name | No @name |
| Version not a positive integer | @version should be a positive integer / No @version (a positive integer) |
| Missing API version | No @api (the plugin API version) |
| API version too new | The plugin needs API version N and the app supports up to 2: update the app |
| API version too old | The plugin uses the old API version N and the app needs 2: update the plugin |
| No extension point | No @provides (catalog, source, resolver or theme) |
| Misspelled extension point | @provides does not know “xxx” |
| Bad config item name or type | @setting: a name starts with a letter and holds letters, digits and _ / @field api: the type should be text, secret, url, bool or select |
| `?` on a switch or choice | @setting ADULT: bool and select always have a default and cannot take ? |
| Bad option line | @option is written “setting value label” |
| Option without its config item | @option REGION: no such setting / @option REGION: only select settings have options |
| Duplicate option | @option REGION: the option “cn” appears twice |
| select without options | The select setting REGION declares its options with @option |
| Duplicate config item | The setting “api” appears twice |
| `@field` on a non-source plugin | @field is only for plugins providing source |
| Resolver without `@match` | A plugin providing resolver declares the addresses it resolves with @match |
| Referer is not a URL | @imageReferer should be an http(s) address |
| A language line for a missing item or choice | @setting:en TOKEN: no such item / @option:en REGION jp: no such choice |
| A language line without its label | @setting:en is written “name label” |
| A suffix that is not a language tag | Not a language tag: @name:english |
