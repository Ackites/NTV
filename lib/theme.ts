// the glass material to the ui layer (ui/glass). A failing plugin or a color nsh cannot read falls back to the default theme rather than applying half of one.
import { setTheme, type ShaderUniform, type Theme } from "nsh";
import { Themes } from "ntv-native";
import type { Plugin } from "../store/plugins";
import { refOf } from "../store/settings";
import baseTheme from "../theme.json";
import { setGlassLook } from "../ui";

/** Applies the theme plugin (null for the default theme), falling back to the default and throwing the reason on failure. */
export async function applyTheme(plugin: Plugin | null): Promise<void> {
  if (!plugin) {
    resetTheme();
    return;
  }
  try {
    const spec = await Themes.theme(refOf(plugin));
    setTheme(withColors(spec.colors));
    setGlassLook({
      blur: spec.glass.blur,
      shader: spec.glass.shader ?? null,
      uniforms: (spec.glass.uniforms as Record<string, ShaderUniform> | null) ?? null,
    });
  } catch (e) {
    resetTheme();
    throw e;
  }
}

function resetTheme() {
  setTheme(null);
  setGlassLook(null);
}

function withColors(colors: Record<string, string>): Theme {
  const vars = baseTheme.cssVars as Theme["cssVars"];
  return {
    cssVars: {
      theme: vars.theme,
      light: { ...vars.light, ...colors },
      dark: { ...vars.dark, ...colors },
    },
  };
}
