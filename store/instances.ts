// Playback source instances: the sources the user added, each a plugin providing source plus one set of instance settings (an Apple CMS site's API address, say).
import type { PluginRef } from "ntv-native";
import { persisted } from "./persist";
import { type Plugin, pluginById, provides } from "./plugins";
import { isConfigured, refOf, stringRecord } from "./settings";

/** One playback source instance. */
export interface Instance {
  id: string;
  /** The id of the plugin providing it. */
  plugin: string;
  /** The display name (what the detail page's source shows). */
  name: string;
  /** The instance settings (tidied up by the plugin's validate). */
  config: Record<string, string>;
}

/** A usable instance with its plugin and the reference used to call it. */
export interface ActiveInstance {
  instance: Instance;
  plugin: Plugin;
  ref: PluginRef;
}

const state = persisted<Instance[]>("ntv.instances.v1", [], parseInstances);

/** Whether the read at start-up has finished. */
export const instancesLoaded = () => state.loaded();

export const allInstances = () => state.get();

/** Finds an instance by id; null once deleted. */
export const instanceById = (id: string) => state.get().find((i) => i.id === id) ?? null;

export function activate(instance: Instance): ActiveInstance | null {
  const plugin = pluginById(instance.plugin);
  if (!plugin || !provides(plugin, "source") || !isConfigured(plugin)) return null;
  return { instance, plugin, ref: refOf(plugin, instance.config) };
}

export const activeInstances = (): ActiveInstance[] =>
  allInstances()
    .map(activate)
    .filter((a): a is ActiveInstance => a !== null);

/** Whether the same plugin already holds an instance with the same settings (the same resource site is not added twice). */
export const hasInstance = (plugin: string, config: Record<string, string>) =>
  state.get().some((i) => i.plugin === plugin && sameConfig(i.config, config));

export function addInstance(plugin: string, name: string, config: Record<string, string>): Instance {
  const instance: Instance = { id: newId(), plugin, name, config };
  state.update((list) => [...list, instance]);
  return instance;
}

/** Changes the name and the settings (with the caller trimming the name and keeping it non-empty). */
export function updateInstance(id: string, name: string, config: Record<string, string>) {
  state.update((list) => list.map((i) => (i.id === id ? { ...i, name, config } : i)));
}

export function removeInstance(id: string) {
  state.update((list) => list.filter((i) => i.id !== id));
}

/** Deletes every instance of a plugin (on uninstalling it). */
export function removeInstancesOf(plugin: string) {
  state.update((list) => list.filter((i) => i.plugin !== plugin));
}

function sameConfig(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function parseInstance(value: unknown): Instance | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const config = stringRecord(v.config);
  if (typeof v.id !== "string" || typeof v.plugin !== "string" || typeof v.name !== "string" || !config) return null;
  return { id: v.id, plugin: v.plugin, name: v.name, config };
}

/** Validates the stored data: not an array is dropped entirely and individually damaged entries are skipped. */
function parseInstances(raw: unknown): Instance[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map(parseInstance).filter((i): i is Instance => i !== null);
}
