// The theme: the theme plugin the user picked (the theme extension point), or the app's own theme (theme.json) and frosted glass without one. See lib/theme for applying it.
import { computed } from "nsh";
import { persisted } from "./persist";
import { type Plugin, pluginById, provides } from "./plugins";
import { isConfigured, pluginKey } from "./settings";

/** The id of the theme plugin the user picked; null for the default theme. */
const choice = persisted<{ plugin: string | null }>("ntv.theme.v1", { plugin: null }, (raw) => {
  const plugin = (raw as { plugin?: unknown } | null)?.plugin;
  return typeof plugin === "string" || plugin === null ? { plugin } : null;
});

/** Whether the read at start-up has finished. */
export const themeLoaded = () => choice.loaded();

/** The theme plugin in use: the user's pick, or null (the default theme) once it is gone, offers no theme or has incomplete settings. */
export const activeTheme = computed<Plugin | null>(() => {
  const id = choice.get().plugin;
  if (!id) return null;
  const plugin = pluginById(id);
  return plugin && provides(plugin, "theme") && isConfigured(plugin) ? plugin : null;
});

export const isActiveTheme = (plugin: Plugin) => activeTheme()?.manifest.id === plugin.manifest.id;

/** Picks a theme plugin; null restores the default theme. */
export function setActiveTheme(plugin: Plugin | null) {
  const next = plugin?.manifest.id ?? null;
  if (choice.get().plugin !== next) choice.set({ plugin: next });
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
