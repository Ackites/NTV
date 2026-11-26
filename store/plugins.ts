// A read-only registry: subscriptions are added, changed and removed in store/subscriptions and uninstalling (with the settings and instances) is in store/uninstall.
import { type Capability, type PluginManifest, Plugins } from "ntv-native";
import { allSubscriptions, manifestOf } from "./subscriptions";

export interface Plugin {
  manifest: PluginManifest;
  source: string | null;
  url: string | null;
}

/** The built-in plugins, whose manifests are read at start-up; the first providing a media library is the default home source. */
const builtins: Plugin[] = Plugins.builtins().map((b) => ({ manifest: b.manifest, source: b.source ?? null, url: null }));

/** Whether it is a built-in plugin's id, which a subscribed plugin may not reuse. */
export const isBuiltinId = (id: string) => builtins.some((p) => p.manifest.id === id);

/** The built-in plugins. */
export const builtinPlugins = (): Plugin[] => builtins;

const subscribed = new Map<string, Plugin>();

export const subscribedPlugins = (): Plugin[] =>
  allSubscriptions().map((s) => {
    let plugin = subscribed.get(s.url);
    if (plugin?.source !== s.source) {
      plugin = { source: s.source, manifest: manifestOf(s.source), url: s.url };
      subscribed.set(s.url, plugin);
    }
    return plugin;
  });

export const allPlugins = (): Plugin[] => [...builtins, ...subscribedPlugins()];

/** Finds a plugin by id; undefined without one. */
export const pluginById = (id: string): Plugin | undefined => allPlugins().find((p) => p.manifest.id === id);

/** The plugins providing the `capability` extension point, in install order. */
export const pluginsProviding = (capability: Capability): Plugin[] =>
  allPlugins().filter((p) => p.manifest.provides.includes(capability));

export const provides = (plugin: Plugin, capability: Capability) => plugin.manifest.provides.includes(capability);

/** The Referer a plugin's images need. */
export const imageReferer = (plugin: Plugin): string | null => plugin.manifest.imageReferer ?? null;

/** The image Referer of a plugin id (the history and the favorites store plugin ids); null once the plugin is gone. */
export function refererFor(pluginId: string): string | null {
  const plugin = pluginById(pluginId);
  return plugin ? imageReferer(plugin) : null;
}
