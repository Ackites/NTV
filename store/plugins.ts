// The installed plugins: the built-in ones (shipped with the app) plus third-party ones (subscribed by URL or added by pasting a script). The app's media library, playback source and other capabilities all come from here.
// A read-only registry: subscriptions are added, changed and removed in store/subscriptions and uninstalling (with the settings and instances) is in store/uninstall.
// Manifests come with the texts of the language shown (a plugin's @name:en and the like), read again when it changes.
import { computed } from "nsh";
import { type Capability, type PluginManifest, Plugins } from "ntv-native";
import { t, type UiLanguage, uiLanguage } from "../lib/i18n";
import { allSubscriptions, subscriptionManifest } from "./subscriptions";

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
export const originLabel = (origin: PluginOrigin) => t(`plugins.origin.${origin}`);

/** The subtitle: "内置" alone for a built-in plugin and with the version for a third-party one. */
export const originText = (plugin: Plugin) =>
  plugin.origin === "builtin" ? originLabel("builtin") : t("plugins.origin_version", { origin: originLabel(plugin.origin), version: plugin.manifest.version });

/** The built-in plugins by language, read once per language; the first providing a media library is the default home source. */
const builtinsIn = new Map<UiLanguage, { list: Plugin[]; ids: Set<string> }>();

/** The built-in plugins with their manifests in `language` (lazy, cached once per language). */
function builtinsFor(language: UiLanguage): { list: Plugin[]; ids: Set<string> } {
  let entry = builtinsIn.get(language);
  if (!entry) {
    const list: Plugin[] = Plugins.builtins(language).map((b) => ({
      manifest: b.manifest,
      source: b.source,
      origin: "builtin",
      url: null,
    }));
    entry = { list, ids: new Set(list.map((p) => p.manifest.id)) };
    builtinsIn.set(language, entry);
  }
  return entry;
}

interface RegistrySnapshot {
  lang: UiLanguage;
  subscribed: Plugin[];
  all: Plugin[];
  byId: Map<string, Plugin>;
  referers: Map<string, string | null>;
  byCapability: Record<Capability, Plugin[]>;
}

const EMPTY_PLUGINS: Plugin[] = [];

/**
 * Memoized registry snapshot rebuilt only when `uiLanguage()` or `allSubscriptions()` changes.
 * Reuses existing third-party Plugin objects whenever `id`, `source`, and `url` match (O(1) pointer equality on source),
 * returning `prev` unchanged on metadata-only subscription updates (like `checkedAt`) so downstream computeds never fire.
 */
const snapshot = computed<RegistrySnapshot>((prev?: RegistrySnapshot) => {
  const lang = uiLanguage();
  const subs = allSubscriptions();
  const built = builtinsFor(lang);
  const sameLang = prev !== undefined && prev.lang === lang;
  const prevById = sameLang ? prev.byId : null;
  const prevSub = sameLang ? prev.subscribed : null;

  let sameSubscribed = prevSub !== null && prevSub.length === subs.length;
  const subscribed = subs.map((s, i) => {
    const manifest = subscriptionManifest(s, lang);
    const existing = prevById?.get(manifest.id);
    const plugin: Plugin =
      existing && existing.origin !== "builtin" && existing.source === s.source && existing.url === s.url
        ? existing
        : { source: s.source, manifest, origin: s.url === null ? "pasted" : "subscribed", url: s.url };
    if (sameSubscribed && prevSub![i] !== plugin) sameSubscribed = false;
    return plugin;
  });

  if (sameSubscribed && prev !== undefined) return prev;

  const all = [...built.list, ...subscribed];
  const byId = new Map<string, Plugin>();
  const referers = new Map<string, string | null>();
  const byCapability: Record<Capability, Plugin[]> = { catalog: [], source: [], resolver: [], theme: [] };
  for (const p of all) {
    const id = p.manifest.id;
    byId.set(id, p);
    referers.set(id, p.manifest.imageReferer ?? null);
    for (const cap of p.manifest.provides) byCapability[cap].push(p);
  }
  return { lang, subscribed, all, byId, referers, byCapability };
});

/** Whether it is a built-in plugin's id, which a subscribed plugin may not reuse. */
export const isBuiltinId = (id: string) => builtinsFor(uiLanguage()).ids.has(id);

/** The built-in plugins. */
export const builtinPlugins = (): Plugin[] => builtinsFor(uiLanguage()).list;

/** Every plugin: built-in ones first and third-party ones after. */
export const allPlugins = (): Plugin[] => snapshot().all;

/** Finds a plugin by id in O(1); undefined without one. */
export const pluginById = (id: string): Plugin | undefined => snapshot().byId.get(id);

/** The plugins providing the `capability` extension point, in install order (O(1) cached). */
export const pluginsProviding = (capability: Capability): Plugin[] => snapshot().byCapability[capability] ?? EMPTY_PLUGINS;

export const provides = (plugin: Plugin, capability: Capability) => plugin.manifest.provides.includes(capability);

/** The Referer a plugin's images need. */
export const imageReferer = (plugin: Plugin): string | null => plugin.manifest.imageReferer ?? null;

/** Monotonic object identity per Plugin instance (changes whenever a plugin's source, URL, or language changes, even at the same version). */
const pluginIds = new WeakMap<Plugin, number>();
let nextPluginId = 1;

export function pluginIdentity(plugin: Plugin): number {
  let id = pluginIds.get(plugin);
  if (id === undefined) {
    id = nextPluginId++;
    pluginIds.set(plugin, id);
  }
  return id;
}

/** The image Referer of a plugin id in O(1); null once the plugin is gone. */
export const refererFor = (pluginId: string): string | null => snapshot().referers.get(pluginId) ?? null;
