// Playback source instances: the sources the user added, each a plugin providing source plus one set of instance settings (an Apple CMS site's API address, say).
// Persisted on the device; on playback the instances that are enabled and available are searched for a film of the same title in list order (which the user can adjust).
// A disabled instance keeps its settings and takes no part in matching, and a remembered film on a disabled instance counts as not remembered, so it is matched again. Pages read and write through the functions here rather than touching the state.
import type { PluginRef } from "ntv-native";
import { type Move, moved } from "../lib/order";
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
  /** Whether it is enabled, since a disabled one takes no part in matching. */
  enabled: boolean;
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

/** Every instance in list order (an earlier one is used first when matching a source automatically). */
export const allInstances = () => state.get();

/** Finds an instance by id; null once deleted. */
export const instanceById = (id: string) => state.get().find((i) => i.id === id) ?? null;

/** Whether the instance's plugin is usable now: it exists, provides a playback source and has its required plugin settings filled in (regardless of enablement). Null when it is not. */
export function activate(instance: Instance): ActiveInstance | null {
  const plugin = pluginById(instance.plugin);
  if (!plugin || !provides(plugin, "source") || !isConfigured(plugin)) return null;
  return { instance, plugin, ref: refOf(plugin, instance.config) };
}

/** The instances taking part in matching: enabled and usable, in list order. */
export const activeInstances = (): ActiveInstance[] =>
  allInstances()
    .filter((i) => i.enabled)
    .map(activate)
    .filter((a): a is ActiveInstance => a !== null);

/** Whether the same plugin already holds an instance with the same settings (the same resource site is not added twice). */
export const hasInstance = (plugin: string, config: Record<string, string>) =>
  state.get().some((i) => i.plugin === plugin && sameConfig(i.config, config));

/**
 * A playback source plugin needing nothing filled in (no @field, such as Quark) has exactly one source, created along with the install,
 * and after the user deletes it the "播放源" row of the plugin page can create it again.
 */
const singleInstance = (plugin: Plugin) => provides(plugin, "source") && plugin.manifest.fields.length === 0;

/** How many instances plugin `plugin` has. */
const instanceCountOf = (plugin: string) => state.get().filter((i) => i.plugin === plugin).length;

/** Whether another source can be added to a plugin, which a single instance plugin cannot do once it has one. */
export const canAddInstance = (plugin: Plugin) => !singleInstance(plugin) || instanceCountOf(plugin.manifest.id) === 0;

/** A freshly installed plugin: a single instance one gets its source created (named after the plugin, last in the list and enabled), which is unusable until the plugin's settings are complete. */
export function addDefaultInstance(plugin: Plugin) {
  if (singleInstance(plugin) && instanceCountOf(plugin.manifest.id) === 0) addInstance(plugin.manifest.id, plugin.manifest.name, {});
}

/** Adds an instance (last in the list and enabled). */
export function addInstance(plugin: string, name: string, config: Record<string, string>): Instance {
  const instance: Instance = { id: newId(), plugin, name, config, enabled: true };
  state.update((list) => [...list, instance]);
  return instance;
}

/** Changes the name and the settings (with the caller trimming the name and keeping it non-empty). */
export function updateInstance(id: string, name: string, config: Record<string, string>) {
  state.update((list) => list.map((i) => (i.id === id ? { ...i, name, config } : i)));
}

/** Enables or disables it. */
export function setInstanceEnabled(id: string, enabled: boolean) {
  state.update((list) => list.map((i) => (i.id === id ? { ...i, enabled } : i)));
}

/** Moves it (to the front, up, down). */
export function moveInstance(id: string, move: Move) {
  state.update((list) => moved(list, list.findIndex((i) => i.id === id), move));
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
  // A missing enabled counts as enabled (instances are enabled by default)
  return { id: v.id, plugin: v.plugin, name: v.name, config, enabled: v.enabled !== false };
}

/** Validates the stored data: not an array is dropped entirely and individually damaged entries are skipped. */
function parseInstances(raw: unknown): Instance[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map(parseInstance).filter((i): i is Instance => i !== null);
}
