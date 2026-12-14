# Theme `theme`

A theme plugin changes four things about the UI: **light or dark**, the **color tokens**, the **corner radii** and the **glass material** (the layer behind the controls that float over the picture: the bottom navigation, the back button, the play button, the tool group in the top right). The framework's components take colors and radii only from tokens, so changing tokens changes the whole UI; the glass is frosted by default and a theme may replace it with a shader, as the built-in Liquid Glass does. Play buttons on cards appear in rows, so even under a shader theme they use plain frosted glass (the blur radius, base color and bright edge still follow the theme).

The real example is the built-in Liquid Glass `ext/ntv-native/plugins/liquid-glass.js` (WGSL shader, uniforms, colors); the snippets below can be assembled into a plugin directly.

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
| `blur` | 24 | The background blur radius in points, 0 to 64. Frosted glass uses it, and it is the fallback when a shader is unavailable |
| `shader` | none | WGSL shader source (at most 64 KB); without it the glass is frosted |
| `uniforms` | none | The values of the members of the shader's `struct Uniforms`, by name |

Frosted glass = the backdrop blurred by `blur` points + the `glass` base color + a thin `glass-border` edge. Shader glass = one non-blurred `glass` base color + the whole block drawn by the shader + a thin `glass-border` edge.

The base color sits under the shader, so:

- The "backdrop" the shader reads includes that base color. A shader theme's `glass` should be very light (Liquid Glass uses `#ffffff0f`) and the coloring is left to the shader;
- In the first few frames after being mounted nsh has not grabbed the backdrop yet and `sample_backdrop` returns transparent. **A shader should output the backdrop's alpha** (see the example below) so those frames show the base color; a shader that always outputs an opaque color shows black blocks there.
- The backdrop includes the ancestors' opacity (while an ancestor animates its opacity the shader samples a translucent picture) and the shader's result arrives one or two frames late. The host's own animations therefore never change the opacity of a page containing glass controls.

**Fallback**: when taking a theme the host first checks it with nsh's shader compiler and drops a shader that does not compile (writing the reason to the log), falling back to frosted glass; on a device without shader support (no GPU available) it is frosted glass too. Transparent, unreadable glass never happens.

### Writing a shader

A shader is a piece of WGSL (WebGPU's shading language) defining one function:

```wgsl
fn shade(uv: vec2f) -> vec4f
```

- `uv` is a point inside the control, `(0, 0)` at the top left and `(1, 1)` at the bottom right;
- It returns the color of that point: sRGB, straight alpha, each component 0 to 1;
- Controls are always capsules or circles (the corner radius is half the short side) and the shader draws inside the rounded shape.

It can read:

| Name | Type | Value |
|---|---|---|
| `nsh.size` | `vec2f` | The control's size in points; `uv * nsh.size` are point coordinates |
| `nsh.time` | `f32` | Seconds since it appeared. **Reading it redraws every frame**, which glass normally does not need |
| `nsh.scale` | `f32` | Pixels per point |
| `sample_backdrop(uv)` | `vec4f` | The color of the **backdrop** (unblurred) at `uv`; points outside the control are transparent |
| `uniforms.name` | as declared | A member of `struct Uniforms`, its value from `glass.uniforms` |

The values of `uniforms`: write a number for `f32`, an array of two numbers for `vec2f`, and a color string (`"#ffffff10"`) or an array of numbers for `vec3f` / `vec4f`. `struct Uniforms` is at most 4096 bytes; the source may also contain helper functions, constants and `var<private>` variables.

A minimal "frosted + tinted" shader. `sample_backdrop` returns a straight-alpha color, the samples are accumulated **premultiplied** (transparent samples do not pull the color towards black) and the output carries the backdrop's alpha:

```wgsl
struct Uniforms { tint: vec4f }

fn tap(uv: vec2f, weight: f32) -> vec4f {
  let s = sample_backdrop(uv);
  return vec4f(s.rgb * s.a, s.a) * weight;
}

fn shade(uv: vec2f) -> vec4f {
  let px = vec2f(2.0, 2.0) / max(nsh.size, vec2f(1.0, 1.0));
  var acc = tap(uv, 0.2);
  acc = acc + tap(uv + vec2f(px.x, 0.0), 0.2);
  acc = acc + tap(uv - vec2f(px.x, 0.0), 0.2);
  acc = acc + tap(uv + vec2f(0.0, px.y), 0.2);
  acc = acc + tap(uv - vec2f(0.0, px.y), 0.2);
  if (acc.a <= 0.001) { return vec4f(0.0); }  // no backdrop yet: show the base color
  return vec4f(mix(acc.rgb / acc.a, uniforms.tint.rgb, uniforms.tint.a), acc.a);
}
```

The idea behind Liquid Glass (the built-in `liquid-glass.js`): compute an "edgeness" from the distance to the capsule's edge and, the closer to the edge, pull the sample points further towards the center (refracting the backdrop like a lens); then apply a slight five-tap blur, mix in a bit of the base color and finally add a brighter highlight ring along the edge that catches the light.

When writing WGSL inside JS use a template literal and escape its `` ` `` and `${`. Whether a shader compiles can be checked with `nsh_core::shader::Shader::compile` as the test in `ext/ntv-native/src/application/builtins.rs` does (see [debugging and testing](debugging.md#automated-tests)).

## Advice

- To change only the accent color write only `highlight` (and the matching `ring`); there is no need to copy every token.
- To offer the user a few color schemes or effects use `select` / `bool` `@setting` items (see [manifest · config items](manifest.md#config-items-setting-field-option)) and return different values from `get()` according to `config`.
- When you flip light and dark (turning `background` light, say) change the matching `*-foreground` too so text stays readable.
- A shader runs for every pixel: keep the number of samples under ten and do not read `nsh.time` unless you really want an animation.
- A theme plugin usually needs no network, so write no `@hosts`; users are reassured by "no network" when adding it.
