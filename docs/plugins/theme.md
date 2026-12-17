# Theme `theme`

A theme plugin changes four things about the UI: **light or dark**, the **color tokens**, the **corner radii** and the **glass material** (the layer behind the controls that float over content: the bottom navigation bar, the back button, floating glass actions and the tablet search capsule). The framework's components take colors and radii only from tokens, so changing tokens changes the whole UI; floating glass controls use NSH's native Liquid Glass (`glassEffect: "clear interactive"`) by default on Android 13+ / iOS 26+ / macOS 26+ (falling back automatically to frosted `backdropFilter` blur on earlier systems and Windows), and a theme plugin can customize the glass style (`"clear"`, `"regular"`, or `"none"` for plain frosted blur), press reaction, tint color, and blur radius. Play buttons on cards appear in rows, so they stay plain frosted glass (blur radius, base color and edge still follow the theme).

The built-in default theme already provides configurable native Liquid Glass styles and accent colors directly under **Theme** (`pages/Themes.tsx`); the snippets below show how to assemble a third-party theme plugin (e.g. a light theme or custom palette/radii/glass).

The user picks a theme plugin under "Mine → Theme": the host calls `theme.get()` once and applies it, and only records it when that succeeds; on failure it shows "applying the theme failed: reason" and the UI stays as it was. Picking "Default" returns to the app's own theme. A theme plugin's config items (the accent color and so on) are changed on its plugin page. The recorded theme is applied automatically at startup and re-applied when the plugin is updated or its config items change.

## Exported functions

### `theme.get()` → `{ appearance?, colors?, shape?, glass? }`

```js
export const theme = {
  get() {
    return {
      colors: { highlight: "#ff9f0a", glass: "#3a2a1a99", "glass-border": "#ffb34733" },
      glass: { blur: 32 },
    };
  },
};
```

It may be `async` (to fetch a color scheme from the network according to a config item, say) but must be fast: startup waits for it. Use `select` / `bool` `@setting` items to offer the user a few color schemes or effects instead of shipping several plugins: after changing a config item and tapping "Save" the host calls `theme.get()` again and applies it.

```js
// @setting ACCENT select Accent color
// @option  ACCENT blue Blue
// @option  ACCENT orange Orange
// @setting ROUND bool Rounder cards

const ACCENTS = { blue: "#007aff", orange: "#ff9500" };

export const theme = {
  get() {
    const accent = ACCENTS[config.ACCENT] ?? ACCENTS.blue;
    return {
      appearance: "light",
      colors: { highlight: accent, ring: accent },
      shape: config.ROUND ? { radius: 18, artworkRadius: 14 } : {},
      glass: { blur: 30 },
    };
  },
};
```

## Light or dark `appearance`

`"dark"` (the default) or `"light"`, an unknown spelling counts as dark.

- It decides which palette of `theme.json` is the base: the app ships one dark and one light palette (the iOS light mode system colors) and `colors` is layered on top of it;
- Platform controls such as the status bar and system dialogs follow it;
- **The playback page is always dark**: the controls are drawn over the picture and the episode and settings panels stay dark like a cinema. A light theme's `colors` only change the light palette, while the playback page sees the app's dark palette (the glass material still follows the theme).

When switching to light you need not write a full set of colors: write only what you want to change (the accent color, say) and the rest comes from the app's light palette.

## Colors `colors`

Token name → color. Write only what you want to change; the rest follows the palette (`theme.json`) of the `appearance`.

- Colors are written as `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` (unrecognized values and invalid names are dropped individually);
- Token names start with a lowercase letter and contain lowercase letters, digits and `-`.

