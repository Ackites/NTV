# ntv-plugin-sdk

Scaffolding, build and test tools for [NTV](https://github.com/Ackites/NTV) plugins (plugin API
2). Write a plugin in TypeScript across several files, bundle it into the single file the app
subscribes to, and check and test it before anyone installs it.

The full documentation is [docs/plugins/sdk.md](https://github.com/Ackites/NTV/blob/main/docs/plugins/sdk.md)
([中文](https://github.com/Ackites/NTV/blob/main/docs_zh/plugins/sdk.md)); what a plugin is and what
it can do is [docs/plugins/README.md](https://github.com/Ackites/NTV/blob/main/docs/plugins/README.md).

```sh
npx ntv-plugin-sdk new my-site --capability source
cd my-site && npm install
npm run check      # tsc, the manifest, the lint, the size
npm test           # the real sandbox, offline against recorded responses
npm run dev        # rebuild on change, serve to a phone over adb
```

The first command names the package, `ntv-plugin-sdk`: its command is `ntvp`, but `npx ntvp` would
look the registry up for a package of that name instead. Inside a project the scripts run the
installed `ntvp`.

| Command | What it does |
|---|---|
| `ntvp new <name>` | A new TypeScript project from a template (`--capability catalog\|source\|resolver\|theme`) |
| `ntvp build` | Bundle into one plugin file (`dist/<id>.js`), declaration block kept |
| `ntvp check` | Type check, validate the manifest, lint it against the code, check the size |
| `ntvp run <call> [args]` | One call in the real sandbox, printing the host's normalized result |
| `ntvp record <call> [args]` | The same, saving the responses into `fixtures/` |
| `ntvp test` | Build, check, then run the project's tests |
| `ntvp dev` | Watch, bump `@version`, serve, `adb reverse` |
| `ntvp publish` | The pre-publish checklist, or `--index <dir>` for a repository index |

Runs on **Node 22+ or Bun**. `run`, `record` and `test` need the engine — the host's command line
plugin runner `ntv-plugin` — which comes from the platform package `ntv-plugin-<platform>` installed
along with the SDK (or from a cargo build inside the NTV repository, or from `NTV_ENGINE`); `new`,
`build`, `check` and `publish` need neither it nor a Rust toolchain.

## Contents

The directory in the repository, [plugin-sdk/](https://github.com/Ackites/NTV/tree/main/plugin-sdk).
The npm package holds the first three rows and `LICENSE`; the rest is for working on the SDK.

| Path | What it is |
|---|---|
| `ntv-plugin.d.ts` | The type definitions of the host's globals and every extension point's return values, maintained with the host |
| `bin/ntvp.mjs`, `src/` | The CLI: `src/commands/` one file per command, `src/manifest.mjs` the manifest rules, `src/lint.mjs` the checks of the manifest against the code, `src/engine.mjs` finding the engine, `src/harness.mjs` the test harness, `src/stack.mjs` mapping sandbox stacks back to the sources |
| `templates/` | The scaffolds: `common/` plus one directory per capability |
| `examples/quark/` | The worked example: the Quark cloud drive as a playback source, a real plugin of some 600 lines, laid out as a project (`src/index.js`, `fixtures/`, `test/`) |
| `tools/` | `platform-package.mjs` makes the engine's platform packages, `packed-smoke.mjs` installs the packed SDK outside the repository and runs it |
| `test/` | The SDK's own tests, including the manifest mirror's conformance with the engine and an end-to-end run of every template |

## License

Apache-2.0, like the rest of NTV ([LICENSE](LICENSE)).
