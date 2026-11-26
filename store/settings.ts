// It also builds the PluginRef used to call a plugin: the plugin settings plus the instance settings (a playback source instance's @field).
import type { ConfigField, PluginRef } from "ntv-native";
import { persisted } from "./persist";
import type { Plugin } from "./plugins";

const state = persisted<Record<string, Record<string, string>>>("ntv.plugin-settings.v1", {}, parseSettings);

/** Whether the read at start-up has finished. */
export const settingsLoaded = () => state.loaded();

/** One plugin's settings. */
export const settingsOf = (plugin: Plugin): Record<string, string> => state.get()[plugin.manifest.id] ?? {};

/** Sets one setting of a plugin, an empty value counting as a deletion. */
export function setSetting(plugin: Plugin, name: string, value: string) {
  state.update((all) => {
    const current = { ...(all[plugin.manifest.id] ?? {}) };
    if (value.trim()) current[name] = value.trim();
    else delete current[name];
    return { ...all, [plugin.manifest.id]: current };
  });
}

/** Deletes all of a plugin's settings (on uninstall). */
export function removeSettings(pluginId: string) {
  state.update((all) => {
    const next = { ...all };
    delete next[pluginId];
    return next;
  });
}

export const missingSettings = (plugin: Plugin): ConfigField[] =>
  plugin.manifest.settings.filter((field) => !settingsOf(plugin)[field.name]);

export const isConfigured = (plugin: Plugin) => missingSettings(plugin).length === 0;

export function refOf(plugin: Plugin, fields: Record<string, string> = {}): PluginRef {
  return { id: plugin.manifest.id, source: plugin.source, config: { ...settingsOf(plugin), ...fields } };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An object of string values, skipping any other value. Instance settings are validated with it too. */
export function stringRecord(raw: unknown): Record<string, string> | null {
  if (!isRecord(raw)) return null;
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/** Validates the stored settings: not an object is dropped entirely and individually damaged plugins or values are skipped. */
function parseSettings(raw: unknown): Record<string, Record<string, string>> | null {
  if (!isRecord(raw)) return null;
  const result: Record<string, Record<string, string>> = {};
  for (const [id, values] of Object.entries(raw)) {
    const record = stringRecord(values);
    if (record) result[id] = record;
  }
  return result;
}