| Token | Used for |
|---|---|
| `background` / `foreground` | Page background / body text |
| `card` / `card-foreground` | Grouped cards |
| `popover` / `popover-foreground` | Popovers |
| `primary` / `primary-foreground` | The primary button (a light gray capsule) and the text on it |
| `secondary` / `secondary-foreground` | Secondary buttons |
| `muted` / `muted-foreground` | Skeletons / captions |
| `accent` / `accent-foreground` | Pressed states and the selected block |
| `highlight` / `highlight-foreground` | **The only accent color**: links, text carets, selected checkmarks, progress rings, undo actions, favorited state |
| `ring` | The focus ring |
| `destructive`, `success`, `warning` | Delete / enabled switches and positive status badges / warning |
| `border`, `input` | Separators / input background |
| `scrim` / `scrim-foreground` | The overlay over the picture (the playback error layer) and the text on it |
| `glass` / `glass-border` | The translucent base color of the glass / its thin bright edge |
| `glass-active` | The selected block on glass (behind the current Tab in the bottom navigation) |
| `player` | The background behind the player |
| `tile-orange` `tile-red` `tile-pink` `tile-purple` `tile-indigo` `tile-blue` `tile-teal` `tile-green` `tile-gray` | The gradients of the category tiles |

The current values are in `theme.json` at the repository root (the `light` and `dark` palettes).

## Corner radii `shape`

| Field | Default | Used for |
|---|---|---|
| `radius` | 12 | Cards, grouped lists, input fields, skeletons, landscape still cards, category tiles (the `radius` token) |
| `artworkRadius` | 10 | Portrait posters and stills (the `radius-artwork` token) |

The unit is points, 0 to 24 (out-of-range values are clamped); what is not written comes from the app. Capsule buttons and round avatars are unaffected.

## Glass `glass`

| Field | Default | Description |
|---|---|---|
| `effect` | `"clear"` | NSH native Liquid Glass material: `"clear"` (translucent lens, default), `"regular"` (frostier standard material), or `"none"` (plain frosted `backdropFilter` blur only) |
| `interactive` | `true` | Enables native press swell & trailing highlight on Android 13+ / iOS 26+ / macOS 27+ (ignored when `effect` is `"none"`) |
| `tint` | none | Optional hex tint color (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) passed to `glassTintColor`; omitted uses the native material default |
| `blur` | 24 | Paired `backdropFilter` blur radius in points (0 to 64), used when `effect` is `"none"` and as the automatic fallback on Android ≤ 12 and desktop |

- **Native rendering**: On Android 13+ (API 33+), NSH draws `glassEffect` on the RenderThread via an AGSL `RuntimeShaderEffect` directly over hwui's blurred backdrop (zero GPU-to-CPU readback), and iOS/macOS 26+ use native Liquid Glass. The container leaves its fill transparent on those platforms so `bg-glass` never obscures the refraction; only `glass-border` frames the shape.
- **Automatic fallback**: On Android ≤ 12, Windows, Linux, or whenever `effect: "none"` is selected, floating controls draw `backdropFilter: blur(<blur>px)` + the `glass` base color + `glass-border`.
- **Selection on glass**: The sliding selected pill in the bottom navigation bar uses `glass-active` (translucent `#ffffff26` by default in dark mode so it reads as lit glass).

```js
export const theme = {
  get() {
    return {
      colors: { highlight: "#30d158", ring: "#30d158", "glass-active": "#ffffff2e" },
      glass: { effect: "regular", interactive: true, tint: "#30d15838", blur: 28 },
    };
  },
};
```

## Advice

- To change only the accent color write only `highlight` (and the matching `ring`); there is no need to copy every token.
- To offer the user a few color schemes or glass styles use `select` / `bool` `@setting` items (see [manifest · config items](manifest.md#config-items-setting-field-option)) and return different values from `get()` according to `config`.
- When you flip light and dark (turning `background` light, say) change the matching `*-foreground` too so text stays readable.
- Use translucent alpha (`#rrggbb30`–`#rrggbb48`) for `glass.tint` so the underlying content and edge refraction remain legible.
- A theme plugin usually needs no network, so write no `@hosts`; users are reassured by "no network" when adding it.
