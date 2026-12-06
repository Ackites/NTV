# QR code login `@login`

For plugins that need an account, such as cloud drives, the credentials (a cookie, a token) live in a config item. Asking the user to copy a cookie from a desktop browser is tedious, and they have to do it again once it expires. Declaring `@login qrcode item` adds a "Scan to sign in" button to the UI: it shows a QR code, the user scans it with the app on their phone and confirms, and the credentials are written into that config item, saved and tested. Filling them in by hand still works.

The complete example is [examples/quark/src/index.js](../../plugin-sdk/examples/quark/src/index.js) (the Quark cloud drive: scan with the Quark app and get a login cookie).

## Manifest

```js
// @setting COOKIE secret Cookie      the credentials from signing in are stored here (may also be filled in by hand)
// @login   qrcode COOKIE
// @hosts   drive.example.com login.example.com   the hosts used for signing in must be declared too
```

- `@login method item`: the only method for now is `qrcode`, anything else is an error; the item is the one the credentials are stored in and must be a declared text-like config item (`text`, `secret`, `url`).
- **The level of the config item decides where the sign-in happens**:

| The credential is declared as | "Scan to sign in" appears | Suits |
|---|---|---|
| `@setting` (plugin level) | On the plugin page, next to the config item | One account per plugin, as with the Quark cloud drive. A playback source plugin without `@field` creates its playback source on install and works once the code is scanned |
| `@field` (instance level) | On the add and edit playback source pages | One plugin serving several cloud drives, or several accounts of the same one: each playback source signs in on its own |

When the credential is plugin level and still missing, the "playback source" row on the plugin page and its playback source under "Mine → Playback sources" are marked "needs login".

### One plugin, several cloud drives

Write the cloud drives as instance-level choices and the credential as instance level too:

```js
// @field   DRIVE select Cloud drive
// @option  DRIVE quark Quark
// @option  DRIVE ali   Aliyun Drive
// @field   COOKIE secret Cookie
// @login   qrcode COOKIE
```

The user picks the cloud drive when adding the playback source and then taps "Scan to sign in"; while `login.start()` and `login.poll()` run, `config` holds the config items already filled in for this playback source (`config.DRIVE`) and the plugin takes that drive's QR code accordingly. After the scan is confirmed the host goes on to test (`source.validate`) and save, naming it after the display name of the selected option when no name was given ("Aliyun Drive", see [playback source · plugins and instances](source.md#plugins-and-instances)). When the credential goes stale, open the playback source under "Mine → Playback sources" and scan again; the new credential is only swapped in once it passes the test.

## Exported functions

Inside the exported object `login`: `export const login = { start, poll }`.

### `start()` → `{ qrcode, session, expiresIn? }`

Starts one QR code sign-in:

| Field | Description |
|---|---|
| `qrcode` | The text to encode as a QR code (usually a login page URL). The host draws the code, the plugin never deals with images |
| `session` | The session of this sign-in: handed back to `poll(session)` unchanged, in whatever form the plugin chose (a token from the server, say) |
| `expiresIn` | Optional, how many seconds until the QR code expires; without it the plugin says `expired` through `poll` |

### `poll(session)` → `{ status, values? }`

The host calls it every 2 seconds until the sign-in succeeds, expires or the user closes the panel (a call in flight is cancelled with it):

| `status` | UI |
|---|---|
| `waiting` | Waiting for the scan |
| `scanned` | Scanned, waiting for confirmation |
| `expired` | The QR code expired; the user taps "Refresh" to start over (calling `start` again) |
| `done` | Signed in: `values` holds the config items to write, e.g. `{ COOKIE: "..." }` |

- `values` are adopted by the same rules as `validate`: only items **at the same level** as the login declaration, declared and of a matching type are taken; when none of the declared items is there it is an error;
- After writing the config items the host tests the connection as if the user had tapped "Save" (plugin level) or "Test and save" (instance level);
- An occasional failed poll (a network hiccup) does not interrupt it; only three failures in a row show the reason and the user can retry;
- An unknown `status` counts as `waiting`.

```js
export const login = {
  async start() {
    const r = JSON.parse(await http.get("https://login.example.com/qr/token"));
    return { qrcode: `https://login.example.com/scan?t=${r.token}`, session: r.token, expiresIn: 120 };
  },
  async poll(token) {
    const r = await http.request({ url: `https://login.example.com/qr/state?t=${token}`, redirect: "manual" });
    const state = JSON.parse(r.body).state;
    if (state === "confirmed") {
      const cookie = r.setCookie.map((c) => c.split(";")[0]).join("; ");
      return { status: "done", values: { COOKIE: cookie } };
    }
    return { status: state === "timeout" ? "expired" : state === "scanned" ? "scanned" : "waiting" };
  },
};
```

## Advice

- For credentials that expire (short-lived ones rotated with responses), store the rotated value as described in [host capabilities · storage](host-api.md#storageplugin-storage); when a long-lived credential goes stale throw a clear reason ("the cookie is no longer valid, please scan again") and the user scans once more;
- Every host used for signing in (fetching the token, polling, exchanging for the cookie) must be declared in `@hosts`;
- The cookie exchange often redirects and sets a cookie on every hop: use `redirect: "manual"` and collect `setCookie` hop by hop (see `cookieOfTicket` in the Quark example).
