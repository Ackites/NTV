# Publishing, subscribing and updates

## Publishing

A plugin is one `.js` file hosted anywhere reachable over http(s):

- A GitHub repository: the user may paste the file page's URL (`github.com/user/repo/blob/branch/path`) and the app turns it into the `raw.githubusercontent.com` raw file URL;
- Object storage, a CDN, your own server.

The file must not exceed 512 KB and the download times out after 20 seconds. Save the file as UTF-8.

## How a user adds one

"Mine → Plugins → Add plugin", enter the URL (or paste the script, see "Pasting a script" below) → it downloads the file and reads the manifest → the confirmation lists:

```
Add "My Cloud Drive"?
Version 1 · Provides: playback source
Can access: any host
The plugin's script runs in a sandbox on this device and can only reach the hosts above. Only add plugins you trust.
```

After confirming it is subscribed (the source is stored on the device, so it works offline) and the plugin page opens: fill in the config items; a playback source plugin adds its playback source from the "capabilities → playback source" row (a playback source plugin with nothing to fill in has its playback source created on install); the home source and the theme are chosen on their pages under "Mine", and a web resolver plugin is enabled as soon as it is installed ("Mine → Web resolver" can disable it and reorder priorities).

Adding is refused when: the URL is not http(s), the download fails ("Download failed: The server returned HTTP 404"), the file is too large, the manifest is invalid ("Not a valid NTV plugin: Invalid plugin manifest: …"), the `@id` collides with a built-in plugin or one already added (subscribed or pasted), or the URL has already been subscribed.

## Updates

After startup, a subscription whose last check was more than a day ago is downloaded again from the same URL; the plugin page can also "Check for updates" at any time.

### Pasting a script

A plugin is one file, so it can be installed without hosting it: paste the whole script into the input on the "Add plugin" page (or tap "Paste" to take it from the clipboard), and once the `// ==NTVPlugin==` declaration block is recognized the button becomes "Add script" with the same confirmation as a subscription by URL. A pasted plugin is marked "local": it has no URL and **never updates automatically**; to update, paste a new version with the same `@id` again (on the add page, or through "Paste a new version" on the plugin page), confirm, and the source is replaced while the config items, storage and playback sources are kept, with any newly added hosts listed in the confirmation. A pasted plugin cannot share an `@id` with a built-in or a subscribed one. This is the most convenient way to install while writing a plugin: change it, copy it, paste the new version.

| Remote version | What happens |
|---|---|
| `@version` is not larger than the installed one | Not updated |
| `@id` changed | Not updated (the URL now holds a different plugin), reported on a manual check |
| Larger version, no new hosts in `@hosts` | Replaced directly |
| Larger version, new hosts in `@hosts` (including a change to `*`) | Not replaced, the plugin is marked "update available"; the plugin page lists the new hosts and only after the user confirms is it updated |

So:

- **A new release must increase `@version`**;
- New hosts make the user confirm once more, so add as few as possible;
- Never change `@id`: config items, storage, playback source instances, the home source and playback history are all tied to it;
- A failed automatic update (no network) does not record the check time and is tried again at the next startup.

After an update the user's config items (by name) and the plugin storage are kept. Until the required config items a new version added are filled in the plugin shows "needs configuration".

## Removal

"Remove plugin" on the plugin page also deletes its config items, its plugin storage and the playback sources added with it; when it is the home source or the current theme the app falls back to the default. Entries in playback history and favorites that came from it are kept and show the recorded title and poster when opened, and playback sources can still be matched by title. Built-in plugins cannot be removed.

## Plugin repository (index)

One JSON file lists several of your plugins, so a user adds it once and then browses by capability and picks what to install:

```json
{
  "ntvPluginIndex": 2,
  "name": "Example plugin repository",
  "description": "Optional: a note about the repository",
  "plugins": [
    { "url": "drive.js", "name": "My Cloud Drive", "provides": ["source"], "description": "Cloud drive directories as playback sources" },
    { "url": "https://cdn.example.com/ntv/theme-orange.js", "name": "Orange Theme", "provides": ["theme"] },
    { "url": "site.js", "name": "Some Site", "provides": ["catalog", "source"] }
  ]
}
```

| Field | Description |
|---|---|
| `ntvPluginIndex` | Required, the index format version, currently `2`, which must match the app's: a newer one asks the user to update the app, an older one (`1`, without capabilities) asks them to contact the repository's author for an update |
| `name` | Required, the repository name |
| `description` | Optional |
| `plugins` | Required, an array; each item has `url` (required, may be relative to the repository file), `name` (required), `provides` (required, the capabilities the plugin provides, written like the manifest's `@provides`: `catalog`, `source`, `resolver`, `theme`, at least one recognized), `description` (optional). Invalid and duplicate entries are skipped individually, at most 200 are read |
| `name:en`, `description:en`, … | Optional, at the top and in each item: the name or description in that language, shown where the app shows it (`en`, `zh`), as the manifest's `@name:en` is; the plain field stays required as the fallback |

The user enters the repository URL on the "Add plugin" page; the app recognizes it as a repository (JSON with `ntvPluginIndex`), records it and opens it: it lists the plugins inside (the subtitle naming the capabilities and the description, with a capability filter at the top), marks the subscribed ones "installed" and offers "Add" for the rest (the same confirmation flow). `provides` is only used for grouping and display: the capabilities and hosts in the confirmation come from the plugin file's own manifest, so keep the two in step. The added repositories are listed at the bottom of "Mine → Plugins" and the index is downloaded again every time it is opened, so plugins newly added to a repository show up immediately. Removing a repository does not affect the plugins already installed from it.

A repository is only a catalogue: every plugin is still subscribed by its own URL and updated by its own version.

## Checklist before publishing

- [ ] `@id` is final and will not change; `@version` is larger than the previous one; `@api 2`
- [ ] `@hosts` lists only the hosts actually needed
- [ ] No secrets in the file: anything secret uses `@setting` / `@field` of type `secret`
- [ ] Errors give a clear reason (in both languages with `i18n.pick`); a missing config item says where to fill it in
- [ ] Walked through on a device from adding to using it (see [debugging and testing](debugging.md))
