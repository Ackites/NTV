// The theme: the theme plugin the user picked (the theme extension point), or the app's own theme (theme.json) and frosted glass without one. See lib/theme for applying it.
import { persisted } from "./persist";
import { allPlugins, type Plugin, pluginById, provides } from "./plugins";
import { allSettings, isConfigured, pluginKey } from "./settings";

/** The id of the theme plugin the user picked; null for the default theme. */
const choice = persisted<{ plugin: string | null }>("ntv.theme.v1", { plugin: null }, (raw) => {
  const plugin = (raw as { plugin?: unknown } | null)?.plugin;
  return typeof plugin === "string" || plugin === null ? { plugin } : null;
});

/** Memoized active theme lookup rebuilt only when choice, plugins, or settings change. */
let themeCache: {
  id: string | null;
  plugins: Plugin[];
  settings: Record<string, Record<string, string>>;
  theme: Plugin | null;
} | null = null;

/** Whether the read at start-up has finished. */
export const themeLoaded = () => choice.loaded();

/** The theme plugin in use: the user's pick, or null (the default theme) once it is gone, offers no theme or has incomplete settings. */
export function activeTheme(): Plugin | null {
  const id = choice.get().plugin;
  if (!id) return null;
  const plugins = allPlugins();
  const settings = allSettings();
  if (themeCache !== null && themeCache.id === id && themeCache.plugins === plugins && themeCache.settings === settings) {
    return themeCache.theme;
  }
  const plugin = pluginById(id);
  const theme = plugin && provides(plugin, "theme") && isConfigured(plugin) ? plugin : null;
  themeCache = { id, plugins, settings, theme };
  return theme;
}

export const isActiveTheme = (plugin: Plugin) => activeTheme()?.manifest.id === plugin.manifest.id;

/** Picks a theme plugin; null restores the default theme. */
export function setActiveTheme(plugin: Plugin | null) {
  const next = plugin?.manifest.id ?? null;
  if (choice.get().plugin === next) return;
  choice.set({ plugin: next });
}

/** On uninstalling a plugin: the default theme comes back when it was the current one. */
export function forgetTheme(pluginId: string) {
  if (choice.get().plugin === pluginId) choice.set({ plugin: null });
}

/** The current theme's identity, reapplied only when the plugin, the version or the settings change. */
export function themeKey(): string {
  const plugin = activeTheme();
  return plugin ? pluginKey(plugin) : "";
}
