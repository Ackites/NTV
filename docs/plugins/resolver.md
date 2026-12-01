# Web resolver `resolver`

The episodes a playback source gives are not always media URLs: resource sites often have web play pages such as `/share/xxx`, `/play/xxx` or `.html`, and some lines are play pages of an official video platform. A web resolver plugin turns them, **by site host**, into URLs the player can play directly (plus the request headers it needs), **whichever playback source gave them**: for a play page of a given site one web resolver plugin works for every playback source; the user installs a few and orders them under "Mine → Web resolver" (that entry is hidden when none is installed).

A playback source's **own** URLs (a cloud drive's signed direct link, anything that needs a login state) do not go through the web resolver: the episode is marked `resolve: true` and the playback source plugin's own `source.resolve` turns it out, see [playback source · resolving your own playback URLs](source.md#resolving-your-own-playback-urls-resolve).

The snippet in the `resolve(url)` section below (pulling the m3u8 URL out of a play page) is the body of a complete resolver plugin.

## Manifest

```js
// @provides resolver
// @match    video.example.com        which URLs it can resolve (by host, written like @hosts)
// @hosts    video.example.com api.example.com   which hosts it may reach while resolving
```

`@match` and `@hosts` are separate: the first decides "which URLs are handed to me", the second "where I may go". A resolver that only matches and never goes online (pure string transformations) needs no `@hosts`. `@match *` hands every URL to it, which is generally not what you want.

## Exported functions

Inside the exported object `resolver`: `export const resolver = { resolve };`

### `resolve(url)` → `{ url, headers? } | null`

| Return | Meaning |
|---|---|
| `{ url, headers, connections?, expiresAt?, subtitles? }` | The media URL (must be http / https, otherwise an error), the request headers to send during playback, how many connections to use (1 to 8, the episode's `connections` when omitted, see [parallel ranged transfer](../transfer.md)), when the URL expires (a millisecond timestamp; when present the host swaps in a new URL one minute before), and external subtitles (written like the [episode's `subtitles`](source.md#detail-sourcedetail); when present they replace the episode's) |
| `null` | Cannot resolve: the playback page shows "playback failed: cannot resolve the playback URL: "plugin name" could not resolve this URL" |
| Throwing | Shows "playback failed: cannot resolve the playback URL: plugin resolver.resolve failed: reason" |

The user can tap "Retry", which calls `resolve` again.

```js
async function resolve(url) {
  const html = await http.get(url, { Referer: url });
  const m = /"url"\s*:\s*"([^"]+\.m3u8[^"]*)"/.exec(html);
  if (!m) return null;
  return { url: util.resolveUrl(url, m[1].replace(/\\\//g, "/")), headers: { Referer: url } };
}
```

## How the framework uses it

- Whether an episode can play: `playable` is true, **or** the URL's host is inside the `@match` of an enabled resolver plugin whose required config items are complete. So after installing a resolver, lines that were "not directly playable" take part in matching and show up on the playback page.
- Playing an episode: one that can play directly is handed to the player as is; otherwise it goes to the **first by priority** enabled resolver plugin whose `@match` matches. Priority and enabling are adjusted under "Mine → Web resolver" (long press a row to reorder, a switch to disable); untouched ones follow the install order and are enabled by default.
- Request headers: the episode's own `headers` are merged with the resolver's `headers`, the resolver's winning on conflicts.
- **Renewal**: when the resolved URL expires during playback, download or casting (401 / 403 / 410) the host calls `resolve` again for a new URL and continues from where it broke off (single files; the player does not reload). Signed direct links can be returned without computing their lifetime yourself.
- It is called once every time the episode is played (switching episodes and retrying included). When resolving is slow or rate limited, cache the result in `storage` per URL for a while yourself, keeping the signed URL's lifetime in mind.

## Advice

- `http.get` the page first and pull the URL out with a regex; URLs in the page are often relative or have `/` escaped as `\/`, so handle that with `util.resolveUrl`.
- The Referer and User-Agent the player needs are usually the same as when fetching the page, so remember to put them into the returned `headers`.
- Only resolve URLs you are sure you can handle: write a concrete host in `@match` so other sites' URLs do not land on you.
