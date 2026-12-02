# Security

English · [中文](SECURITY.zh-CN.md)

## Reporting a vulnerability

Please report security problems privately: on the repository's **Security** tab choose **Report a vulnerability** (GitHub's private vulnerability reporting). Do not open a public issue for them. Describe what an attacker can do, the steps or a proof of concept, and the version or commit you tested. You will get an answer as soon as possible, usually within a week, and credit in the fix's release notes unless you prefer not to.

Fixes go into the latest release; older releases are not patched.

## What matters most

NTV runs third-party plugins and plays media from servers it does not control, so these are in scope:

- **The plugin sandbox**: a plugin escaping QuickJS, reaching hosts outside its `@hosts`, reading another plugin's settings or storage, or getting past the memory, time and size limits (see [docs/plugins/host-api.md](docs/plugins/host-api.md)) to hang or crash the app;
- **Untrusted input**: playlists, subtitles, disc images, HTML, XML and JSON from servers or plugins making the app crash, hang or run code;
- **Credentials**: SMB, WebDAV and cloud drive accounts leaking into logs, playback history, download records or other plugins;
- **What the app serves**: the casting proxy and downloads exposing files or the network to other devices on the LAN beyond the session they belong to.

Out of scope: what a plugin legitimately does with the hosts it declares (the user sees them before installing it) and the content of third-party sites.
