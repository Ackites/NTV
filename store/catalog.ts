// The media library: which plugin providing catalog serves the home page, the rankings and search (the home source the user picked) and how data is taken through it.
// Pages take data through the functions here rather than calling Catalog themselves, since this carries the plugin's source and settings along.
// Includes a bounded TTL + in-flight request coalescing cache so transitions such as MediaDetail → Player and Home → MediaDetail reuse fresh results in 0 ms.
import { computed } from "nsh";
import { Catalog, type Media, type MediaDetail, type MediaPage, type PluginRef, type Section } from "ntv-native";
import { AsyncTtlCache } from "../lib/cache";
import { withCancel } from "../lib/cancel";
import { uiLanguage } from "../lib/i18n";
import { persisted } from "./persist";
import { builtinPlugins, type Plugin, pluginById, pluginIdentity, provides } from "./plugins";
import { isConfigured, pluginKey, refOf, settingsLoaded } from "./settings";
import { subscriptionsLoaded } from "./subscriptions";

/** The home source the user picked (a plugin id). */
const choice = persisted<{ primary: string | null }>("ntv.catalog.v1", { primary: null }, (raw) => {
  const primary = (raw as { primary?: unknown } | null)?.primary;
  return typeof primary === "string" || primary === null ? { primary } : null;
});

/** The default home source: the first built-in plugin providing a media library. */
function fallback(): Plugin {
  const found = builtinPlugins().find((p) => provides(p, "catalog"));
  if (!found) throw new Error("no built-in media library plugin");
  return found;
}

/** The plugin serving the home page, the rankings and search: the user's choice, or the default when none was picked, it is gone, it offers no media library or its settings are incomplete. */
export const primaryCatalog = computed<Plugin>(() => {
  const chosen = choice.get().primary;
  const picked = chosen ? pluginById(chosen) : undefined;
  return picked && provides(picked, "catalog") && isConfigured(picked) ? picked : fallback();
});

export const isPrimary = (plugin: Plugin) => primaryCatalog().manifest.id === plugin.manifest.id;

export function setPrimaryCatalog(plugin: Plugin) {
  if (choice.get().primary !== plugin.manifest.id) choice.set({ primary: plugin.manifest.id });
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

const cachePrefix = (plugin: Plugin) => `${pluginIdentity(plugin)}|${pluginKey(plugin)}|${uiLanguage()}`;

export interface FetchOptions {
  /** Bypasses cached values and forces a fresh plugin call (e.g. explicit pull-to-refresh). */
  bypass?: boolean;
}

function cachedCall<T>(
  cache: AsyncTtlCache<T>,
  plugin: Plugin,
  key: string,
  call: (ref: PluginRef) => Promise<T>,
  signal?: AbortSignal,
  options?: FetchOptions & { shouldCache?: (value: T) => boolean },
): Promise<T> {
  const ref = refOf(plugin);
  return cache.getOrLoad(key, (inner) => withCancel(ref, inner, call), {
    signal,
    bypass: options?.bypass,
    shouldCache: options?.shouldCache,
  });
}

// The functions taking data below all accept a `signal` (a resource's info.signal and the like), which stops the plugin side too when aborted (lib/cancel).

/** The home page's sections (the plugin's catalog.home(), tidied up). */
export const fetchHome = (plugin: Plugin, signal?: AbortSignal, options?: FetchOptions): Promise<Section[]> =>
  cachedCall(homeCache, plugin, `h|${cachePrefix(plugin)}`, (r) => Catalog.home(r), signal, options);

export const fetchList = (plugin: Plugin, listId: string, page: number, signal?: AbortSignal, options?: FetchOptions): Promise<MediaPage> =>
  cachedCall(listCache, plugin, `l|${cachePrefix(plugin)}|${listId}|${page}`, (r) => Catalog.list(r, listId, page), signal, options);

export const fetchSearch = (plugin: Plugin, keyword: string, page: number, signal?: AbortSignal, options?: FetchOptions): Promise<MediaPage> =>
  cachedCall(searchCache, plugin, `s|${cachePrefix(plugin)}|${page}|${keyword}`, (r) => Catalog.search(r, keyword, page), signal, options);

export const fetchDetail = (plugin: Plugin, id: string, signal?: AbortSignal, options?: FetchOptions): Promise<MediaDetail | null> =>
  cachedCall(detailCache, plugin, `d|${cachePrefix(plugin)}|${id}`, (r) => Catalog.detail(r, id), signal, {
    ...options,
    shouldCache: (detail) => detail !== null,
  });

/** The related items, an empty array when the plugin offers none. */
export const fetchRelated = (plugin: Plugin, id: string, signal?: AbortSignal, options?: FetchOptions): Promise<Media[]> =>
  cachedCall(relatedCache, plugin, `r|${cachePrefix(plugin)}|${id}`, (r) => Catalog.related(r, id), signal, options);
