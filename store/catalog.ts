// The media library: which plugin providing catalog serves the home page, the rankings and search (the home source the user picked) and how data is taken through it.
// Pages take data through the functions here rather than calling Catalog themselves, since this carries the plugin's source and settings along.
// Includes a bounded TTL + in-flight request coalescing cache so transitions such as MediaDetail → Player and Home → MediaDetail reuse fresh results in 0 ms.
import { Catalog, type Media, type MediaDetail, type MediaPage, type Section } from "ntv-native";
import { AsyncTtlCache } from "../lib/cache";
import { withCancel } from "../lib/cancel";
import { uiLanguage } from "../lib/i18n";
import { persisted } from "./persist";
import { allPlugins, builtinPlugins, type Plugin, pluginById, pluginIdentity, provides } from "./plugins";
import { allSettings, isConfigured, pluginKey, refOf, settingsLoaded } from "./settings";
import { subscriptionsLoaded } from "./subscriptions";

/** The home source the user picked (a plugin id). */
const choice = persisted<{ primary: string | null }>("ntv.catalog.v1", { primary: null }, (raw) => {
  const primary = (raw as { primary?: unknown } | null)?.primary;
  return typeof primary === "string" || primary === null ? { primary } : null;
});

/** The default home source: the first built-in plugin providing a media library. */
const fallback = (): Plugin => {
  const list = builtinPlugins();
  for (let i = 0; i < list.length; i++) {
    if (provides(list[i], "catalog")) return list[i];
  }
  throw new Error("no built-in media library plugin");
};

let primaryCache: {
  chosen: string | null;
  plugins: Plugin[];
  settings: Record<string, Record<string, string>>;
  plugin: Plugin;
} | null = null;

/** The plugin serving the home page, the rankings and search: the user's choice, or the default when none was picked, it is gone, it offers no media library or its settings are incomplete. */
export function primaryCatalog(): Plugin {
  const chosen = choice.get().primary;
  const plugins = allPlugins();
  const settings = allSettings();
  if (primaryCache !== null && primaryCache.chosen === chosen && primaryCache.plugins === plugins && primaryCache.settings === settings) {
    return primaryCache.plugin;
  }
  const picked = chosen ? pluginById(chosen) : undefined;
  const plugin = picked && provides(picked, "catalog") && isConfigured(picked) ? picked : fallback();
  primaryCache = { chosen, plugins, settings, plugin };
  return plugin;
}

export const isPrimary = (plugin: Plugin) => primaryCatalog().manifest.id === plugin.manifest.id;

export function setPrimaryCatalog(plugin: Plugin) {
  if (choice.get().primary === plugin.manifest.id) return;
  choice.set({ primary: plugin.manifest.id });
}

/** On uninstalling a plugin: the default takes over when it was the home source. */
export function forgetPrimary(pluginId: string) {
  if (choice.get().primary === pluginId) choice.set({ primary: null });
}

/** The source setting, the settings and the subscriptions are all read from storage, and the home page holds off until then so it does not load once with the default source and then switch. */
export const catalogReady = () => choice.loaded() && settingsLoaded() && subscriptionsLoaded();

/** The identity of the home source and its settings, which recreates the home page and search when it changes (a new source or a changed token both need a reload). */
export const primaryKey = (): string => pluginKey(primaryCatalog());

// ---------------------------------------------------------------- TTL + in-flight coalescing caches

const homeCache = new AsyncTtlCache<Section[]>(16, 120_000);
const listCache = new AsyncTtlCache<MediaPage>(64, 60_000);
const detailCache = new AsyncTtlCache<MediaDetail | null>(96, 180_000);
const searchCache = new AsyncTtlCache<MediaPage>(128, 60_000);
const relatedCache = new AsyncTtlCache<Media[]>(96, 180_000);

function cachePrefix(plugin: Plugin): string {
  return `${pluginIdentity(plugin)}|${pluginKey(plugin)}|${uiLanguage()}`;
}

export interface FetchOptions {
  /** Bypasses cached values and forces a fresh plugin call (e.g. explicit pull-to-refresh). */
  bypass?: boolean;
}

// The functions taking data below all accept a `signal` (a resource's info.signal and the like), which stops the plugin side too when aborted (lib/cancel).

/** The home page's sections (the plugin's catalog.home(), tidied up). */
export function fetchHome(plugin: Plugin, signal?: AbortSignal, options?: FetchOptions): Promise<Section[]> {
  const ref = refOf(plugin);
  const key = `h|${cachePrefix(plugin)}`;
  return homeCache.getOrLoad(key, (inner) => withCancel(ref, inner, (r) => Catalog.home(r)), { signal, bypass: options?.bypass });
}

export function fetchList(plugin: Plugin, listId: string, page: number, signal?: AbortSignal, options?: FetchOptions): Promise<MediaPage> {
  const ref = refOf(plugin);
  const key = `l|${cachePrefix(plugin)}|${listId}|${page}`;
  return listCache.getOrLoad(key, (inner) => withCancel(ref, inner, (r) => Catalog.list(r, listId, page)), { signal, bypass: options?.bypass });
}

export function fetchSearch(plugin: Plugin, keyword: string, page: number, signal?: AbortSignal, options?: FetchOptions): Promise<MediaPage> {
  const ref = refOf(plugin);
  const key = `s|${cachePrefix(plugin)}|${page}|${keyword}`;
  return searchCache.getOrLoad(key, (inner) => withCancel(ref, inner, (r) => Catalog.search(r, keyword, page)), { signal, bypass: options?.bypass });
}

export function fetchDetail(plugin: Plugin, id: string, signal?: AbortSignal, options?: FetchOptions): Promise<MediaDetail | null> {
  const ref = refOf(plugin);
  const key = `d|${cachePrefix(plugin)}|${id}`;
  return detailCache.getOrLoad(
    key,
    (inner) => withCancel(ref, inner, (r) => Catalog.detail(r, id)),
    { signal, bypass: options?.bypass, shouldCache: (detail) => detail !== null },
  );
}

/** The related items, an empty array when the plugin offers none. */
export function fetchRelated(plugin: Plugin, id: string, signal?: AbortSignal, options?: FetchOptions): Promise<Media[]> {
  const ref = refOf(plugin);
  const key = `r|${cachePrefix(plugin)}|${id}`;
  return relatedCache.getOrLoad(key, (inner) => withCancel(ref, inner, (r) => Catalog.related(r, id)), { signal, bypass: options?.bypass });
}
