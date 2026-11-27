// The app theme: a theme plugin gives the light or dark mode, the color tokens to change, the corner radii and the glass material. The colors go over the app's own theme.json palette of that mode,
// the radii into tokens (radius, radius-artwork) and the whole into nsh's setTheme, the mode into setColorScheme (the status bar and system controls following) and
// the glass material to the ui layer (ui/glass). A failing plugin or a color nsh cannot read falls back to the default theme rather than applying half of one.
//
// The playback page is always dark (like a cinema, with the controls drawn over the picture): entering switches to dark and leaving returns to the theme's mode (darkWhile).
// A light theme therefore only changes the light palette, the dark one staying the app's own and the playback page showing the default dark.
import { cleanup, setColorScheme, setTheme, type ShaderUniform, type Theme } from "nsh";
import { type Appearance, type ThemeSpec, Themes } from "ntv-native";
import type { Plugin } from "../store/plugins";
import { refOf } from "../store/settings";
import baseTheme from "../theme.json";
import { setGlassLook } from "../ui";

/** The app's own mode (nsh.json's appearance). */
const DEFAULT_APPEARANCE: Appearance = "dark";

/** The current theme's mode, which leaving the playback page returns to. */
let appearance: Appearance = DEFAULT_APPEARANCE;

/** How many pages force dark mode (the playback page). */
let forcedDark = 0;

/** Applies the theme plugin (null for the default theme), falling back to the default and throwing the reason on failure. */
export async function applyTheme(plugin: Plugin | null): Promise<void> {
  if (!plugin) {
    resetTheme();
    return;
  }
  try {
    const spec = await Themes.theme(refOf(plugin));
    setTheme(themeOf(spec));
    setGlassLook({
      blur: spec.glass.blur,
      shader: spec.glass.shader ?? null,
      uniforms: (spec.glass.uniforms as Record<string, ShaderUniform> | null) ?? null,
    });
    showAppearance(spec.appearance);
  } catch (e) {
    resetTheme();
    throw e;
  }
}

function resetTheme() {
  setTheme(null);
  setGlassLook(null);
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

/** theme.json plus the plugin's colors and radii: the colors only change the palette of the theme's mode and the other stays the app's own. */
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
