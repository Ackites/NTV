# Plugin SDK (`ntvp`)

A plugin is one JavaScript file the app subscribes to by URL, and the smallest plugins are written
by hand (see [the guide](README.md)). The SDK is for the rest: writing a complex plugin in
**TypeScript across several files**, checking and testing it before anyone installs it, and
publishing it. It lives in [`plugin-sdk/`](../../plugin-sdk) and its command is `ntvp`.

Nothing here changes what a plugin is. `ntvp build` bundles the project into exactly the kind of
single file the app already runs; the manifest rules, the sandbox and the normalization are the
host's (`ext/ntv-native`), and the SDK calls the host rather than reimplementing it. A plugin can
still be written in one plain `.js` file with no SDK at all.

## What it gives you

| Command | What it does |
|---|---|
| `ntvp new <name>` | A new TypeScript project from a template (`--capability catalog\|source\|resolver\|theme`) |
| `ntvp build [target]` | Bundle the project into one plugin file (`dist/<id>.js`), with the declaration block kept and `@version` settable |
| `ntvp check [target]` | Type check (tsc), validate the manifest, lint the manifest against the code, and check the size — without running the plugin |
| `ntvp run [target] <call> [args]` | One call of the plugin in the real sandbox, printing the host's normalized result |
| `ntvp record [target] <call> [args]` | The same, saving the responses into `fixtures/` for offline runs and tests |
| `ntvp test [target]` | Build, check, then run the project's tests in the real sandbox |
| `ntvp dev [target]` | Rebuild on every change, bump `@version`, serve the plugin and set up `adb reverse` |
| `ntvp publish [target]` | The pre-publish checklist, and generate or refresh a plugin repository `index.json` |

## Requirements

- **Node 22+ or Bun.** The SDK uses only standard APIs and runs on both; `ntvp test` picks
  `node --test` or `bun test` to match the runtime it is started with.
- **The engine**, for `run`, `record` and `test` (not for `new`, `build`, `check` or `publish`).
  It is the host's command line plugin runner (`ntv-plugin`, the `cli` feature of `ext/ntv-native`).
  It is found in this order: `NTV_ENGINE` (the path of a binary); a cargo build, inside the NTV
  repository; otherwise the platform package `ntv-plugin-<platform>`, which installs along with the
  SDK (Linux, macOS and Windows on x64, plus arm64 on Linux and macOS). The packages are listed as
  `optionalDependencies`, so npm installs only the one matching the machine and skips the rest, the
  way esbuild and biome ship their binaries — an installed user needs neither Rust nor `NTV_ENGINE`,
  and a registry mirror works without any setup. The Windows package is named
  `ntv-plugin-windows-x64` rather than `ntv-plugin-win32-x64`: npm's spam filter refuses the `win32`
  suffix on a new unscoped package name. npm skips an optional dependency it cannot fetch rather
  than failing the install, so an install run in the minutes after a release, before the registry
  has caught up, can leave the engine package out: `ntvp run` and `ntvp test` then say it is not
  installed, and installing again picks it up. `build` and `check` need no engine at all and run
  anywhere Node or Bun does.

## Write a plugin in TypeScript

```sh
# Once the SDK is on npm:
#   npx ntv-plugin-sdk new my-site --capability source
# Until then, from a clone of the NTV repository:
cd plugin-sdk && npm install        # once, in the SDK (or: bun install)
node bin/ntvp.mjs new my-site --capability source --sdk .

cd my-site
npm install                         # or: bun install
npm run check
npm test
```

`ntvp new` lays out a project:

```
my-site/
  src/index.ts        the declaration block and the exported extension point
  src/…               more modules, imported by index.ts (bundled into one file)
  test/*.test.mjs     tests through the harness, offline against fixtures/
  fixtures/           recorded API responses (index.json maps each URL to its file)
  package.json        build / check / test / dev scripts
  tsconfig.json       ES2023 without DOM or Node, the host's globals typed
```

The declaration block stays at the top of `src/index.ts`; the extension point is exported from it,
typed by [`ntv-plugin.d.ts`](../../plugin-sdk/ntv-plugin.d.ts):

```ts
// ==NTVPlugin==
// @id my-site
// @name My Site
// @version 1
// @api 2
// @provides catalog
// @hosts api.example.com
// ==/NTVPlugin==
import { fetchList } from "./api.js";

export const catalog: NTV.Catalog = {
  home() { return [{ id: "hot", title: "Trending", layout: "hero", list: "hot" }]; },
  async list(id, page) { return await fetchList(id, page); },
  // …
};
```

