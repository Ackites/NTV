// The installed plugins: the built-in ones (shipped with the app) plus third-party ones (subscribed by URL or added by pasting a script). The app's media library, playback source and other capabilities all come from here.
// A read-only registry: subscriptions are added, changed and removed in store/subscriptions and uninstalling (with the settings and instances) is in store/uninstall.
// Manifests come with the texts of the language shown (a plugin's @name:en and the like), read again when it changes.
import { type Capability, type PluginManifest, Plugins } from "ntv-native";
import { allSubscriptions, manifestOf } from "./subscriptions";
import { t, type UiLanguage, uiLanguage } from "../lib/i18n";

/** Where a plugin comes from: built in, subscribed by URL or added by pasting a script. */
export type PluginOrigin = "builtin" | "subscribed" | "pasted";

/** One installed plugin: its manifest, source code, origin and subscription URL (null unless subscribed by URL). */
export interface Plugin {
  manifest: PluginManifest;
  source: string;
  origin: PluginOrigin;
  url: string | null;
}

/** The origin's name, used in the plugin list and as the subtitle of the picker page. */
export const originLabel = (origin: PluginOrigin) =>
  origin === "builtin" ? t("plugins.origin.builtin") : origin === "subscribed" ? t("plugins.origin.subscribed") : t("plugins.origin.pasted");

/** The subtitle: "内置" alone for a built-in plugin and with the version for a third-party one. */
export const originText = (plugin: Plugin) =>
  plugin.origin === "builtin" ? originLabel("builtin") : t("plugins.origin_version", { origin: originLabel(plugin.origin), version: plugin.manifest.version });

/** The built-in plugins by language, read once per language; the first providing a media library is the default home source. */
const builtinsIn = new Map<UiLanguage, Plugin[]>();

/** The built-in plugins with their manifests in the language shown (reading it follows the language). */
function builtins(): Plugin[] {
  const language = uiLanguage();
  let list = builtinsIn.get(language);
  if (!list) {
    list = Plugins.builtins(language).map((b) => ({ manifest: b.manifest, source: b.source, origin: "builtin", url: null }));
    builtinsIn.set(language, list);
  }
  return list;
}

/** Whether it is a built-in plugin's id, which a subscribed plugin may not reuse. */
export const isBuiltinId = (id: string) => builtins().some((p) => p.manifest.id === id);

/** The built-in plugins. */
export const builtinPlugins = (): Plugin[] => builtins();

/** Third-party plugins are cached by language and source, a new object only for a changed source or language, so an unrelated field such as the check time does not rebuild the pages. */
const installed = new Map<string, Plugin>();

/** The third-party plugins, the first added first. */
export const subscribedPlugins = (): Plugin[] =>
  allSubscriptions().map((s) => {
    const key = `${uiLanguage()}
${s.source}`;
    let plugin = installed.get(key);
    if (plugin?.url !== s.url) {
      plugin = { source: s.source, manifest: manifestOf(s.source), origin: s.url === null ? "pasted" : "subscribed", url: s.url };
      installed.set(key, plugin);
    }
    return plugin;
  });

/** Every plugin: built-in ones first and third-party ones after. */
export const allPlugins = (): Plugin[] => [...builtins(), ...subscribedPlugins()];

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
