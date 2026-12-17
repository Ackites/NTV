# Contributing

English · [中文](CONTRIBUTING.zh-CN.md)

Issues and pull requests are welcome, in English or Chinese. For a larger change, open an issue first to agree on the approach.

## Setting up

Windows, macOS and Linux all work. [docs/development.md](docs/development.md) lists the environment (nsh 0.10.0, rustup, the Android SDK, JDK 17, Node 22+) and the commands; [docs/architecture.md](docs/architecture.md) explains how the app is put together. After cloning, run `node tools/rust-lock.mjs` once before the first nsh command, so the app builds with the Rust dependency versions of `Cargo.lock`.

## Before opening a pull request

CI runs these on every pull request; run the ones your change touches first:

```sh
nsh check                                       # cargo check + tsc
nsh build                                       # what tsc cannot see (unknown class names, bare text in a View)
nsh test                                        # the app's crates' cargo test + the headless UI tests
node tools/rust-lock.mjs --check                # the Rust dependency versions built are Cargo.lock's (after changing them: --save)
node tools/check-plugins.mjs                    # plugin types
(cd plugin-sdk && npm ci && npm test)           # the plugin SDK (after changing plugin-sdk/ or the manifest rules)
node plugin-sdk/tools/packed-smoke.mjs          # the packed SDK outside the repository (after changing what it ships or how it finds the engine)
node tools/locales.mjs                          # translations complete and consistent
(cd ext/<crate> && cargo fmt --check && cargo clippy --all-targets -- -D warnings)
node ext/ntv-player/android/build-glue.mjs      # after changing android/java: commit the rebuilt AAR (CI compares it)
node ext/ntv-player/android/test-disc.mjs       # after changing android/java/.../disc, Texts or ByteRange
node ext/ntv-player/android/test-transfer.mjs   # after changing android/java/.../transfer
node tools/licenses.mjs                         # after changing dependencies: commit THIRD_PARTY_NOTICES.md and assets/licenses.json
node tools/release-notes.mjs <version>          # the release notes CHANGELOG.md gives that version (the release workflow uses them)
```

What CI cannot check, such as layout, animations and playback, has to be seen on an emulator or a phone: [docs/testing.md](docs/testing.md) describes how.

## Conventions

- **Commits**: English, `<type>: <what it does>` with `feat`, `fix`, `refactor`, `perf`, `test`, `style`, `chore` or `docs`; the body says why and how (the cause of a bug, measurements, pitfalls) in bullets.
- **Tests**: a fix starts with a test that fails without it; new behavior comes with tests. Rust test names are `snake_case` sentences of the behavior checked, Java ones `testCamelCase`.
- **Code**: identifiers and comments in English; keep modules focused and files small. The layering and the UI rules (controls only from `ui/`, layout constants from `ui/layout.ts`, no explanatory text on pages) are in [docs/development.md](docs/development.md#conventions).
- **Texts**: every text a user reads goes in `locales/<area>.json` with its English and Simplified Chinese and is read with `t()` ([docs/architecture.md](docs/architecture.md#languages)); `node tools/locales.mjs` checks them, and nsh types `t()`'s keys and arguments from them. The Rust crates read theirs with `tr!("area.key", name = value)` (`ext/ntv-i18n`) and the player's Java with `Texts.get("area.key", "name", value)`, which the same script checks.
- **Docs**: `docs/` is English and `docs_zh/` Chinese, page for page; a change updates both.
- **Built-in plugins**: raise a plugin's `@version` whenever its script changes.
- **Dependencies**: prefer what the project already uses; a new one needs a reason, and its license must allow shipping it in the APK.

## What is not accepted

Content sources: addresses of resource sites, ready-made playback source lists or plugins built around a particular unlicensed site. NTV is a framework and the repository stays free of them; publish plugins in your own repository (see [docs/plugins/publishing.md](docs/plugins/publishing.md)).

## License

Contributions are licensed under the [Apache License 2.0](LICENSE), like the rest of the project.