### TypeScript, bundling and the sandbox

- **One file out.** `ntvp build` bundles every import with esbuild into one ES module — the file the
  app subscribes to. External packages are bundled in too, so the output never imports anything (a
  leftover `import` is a build error: the sandbox cannot load a second module).
- **No Node, no browser.** The sandbox is QuickJS: ES2023, and only the host's globals (`http`,
  `util`, `html`, `crypto`, `storage`, `cache`, `i18n`, `media`, `console`, `config`). The
  `tsconfig.json` has `lib: ["ES2023"]` and no `"dom"`, so `fetch`, `document` and `node:` modules
  are type errors, and importing a Node module fails the build with a hint to use the host's globals.
- **Types are stripped, not checked, by the build.** `ntvp build` only removes the types;
  `ntvp check` runs `tsc --noEmit` for the real type check. `ntvp test` and `ntvp publish` check
  first.
- **The declaration block is data, not code.** It is read from the entry, validated by the host's
  own rules, and written back as the first lines of the output (esbuild drops comments). `@version`
  can be replaced at build time (`--version`, and `ntvp dev` bumps it on every rebuild).
- **Stacks map back to the source.** `ntvp build` writes only the plugin file, no source map beside
  it. `ntvp test` and `ntvp run` build with a source map in a temporary directory and map a sandbox
  failure's stack back to your `.ts` lines.

## Check

`ntvp check` reports everything the app would hold against a plugin, before anyone installs it:

1. **types** — `tsc --noEmit` over the project (skipped for a single `.js` file with no tsconfig);
2. **manifest** — the declaration block by the host's own rules (the very same code the app uses,
   mirrored for offline use and kept in step by a conformance test);
3. **lint** — the manifest against the code: a host requested in the code but missing from `@hosts`,
   a declared `@hosts` nothing uses, `@provides` not matching the exported objects, an extension
   point missing a function the host needs, a `@login` without `login.start` / `login.poll`;
4. **size** — the bundle against the 512 KB the app accepts.

Errors fail the command; warnings do not, unless `--strict`.

## Test

A plugin is "give arguments, get JSON back", which suits offline testing well. Tests run in the
**real sandbox** through the harness, so they assert on exactly the data the app gets — the host's
normalized result, not a mock — and read their responses from recorded fixtures, so they need no
network.

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "ntv-plugin-sdk/harness";

const site = await plugin({ offline: true, fixtures: "fixtures/index.json", config: { api: "https://x/" } });

test("search finds the film", async () => {
  const page = await site.call("source.search", ["霸王别姬"]);
  assert.equal(page.items[0].title, "霸王别姬");
});

