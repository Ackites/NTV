<!-- Label the pull request (bug, enhancement, performance, plugins, documentation): the release
notes are grouped by those labels (.github/release.yml). -->

## What and why

<!-- What this does, and the cause of the bug or the reason for the change. -->

## Checks

<!-- The ones your change touches; CONTRIBUTING.md lists what each is for. -->

- [ ] `nsh check` and `nsh build`
- [ ] `nsh test`
- [ ] `node tools/rust-lock.mjs --check`
- [ ] `node tools/check-plugins.mjs`
- [ ] `node tools/locales.mjs`
- [ ] `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` in the crates touched
- [ ] `(cd plugin-sdk && npm ci && npm test)`
- [ ] Tried on a device or an emulator (what cannot be checked by CI: layout, animations, playback)

## Notes

- [ ] Texts the user reads are in `locales/` in both languages
- [ ] `docs/` and `docs_zh/` updated together
- [ ] A built-in plugin's `@version` raised when its script changed
