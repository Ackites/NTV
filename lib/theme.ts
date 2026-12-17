// The app theme: applies either the built-in default theme (driven by `store/theme.ts`'s `appearancePrefs` for glass
// material and accent color) or a third-party `theme` plugin (whose colors, radii, appearance, and glass override `theme.json`).
// A failing plugin or a color nsh cannot read falls back cleanly to the built-in default theme rather than applying half of one.
//
// The playback page is always dark (like a cinema, with the controls drawn over the picture): entering switches to dark
// and leaving returns to the theme's mode (`darkWhile`).
import { cleanup, setColorScheme, setTheme, type Theme } from "nsh";
import { type Appearance, type ThemeSpec, Themes } from "ntv-native";
import type { Plugin } from "../store/plugins";
import { refOf } from "../store/settings";
import { type AppearancePrefs, appearancePrefs, type BuiltinAccent } from "../store/theme";
import baseTheme from "../theme.json";
import { setGlassLook } from "../ui";

/** The app's own mode (`nsh.json`'s appearance). */
const DEFAULT_APPEARANCE: Appearance = "dark";

/** Accent palette for the built-in default theme: overrides `highlight`/`ring` across all platforms and tints mobile Liquid Glass. */
const ACCENT_TOKENS: Record<BuiltinAccent, { highlight: string; tint: string | null }> = {
  blue: { highlight: "#4c8dff", tint: null },
  emerald: { highlight: "#30d158", tint: "#30d15838" },
  amber: { highlight: "#ff9f0a", tint: "#ff9f0a38" },
  purple: { highlight: "#bf5af2", tint: "#bf5af238" },
};

/** The current theme's mode, which leaving the playback page returns to. */
let appearance: Appearance = DEFAULT_APPEARANCE;

/** How many pages force dark mode (the playback page). */
let forcedDark = 0;

/** Applies the theme plugin (`null` for the built-in default theme), falling back to the built-in theme and throwing the reason on failure. */
export async function applyTheme(plugin: Plugin | null): Promise<void> {
  if (!plugin) {
    applyDefaultTheme(appearancePrefs());
    return;
  }
  try {
    const spec = await Themes.theme(refOf(plugin));
    setTheme(themeOf(spec));
    setGlassLook({
      effect: spec.glass.effect,
      interactive: spec.glass.interactive,
      tint: spec.glass.tint ?? null,
      blur: spec.glass.blur,
    });
    showAppearance(spec.appearance);
  } catch (e) {
    applyDefaultTheme(appearancePrefs());
    throw e;
  }
}

/** Applies the built-in dark theme plus the user's chosen glass material and accent color from `Themes`. */
function applyDefaultTheme(prefs: AppearancePrefs) {
  const accent = ACCENT_TOKENS[prefs.accent];
  if (prefs.accent === "blue") {
    setTheme(null);
  } else {
    const vars = baseTheme.cssVars as Required<Theme["cssVars"]>;
    setTheme({
      cssVars: {
        theme: vars.theme,
        light: vars.light,
        dark: { ...vars.dark, highlight: accent.highlight, ring: accent.highlight },
      },
    });
  }
  if (prefs.glass === "frosted") {
    setGlassLook({ effect: "none", interactive: false, tint: null, blur: 24 });
  } else if (prefs.glass === "regular") {
    setGlassLook({ effect: "regular", interactive: true, tint: accent.tint, blur: 28 });
  } else {
    setGlassLook({ effect: "clear", interactive: true, tint: accent.tint, blur: 24 });
  }
  showAppearance(DEFAULT_APPEARANCE);
}

/** Records the theme's mode and shows it (waiting for a page forcing dark mode to leave before switching). */
function showAppearance(next: Appearance) {
  appearance = next;
  if (forcedDark === 0) setColorScheme(next);
}

/** Dark while the component calling it lives and back to the theme's mode after it unmounts (used by the playback page). */
export function darkWhile() {
  forcedDark += 1;
  setColorScheme("dark");
  cleanup(() => {
    forcedDark -= 1;
    if (forcedDark === 0) setColorScheme(appearance);
  });
}

/** `theme.json` plus the plugin's colors and radii: the colors only change the palette of the theme's mode and the other stays the app's own. */
function themeOf(spec: ThemeSpec): Theme {
  const vars = baseTheme.cssVars as Required<Theme["cssVars"]>;
  const shape: Record<string, string> = {};
  if (spec.shape.radius != null) shape.radius = `${spec.shape.radius}px`;
  if (spec.shape.artworkRadius != null) shape["radius-artwork"] = `${spec.shape.artworkRadius}px`;
  const light = spec.appearance === "light";
  return {
    cssVars: {
      theme: { ...vars.theme, ...shape },
      light: light ? { ...vars.light, ...spec.colors } : vars.light,
      dark: light ? vars.dark : { ...vars.dark, ...spec.colors },
    },
  };
}
