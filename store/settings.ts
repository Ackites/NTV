// The plugin level settings (the manifest's @setting, such as API tokens and switches): plugin id → { name: value }, kept on the device only (the value rules are in lib/config-fields).
// It also builds the PluginRef used to call a plugin: the plugin settings plus the instance settings (a playback source instance's @field)
// and the language the page shows, which the call runs in.
import type { ConfigField, ConfigLevel, LoginSpec, PluginRef } from "ntv-native";
import { isRequired, missingFields } from "../lib/config-fields";
import { uiLanguage } from "../lib/i18n";
import { persisted } from "./persist";
import type { Plugin } from "./plugins";

const EMPTY_RECORD: Record<string, string> = Object.freeze({});
const EMPTY_FIELDS: ConfigField[] = [];

const state = persisted<Record<string, Record<string, string>>>("ntv.plugin-settings.v1", {}, parseSettings);

/** Per-plugin memoized derived values keyed by Plugin object identity -> last settings record reference. */
const missingCache = new WeakMap<Plugin, { values: Record<string, string>; missing: ConfigField[] }>();
const keyCache = new WeakMap<Plugin, { values: Record<string, string>; key: string }>();
const requiredFlagCache = new WeakMap<Plugin, boolean>();

function hasRequiredSettings(plugin: Plugin): boolean {
  let flag = requiredFlagCache.get(plugin);
  if (flag === undefined) {
    flag = plugin.manifest.settings.some(isRequired);
    requiredFlagCache.set(plugin, flag);
  }
  return flag;
}

/** Exposes the root settings object reference for version-stamped downstream caches. */
export const allSettings = () => state.get();

/** Whether the read at start-up has finished. */
export const settingsLoaded = () => state.loaded();

/** One plugin's settings (returns shared frozen empty object when unset). */
export const settingsOf = (plugin: Plugin): Record<string, string> => state.get()[plugin.manifest.id] ?? EMPTY_RECORD;

/** Sets one setting of a plugin, an empty value counting as a deletion. */
export function setSetting(plugin: Plugin, name: string, value: string) {
  const trimmed = value.trim();
  state.update((all) => {
    const existing = all[plugin.manifest.id];
    const prev = existing?.[name];
    if (trimmed ? prev === trimmed : prev === undefined) return all;
    const current = { ...(existing ?? {}) };
    if (trimmed) current[name] = trimmed;
    else delete current[name];
    return { ...all, [plugin.manifest.id]: current };
  });
}

/** Deletes all of a plugin's settings (on uninstall). */
export function removeSettings(pluginId: string) {
  state.update((all) => {
    if (!(pluginId in all)) return all;
    const next = { ...all };
    delete next[pluginId];
    return next;
  });
}

/** The required plugin settings not filled in yet (O(1) fast path for plugins without required settings). */
export function missingSettings(plugin: Plugin): ConfigField[] {
  if (!hasRequiredSettings(plugin)) return EMPTY_FIELDS;
  const values = settingsOf(plugin);
  const cached = missingCache.get(plugin);
  if (cached && cached.values === values) return cached.missing;
  const missing = missingFields(plugin.manifest.settings, values);
  missingCache.set(plugin, { values, missing });
  return missing;
}

/** The plugin's QR code sign-in declaration when the credentials belong at the `level` layer; null for another layer or without a login. */
export const loginAt = (plugin: Plugin, level: ConfigLevel): LoginSpec | null =>
  plugin.manifest.login?.level === level ? plugin.manifest.login : null;

/** The plugin level credentials are still missing (before a QR code sign-in or filling them in by hand), so the UI says "需要登录" rather than a vague "需要配置". */
export const needsLogin = (plugin: Plugin): boolean => {
  const login = loginAt(plugin, "plugin");
  return !!login && missingSettings(plugin).some((f) => f.name === login.field);
};

/** The plugin is usable: every required plugin setting is filled in. */
export const isConfigured = (plugin: Plugin) => !hasRequiredSettings(plugin) || missingSettings(plugin).length === 0;

/** The identity of a plugin with its version and settings: a change to any of them makes its users (the home page, the theme) reload. */
export function pluginKey(plugin: Plugin): string {
  const values = settingsOf(plugin);
  const cached = keyCache.get(plugin);
  if (cached && cached.values === values) return cached.key;
  const key = `${plugin.manifest.id}|${plugin.manifest.version}|${values === EMPTY_RECORD ? "{}" : JSON.stringify(values)}`;
  keyCache.set(plugin, { values, key });
  return key;
}

/**
 * The reference used to call a plugin: the plugin settings plus the instance settings `fields` (the instance winning on a clash, which the manifest
 * rules out) and the language shown, which the call runs in (reading it subscribes, so a resource built on a ref follows a switch). It cannot be
 * cancelled; see lib/cancel for that.
 */
export function refOf(plugin: Plugin, fields?: Record<string, string>): PluginRef {
  const base = settingsOf(plugin);
  const config = fields ? (base === EMPTY_RECORD ? { ...fields } : { ...base, ...fields }) : base === EMPTY_RECORD ? {} : { ...base };
  return { source: plugin.source, config, language: uiLanguage() };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An object of string values, skipping any other value. Instance settings are validated with it too. */
export function stringRecord(raw: unknown): Record<string, string> | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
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