test("a missing config says what to fill in", async () => {
  const r = await site.tryCall("source.search", ["x"], { config: {} });
  assert.equal(r.ok, false);
  assert.match(r.error, /API address/);
});
```

`plugin(options)` builds the project once and returns a handle: `call(name, args, overrides)` runs
one call and returns the normalized result (throwing the reason the app shows on a failure), and
`tryCall(...)` returns `{ ok, value }` or `{ ok, error }` so a failure can be asserted on. Both carry
`log` — the plugin's `console` output and every request — with a failure's stack mapped back to the
sources (a failing `call` throws an `Error` carrying it too). Options given to `plugin()` (`config`,
`fixtures`, `offline`, `storage`, `language`) apply to every call, and the third argument of a call
overrides them for that call. A `config` name the manifest does not declare is refused (the app only
ever passes a plugin the items it declares, so a mistyped one in a test would otherwise just do
nothing). The `node:test` API is understood by both `node --test` and `bun test`.

### Fixtures

Record the real responses once, then run offline forever after:

```sh
ntvp record source.search 霸王别姬 --config api=https://site.example/api.php/provide/vod/
```

This runs the call against the real network and saves its responses into `fixtures/`, writing
`fixtures/index.json`. `ntvp run ... --offline --fixtures fixtures/index.json` and the harness's
`{ offline: true, fixtures: "fixtures/index.json" }` then answer from those files and fail any
request that was not recorded. A second `record` adds to the set.

```json
{
  "https://api.example.com/list?page=1": "001-api.example.com.json",
  "https://api.example.com/item/9": { "status": 404, "file": "002-api.example.com.json" },
  "http://api.example.com/old": { "status": 301, "location": "https://api.example.com/new" }
}
```

A 200 is just its file, which is also how one is written by hand; any other status says so. A
redirect keeps its target, so an offline run follows it hop by hop as the app does, and an error such
as a 404 keeps its status and body for a plugin that goes on from it. What another run might answer
differently is not recorded — a server error, a timeout, a rate limit — so it cannot freeze into the
tests (the log says what was skipped and why), and a success replaces an error recorded for the same
URL before it. Two limits remain, from a fixture being one exact URL's response: a request whose URL
changes every run (a timestamp, a random request id) never finds its file again, and no header but a
redirect's target is kept — `Set-Cookie` being a session credential that must not be committed with
the samples — so a step reading cookies cannot be replayed. Run those online, or against a local
server in the test, as the SDK's own tests do.

A QR code sign-in (`@login`) runs the same way, as `login.start` and then `login.poll` with the
session it gave, each poll returning the status and, once done, the config items to save:
`site.call("login.poll", [session])`.

## Two languages

The app shows English or Simplified Chinese, and a plugin speaks it too. There are three places
texts live, and the SDK checks all three:

| Where | How | Checked by |
|---|---|---|
| The texts the app shows **for** the plugin (its name, description, config item labels and choices) | `@name:en`, `@description:en`, `@setting:en`, `@field:en`, `@option:en` lines in the manifest ([manifest](manifest.md#other-languages-nameen-)) | `ntvp check` parses the manifest once per language its lines name and reports them (`✓ languages en`); a label naming an item that does not exist is an error |
| The texts the plugin shows **itself** (section titles, line names) | `i18n.pick({ en: "Trending", zh: "热门" })`, or `i18n.language` | your tests, with `language` |
| Failure reasons the user reads | `throw new Error(i18n.pick({ en: …, zh: … }))` | your tests, with `language` |

A call runs in the language of the page that made it, so the harness takes a `language` per call (or
for all of them), exactly as the app would, and the host's own messages follow it as well:

```ts
const titles = async (language) => (await site.call("catalog.home", [], { language })).map((s) => s.title);
assert.deepEqual(await titles("en"), ["Trending", "Movies"]);
assert.deepEqual(await titles("zh"), ["热门", "电影"]);
```

The `catalog` template ships with that test, and `ntvp run … --language zh` shows one call in a
language from the command line. Writing a text in one language only is not an error anywhere —
`i18n.pick` falls back to English and then to the first text given — so a test per language is what
catches a forgotten translation.

## Develop on a device

```sh
ntvp dev
```

rebuilds on every change, raises `@version` each time, serves the plugin at
`http://127.0.0.1:8092/<id>.js` and runs `adb reverse` so a phone or emulator reaches it. Add that
URL once in the app (Mine → Plugins → Add plugin); after that every save is picked up by "Check for
updates" on the plugin page. (This is the same loop as pasting a new version of a script, automated;
see [debugging](debugging.md).) It listens on the loopback address only — all `adb reverse` needs —
so nothing on your network can fetch the plugin; `--port` picks another port when 8092 is taken.

## Publish

A plugin is one file served over http(s) — a GitHub repository, object storage, your own server —
so publishing is uploading the built `dist/<id>.js`. `ntvp publish` runs the checks, then prints
what the app will ask the user (the name, version, capabilities and accessible hosts) and the
pre-publish checklist. Raise `@version` for every release; adding a host makes users confirm once
more.

For several plugins behind one URL, build them into one directory and generate a
[repository index](publishing.md#plugin-repository-index):

```sh
ntvp publish --index dist        # writes dist/index.json over the plugin files there
```

It fills each entry from the plugin's own manifest — name, capabilities, description and the texts
of every language that manifest carries — and keeps any hand-written fields (a `name:en` of your
own, a URL pointing elsewhere), so the index never drifts from the plugins. `--name` and
`--description` set the repository's own, which are kept once set. A `.js` file in the directory
that is not a plugin, or an `index.json` that is not valid JSON, stops it rather than being written
over. Serve `index.json` and the files from one directory; users add the index's URL.

## Releasing the SDK itself

Only for maintainers of this repository. The SDK and its engine are one release, and their versions
must not drift: the engine carries the manifest rules and the plugin API the SDK mirrors, so the
release pins the engine packages to the SDK's own version. They are added as `optionalDependencies`
at publish time ([`tools/platform-package.mjs`](../../plugin-sdk/tools/platform-package.mjs)
`--dependencies`) and never committed: `package-lock.json` cannot hold packages before they are
published, and `npm ci` refuses a `package.json` listing what its lock does not.

1. Raise `version` in `plugin-sdk/package.json` (and `ntvApi` when the plugin API itself changes),
   and the Quark example's `ntv-plugin-sdk` dependency to match (`examples/quark/package.json`; a
   test holds the two together);
