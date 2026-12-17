// The active theme and built-in default-theme appearance preferences (glass material & accent color).
// Third-party `theme` plugins override both colors and glass when selected (`ntv.theme.v1`);
// when using the built-in default theme (`plugin: null`), `ntv.appearance.v1` controls glass style and accent color.
// See `lib/theme.ts` for applying both to NSH and `ui/glass.tsx`.
import { computed } from "nsh";
import { persisted } from "./persist";
import { type Plugin, pluginById, provides } from "./plugins";
import { isConfigured, pluginKey } from "./settings";

/** Built-in floating glass material for the default theme (native Liquid Glass clear / regular, or classic frosted blur). */
export type BuiltinGlassStyle = "clear" | "regular" | "frosted";

/** Built-in accent color for the default theme (also subtly tints native Liquid Glass on mobile). */
export type BuiltinAccent = "blue" | "emerald" | "amber" | "purple";

/** Persisted appearance preferences for the built-in default theme (`ntv.appearance.v1`). */
export interface AppearancePrefs {
  glass: BuiltinGlassStyle;
  accent: BuiltinAccent;
}

export const APPEARANCE_STORAGE_KEY = "ntv.appearance.v1" as const;

const VALID_GLASS: ReadonlySet<string> = new Set<BuiltinGlassStyle>(["clear", "regular", "frosted"]);
const VALID_ACCENT: ReadonlySet<string> = new Set<BuiltinAccent>(["blue", "emerald", "amber", "purple"]);

const DEFAULT_APPEARANCE_PREFS: AppearancePrefs = { glass: "clear", accent: "blue" };

/** Validates persisted `ntv.appearance.v1` data, returning `null` for corrupt/unknown shapes. */
export function parseAppearancePrefs(raw: unknown): AppearancePrefs | null {
  if (!raw || typeof raw !== "object") return null;
  const { glass, accent } = raw as { glass?: unknown; accent?: unknown };
  if (typeof glass !== "string" || !VALID_GLASS.has(glass)) return null;
  if (typeof accent !== "string" || !VALID_ACCENT.has(accent)) return null;
  return { glass: glass as BuiltinGlassStyle, accent: accent as BuiltinAccent };
}

/** The id of the theme plugin the user picked; null for the built-in default theme. */
const choice = persisted<{ plugin: string | null }>("ntv.theme.v1", { plugin: null }, (raw) => {
  const plugin = (raw as { plugin?: unknown } | null)?.plugin;
  return typeof plugin === "string" || plugin === null ? { plugin } : null;
});

/** Built-in glass material and accent color preferences (used whenever `activeTheme() === null`). */
const appearance = persisted<AppearancePrefs>(APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE_PREFS, parseAppearancePrefs);

/** Whether startup reads of both theme choice and built-in appearance preferences have finished. */
export const themeLoaded = () => choice.loaded() && appearance.loaded();

/** Current built-in glass material and accent color preferences. */
export const appearancePrefs = () => appearance.get();

/** Updates the built-in default theme's floating glass material. */
export function setGlassStyle(glass: BuiltinGlassStyle) {
  const cur = appearance.get();
  if (cur.glass !== glass) appearance.set({ ...cur, glass });
}

/** Updates the built-in default theme's accent color (and paired mobile glass tint). */
export function setAccentColor(accent: BuiltinAccent) {
  const cur = appearance.get();
  if (cur.accent !== accent) appearance.set({ ...cur, accent });
}

/** The theme plugin in use: the user's pick, or null (the default theme) once it is gone, offers no theme or has incomplete settings. */
export const activeTheme = computed<Plugin | null>(() => {
  const id = choice.get().plugin;
  if (!id) return null;
  const plugin = pluginById(id);
  return plugin && provides(plugin, "theme") && isConfigured(plugin) ? plugin : null;
});

export const isActiveTheme = (plugin: Plugin) => activeTheme()?.manifest.id === plugin.manifest.id;

/** Picks a theme plugin; null restores the built-in default theme. */
export function setActiveTheme(plugin: Plugin | null) {
  const next = plugin?.manifest.id ?? null;
  if (choice.get().plugin !== next) choice.set({ plugin: next });
}

/** On uninstalling a plugin: the built-in default theme comes back when it was the current one. */
export function forgetTheme(pluginId: string) {
  if (choice.get().plugin === pluginId) choice.set({ plugin: null });
}

/** Reactive identity of the active theme/appearance; changes whenever the plugin, its version/settings, or built-in appearance change. */
export function themeKey(): string {
  const plugin = activeTheme();
  if (plugin) return pluginKey(plugin);
  const prefs = appearance.get();
  return `default:${prefs.glass}:${prefs.accent}`;
}
