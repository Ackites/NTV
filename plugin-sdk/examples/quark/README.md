# Quark Drive — the example plugin

The Quark cloud drive as a playback source, and the SDK's worked example: a real plugin of some 600
lines with a QR code sign-in, its own signed direct links renewed before they expire, parallel ranged
transfer, cloud transcoding lines, the library and external subtitles. The plugin itself is explained
in [docs/plugins/source.md](../../../docs/plugins/source.md) ("cloud drives") and
[docs/transfer.md](../../../docs/transfer.md).

As a project it shows the engineering side:

```sh
npm install        # inside the NTV repository: see docs/plugins/sdk.md
npm run check      # tsc, the manifest, the lint, the size
npm test           # the real sandbox, offline against fixtures/
npm run dev        # rebuild on change and serve to a phone over adb
npm run build      # dist/quark-example.js, the file a user subscribes to
```

It is **one source file** (`src/index.js`): the parts share the login state, the cookie rotation and
the cache, so splitting them would buy nothing. A project of several files is shown by the
`catalog` template (`ntvp new … --capability catalog`), whose API client sits in its own module.

JavaScript with `// @ts-check` and JSDoc types, not TypeScript: it stays a plugin that needs no
build step, while still checked against `ntv-plugin.d.ts` by `npm run check`. A new plugin is better
off in TypeScript — that is what `ntvp new` scaffolds.

`fixtures/` holds the recorded API responses that `test/quark.test.mjs` replays offline (`npm test`);
they were written by hand against the API's shapes rather than recorded from a real account (the
drive needs a sign-in). The SDK's own test suite (`plugin-sdk/test/example-quark.test.mjs`) runs
`check`, `test`, and `build` against this project end to end.

`ntvp check` reports one warning here, and it is correct to leave it:

```
! su.quark.cn is requested in the code but not declared in @hosts
```

`su.quark.cn` is the address written **into the QR code** for the Quark app to open when it scans;
the plugin never fetches it. Declaring it would tell every user the plugin can reach a host it never
touches, so it stays out of `@hosts`. The check cannot tell a URL used as data from one that is
fetched, which is why this is a warning and not an error — the same warning catches a host you
really did forget to declare.
