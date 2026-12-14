# Media library `catalog`

A media library plugin provides everything about finding media: the home page, list pages, search and media detail. The home page and the body of the detail page consist of **sections**: the plugin gives the arrangement and the data and the framework draws them with its own components. The user picks one media library plugin under "Mine → Home source" (Douban by default) and both the home page and search use it; playback history and favorites remember which plugin each media came from and go back to that plugin for the detail.

Playback is not the media library's business: when "Play" is tapped the framework takes the **title, year, aliases, external ids and cast** from the detail and looks for this media in the [playback sources](source.md). So give the title in the language used for matching where possible, give the year separately, and provide aliases (`aliases`) and external ids such as the Douban id (`ids`) when you have them, since same-named different versions and very different spellings are recognized by them.

The smallest example is in the [plugin development guide](README.md#write-your-first-plugin-in-ten-minutes); the real examples are the built-in `ext/ntv-native/plugins/douban.js` and `ext/ntv-native/plugins/tmdb.js`.

## Exported functions

All inside the exported object `catalog`:

```js
export const catalog = { home, list, detail, search, related };
```

| Function | Returns | Called when |
|---|---|---|
| `home()` | `Section[]` | The home page loads (reloaded after switching the home source or changing config items). See "Sections" below |
| `list(id, page)` | `{ items: Media[], hasMore }` | The list id given by a section or a category tile: a section takes page 1; the list page loads the next page when scrolled to the bottom. `page` starts at 1 |
| `detail(id)` | `MediaDetail \| null` | Opening a media detail; return `null` when there is no such entry (the page shows "no information found for this media") |
| `search(keyword, page)` | `{ items: Media[], hasMore }` | The Search tab: 0.5 seconds after typing stops. `keyword` is already trimmed and an empty keyword is never passed |
| `related(id)` | `Media[]` | Optional. The "Related" section of the detail page and "You may also like" on the home page (the recommendations of the 3 most recently watched and then favorited media, interleaved into one row, with watched and favorited ones removed). The row is hidden when it is not exported, returns an empty array or fails; entries with the same `id` are removed automatically, at most 30 are taken |

Any of them may be `async`. A wrong overall shape is an error (e.g. `list` returning an array: "the plugin returned invalid data: list should return { items, hasMore }"); a single invalid entry is only dropped.

When the plugin has `@setting` items (an API token, say), testing the connection uses the **top-level** exported `validate()`, not one inside `catalog`, see below.

## Sections `Section`

The home page (the return value of `home()`) and the detail body (the detail's `sections`) are both an array of sections, laid out top to bottom in array order:

```js
{ id: "hot",    title: "Trending",   layout: "hero",    list: "hot" }              // entries taken from list("hot", 1) on demand
{ id: "series", title: "Series",     layout: "posters", items: [Media, Media] }    // entries given directly
{ id: "cats",   title: "Categories", layout: "tiles",   items: [{ title: "Action", icon: "bolt", list: "action" }] }
{ id: "awards", title: "Awards",     layout: "facts",   items: [{ label: "Oscar", value: "Best Picture nominee" }] }
{ id: "notes",  title: "Trivia",     layout: "text",    text: "..." }
```

| Field | Description |
|---|---|
| `id` | Required and unique on the page (only the first of duplicates is kept). A string or a number |
| `title` | Required, the section title |
| `layout` | The arrangement, see the table below; `posters` when omitted or unknown |
| `items` | The section's data, in the format of the layout |
| `list` | Only for media layouts: the list id. The host calls `list(id, 1)` for the entries on demand and the section has a "See all" on the right that opens the list page (a poster grid that loads more when scrolled to the bottom) |
| `text` | Only for `text`: one paragraph (at most 5000 characters) |

| `layout` | Drawn as | Each item of `items` |
|---|---|---|
| `hero` | The large landscape still cards in the first home row (about 80% of the screen width); drawn as `backdrops` outside the first row | `Media` (or give `list`) |
| `posters` | A row of portrait posters (the default) | `Media` (or give `list`) |
| `backdrops` | A row of landscape still cards (`backdrop`, falling back to `poster`) | `Media` (or give `list`) |
| `tiles` | A row of colorful gradient tiles with an icon and a name, colors rotating by position; tapping one opens its list page | `{ title, icon?, list }`: `list` is the list id, `title` is also the list page's title |
| `people` | A row of people: round avatar, name and role | `{ name, role?, avatar? }` |
| `images` | A row of landscape images (16:9) | Image URL strings |
| `facts` | One card, one "label: value" per row | `{ label, value }`, the value may be a number |
| `text` | A paragraph, collapsed beyond 90 characters and expanded on tap | — (use the `text` field) |

Normalization: a section without `id` or `title` or without content (a media layout with neither entries nor `list`, any other layout whose entries are all invalid) is dropped; entries are normalized one by one and invalid ones dropped; at most 40 sections per page and 50 items per section.

**Where a tap goes**: a media entry opens its detail (in the same plugin), a category tile and "See all" open the list page. People, images and facts are not tappable. A section cannot take the user out of the app (no external links).

### How the home page is laid out

1. **The first row**: "Continue watching" when there is playback history; otherwise the **first `hero` section** (large landscape cards). With history it is drawn as a row of small landscape cards, in the same position.
2. With playback history or favorites, a "You may also like" row follows (assembled from `related`, see below).
3. The remaining sections in the order of `home()`. A media section that fails to load on demand shows "this row failed to load" with a "Retry".

`home()` only describes the arrangement, **do not go online in it**: the home page only starts drawing once it returns, entries are fetched by `list` on demand. Four to twelve category tiles are a good number.

### Icon names

`home` `search` `user` `play` `pause` `star` `history` `refresh` `grid` `list` `server` `gear` `alert` `more` `lock`
`tv` `film` `clapper` `sparkles` `mic` `heart` `sun` `bolt` `rocket` `smile` `ghost` `globe`

Common for categories: `tv` (series), `film` / `clapper` (movies), `sparkles` (animation), `mic` (variety), `heart` (romance, K-drama), `sun` (J-drama), `bolt` (action), `rocket` (sci-fi), `smile` (comedy), `search` (mystery), `lock` (crime), `ghost` (horror), `globe` (documentary, regions).

## Entries `Media`

| Field | Required | Description |
|---|---|---|
| `id` | yes | Unique within the plugin, a string or a number, handed back to `detail(id)` unchanged. May carry a type prefix (Douban uses `movie/1292052`) |
| `kind` | yes | `"movie"` or `"tv"` (series, variety and animation all count as `tv`); case insensitive |
| `title` | yes | The title. **Prefer the language used for matching**: it is searched for and compared in the playback sources. For series with seasons, include the season ("庆余年 第二季") |
| `originalTitle` | | The original title; the host drops it when it equals the title |
| `year` | | The year, a string or a number. Compared when matching playback sources |
| `rating` | | The rating, 0 to 10; values outside (0, 10] are dropped. The detail page shows it as "plugin name 9.7" |
| `poster` | | Portrait poster URL (2:3) |
| `backdrop` | | Landscape backdrop URL (16:9), used by the detail hero and landscape cards |
| `logo` | | A title logo on a transparent background; the detail page shows it instead of the large title when present |
| `subtitle` | | The card subtitle, e.g. "12 episodes available" |
| `overview` | | Synopsis |

## Detail `MediaDetail`

All the fields of `Media` (on the same level), plus:

| Field | Description |
|---|---|
| `genres` | Genres, an array of strings such as `["Drama", "Crime"]`; the detail page shows the first 4 |
| `countries` | Production countries / regions, an array of strings |
| `runtime` | The running time, e.g. `"142 min"` |
| `episodeCount` | The total number of episodes (a positive integer) |
| `directors` | Directors: `[{ name, role?, avatar? }]` |
| `cast` | Actors: `[{ name, role?, avatar? }]`, where `role` is the character name |
| `backdrops` | More landscape stills |
| `aliases` | Alternative titles: an array of strings (other translations, regional titles, Traditional Chinese titles and so on); those equal to the title or the original title are dropped. They are compared like the title when matching playback sources, and those with Chinese characters are searched for too |
| `seasons` | The seasons of a series (only when one entry covers the whole show and the seasons are listed in the detail, as with TMDB; Douban has one entry per season and does not need it): `[{ number, title?, year?, episodeCount?, poster? }]`. `number` starts at 1, season 0 (specials) and duplicate numbers are dropped, they are sorted by number; ignored for movies. With more than one season the detail page can select a season and matches playback sources by the selected season (its number and year), with playback history, downloads and the playback source choice kept per season |
| `ids` | External ids: `{ douban: "1292052", tmdb: "278", imdb: "tt0111161" }`, keys being lowercase site names. When a playback source video carries the same kind of id it is recognized as the same media (resource sites often carry the Douban id), which is the strongest evidence |
| `sections` | The sections of the detail body (below the playback area), see below; the default order of the built-in sections when omitted |

A detail without `id`, `title` or `kind` is an error ("detail is missing id, title or kind"). Before the detail loads the page shows the title, poster and backdrop already known from the card.

### The detail body `sections`

The top of the detail page (the large backdrop, title, metadata and genres) and the playback area (play, source, favorite, episodes) are fixed by the framework; the body below is an array of sections in the same format as the home page, with four **built-in sections** referenced by reserved `id`s:

| `id` | What it draws | Default title |
|---|---|---|
| `overview` | The synopsis (`overview`), collapsed beyond 90 characters | none |
| `people` | Cast and crew (`directors` first, then `cast`) | Cast & crew |
| `stills` | Stills (the first 12 of `backdrops`) | Stills |
| `related` | Related recommendations (`related(id)`, loaded separately) | Related |

```js
sections: [
  { id: "overview" },
  { id: "people", title: "Main crew" },                                  // a built-in section may rename its title
  { id: "collection", title: "Series", layout: "posters", list: "collection/10" },
  { id: "facts", title: "Facts", layout: "facts", items: [{ label: "Release date", value: "1994-09-23" }] },
  { id: "stills" },
  { id: "related" },
]
```

- **Without `sections`** (or when it is not an array): `overview`, `people`, `stills`, `related` in that order;
- **With it**: it is authoritative and **built-in sections not listed are not shown**; an empty array leaves the body empty;
- A built-in section takes its data from the detail itself: with no synopsis or no cast that block is not shown; a reserved `id` section only honours `title` and ignores the other fields;
- A section loaded on demand (given a `list`) shows a skeleton in place first and collapses entirely when it fails or is empty (unlike the home page it shows no retry);
- The order comes back with the detail and the page is laid out once, so nothing jumps when a section arrives later;
- `hero` is drawn as `backdrops` on the detail page.

## Normalization rules

After receiving the return value the host:

- trims strings and treats an empty string as absent;
- accepts `id` and `year` written as numbers;
- drops ratings outside (0, 10];
- **drops entries individually** that lack `id` / `title` or have an unknown `kind`;
- drops people without a name and empty strings inside arrays such as `genres`;
- treats a missing `hasMore` as `false`; paged results are deduplicated by `id` (APIs often repeat entries across pages).

## Images

Image URLs must be directly accessible. When a site only serves images with a Referer (Douban returns 418 without one) write `@imageReferer https://m.douban.com/` in the manifest: the framework sends it for every image this plugin provides (at most 6 at a time, one retry on failure, the most recent 300 cached).

## validate (optional)

When "Save" is tapped on the plugin page the plugin-level config items are stored first and then the top-level exported `validate()` is called: throwing means "connection failed: reason"; when it returns an object, the plugin-level config items declared there are stored with the normalized values (a token trimmed at both ends, say). Without an exported `validate` the settings are simply saved. Request the cheapest endpoint you have and turn errors such as an invalid token into clear messages:

```js
export async function validate() {
  await get("/trending/all/day?page=1"); // get already turns a 401 into "the read access token is invalid"
}
```

A media library plugin with incomplete required config items cannot be chosen as the home source (it is marked "needs configuration" in the list); when the user deletes the token the home page falls back to the default source.

## related (optional)

Recommendations for one media, entries in the same format as a list. Both the `related` built-in section of the detail page and "You may also like" on the home page use it. Return `[]` rather than throwing when there is nothing (a 404 for this title, say):

```js
async function related(id) {
  const [kind, sid] = String(id).split("/");
  try {
    const data = JSON.parse(await http.get(`https://api.example/${kind}/${sid}/recommendations`));
    return data.items.map((s) => media(s, kind));
  } catch (e) {
    if (e?.code === "HTTP" && e.status === 404) return [];
    throw e;
  }
}
```

The built-in Douban uses `/{kind}/{id}/recommendations`, TMDB uses `/recommendations` and falls back to `/similar` when it is empty.

## Advice

- About 20 entries per `list` page; `hasMore` must be accurate or the list page keeps loading forever.
- In `detail`, a request that is only a nice extra (cast, stills) should not fail the whole detail: degrade with `.catch(() => null)`.
- Do not go online in `home()` unless the catalogue itself comes from an API: the home page only starts drawing once it returns.
- In detail sections, data that needs an extra request (a series, other works by the director) should use `list` so the host loads it on demand and `detail` itself stays fast; extra facts (`facts`) can go straight into the detail.
- Give the same `id` for the same media in `list`, `search` and `detail`, otherwise playback history and favorites do not line up.