2. Optionally first, and worth it for a first release or after changing the workflow: run **Plugin
   SDK** from the Actions tab on the branch. It builds every platform's engine and runs the tests on
   them, publishing nothing, so a broken platform shows before a version number is spent;
3. Tag `sdk-v<version>` and push it. [`.github/workflows/sdk.yml`](../../.github/workflows/sdk.yml)
   checks the tag against `package.json`, builds `ntv-plugin` for every platform, packs each into
   its platform package ([`tools/platform-package.mjs`](../../plugin-sdk/tools/platform-package.mjs)),
   runs the SDK's tests on the engine it just built, and publishes to npm: the engine packages
   first, then `ntv-plugin-sdk`.

The engine packages go first because the SDK's `optionalDependencies` point at that exact version,
so they have to be on the registry before anyone installs the SDK. **Nothing is published to the
Releases page**: that page is the app's APKs, and a release here would take the "Latest" marker the
README sends users to.

A release that fails part way can be finished with **Re-run failed jobs**: a package whose version is
already on the registry is skipped ([`.github/scripts/publish.sh`](../../.github/scripts/publish.sh)),
since npm never takes the same version twice, not even after an unpublish.

Publishing authenticates with [trusted publishing](https://docs.npmjs.com/trusted-publishers)
(OIDC), so no long-lived token is needed and provenance is attested automatically. Each package
needs a trusted publisher configured once on npm, with this repository, the workflow filename
`sdk.yml` and the environment `npm` (when, below).

### The first publish

A trusted publisher can only be configured on a package that exists, so the first release of a
package authenticates with a token instead ([`.github/scripts/npm-auth.sh`](../../.github/scripts/npm-auth.sh)
uses whichever is available, and prefers the token when both are):

1. On npm, **Access Tokens → Generate New Token** (granular): **Bypass two-factor authentication**
   checked (a workflow cannot answer a 2FA prompt), Packages and scopes **Read and write (publish
   and stage)** over **All Packages** (the packages do not exist yet, so they cannot be picked
   individually), Organizations **No access**, no IP ranges, and a short expiry;
2. `gh secret set NPM_TOKEN --repo Ackites/NTV --env npm`;
3. Tag and push as above. The run publishes all six packages with the token, without provenance;
4. Once they are out, delete the secret and the token at once
   (`gh secret delete NPM_TOKEN --repo Ackites/NTV --env npm`, and the token on npm): it can publish
   any package of the account without 2FA, and nothing needs it any more;
5. Shortly before the next release, configure a trusted publisher on each of the six packages:
   **Ackites** / **NTV** / `sdk.yml` / environment `npm`, with **npm publish** allowed (one made
   after 3 September 2026 otherwise allows only `npm stage publish`, and the workflow publishes
   directly). A trusted publisher has to be used within two days of being created or it expires, so
   make them the day of the release, then release. That release carries provenance;
6. Once it has published, set each package's **Settings → Publishing access** to **Require two-factor
   authentication and disallow tokens**, as npm recommends: from then on only this workflow, or
   someone signed in with 2FA, can publish it.

## Relation to the rest

- The type definitions, [`ntv-plugin.d.ts`](../../plugin-sdk/ntv-plugin.d.ts), are maintained with
  the host and are what both the SDK projects and [`tools/check-plugins.mjs`](../../tools/check-plugins.mjs)
  (which checks the built-in plugins and the Quark example) type against.
- The built-in plugins (`ext/ntv-native/plugins/*.js`) are single files, not SDK projects: they ship
  with the app and gain little from a build step. They are the real-world examples of each extension
  point, and the lint is tested to find nothing wrong with any of them.
- The engine (`ntv-plugin`) and its options are described in [debugging](debugging.md); `ntvp run`
  and `ntvp record` are thin, friendlier front ends to it, and read their arguments the same way:
  one that parses as JSON is that JSON (`2` a number), any other is text, so text made only of
  digits is quoted as JSON (`ntvp run source.search '"1988"'`). The target, when given, comes first:
  a project directory or a plugin file (`ntvp run plugin.js theme.get`). The harness needs none of
  this: its arguments reach the plugin as the JavaScript values given.
