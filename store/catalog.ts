// The media library: which plugin providing catalog serves the home page, the rankings and search (the home source the user picked) and how data is taken through it.
// Pages take data through the functions here rather than calling Catalog themselves, since this carries the plugin's source and settings along.
// Includes a bounded TTL + in-flight request coalescing cache so transitions such as MediaDetail → Player and Home → MediaDetail reuse fresh results in 0 ms.
import { computed } from "nsh";
import { Catalog, type Media, type MediaDetail, type MediaPage, type PluginRef, type Section } from "ntv-native";
import { AsyncTtlCache } from "../lib/cache";
import { withCancel } from "../lib/cancel";
import { uiLanguage } from "../lib/i18n";
import { persisted } from "./persist";
import { builtinPlugins, type Plugin, pluginById, pluginIdentity, pluginsProviding, provides } from "./plugins";
import { isConfigured, pluginKey, refOf, settingsLoaded } from "./settings";
import { subscriptionsLoaded } from "./subscriptions";

/** Persisted NTV JS catalog configuration: primary home source plus ordered pinned secondary catalog IDs. */
export interface CatalogConfig {
  primary: string | null;
  pinned: string[];
}

function parseCatalogConfig(raw: unknown): CatalogConfig | null {
  // Gracefully parse legacy bare-string format (plugin ID directly).
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return { primary: trimmed.length > 0 ? trimmed : null, pinned: [] };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.primary !== undefined && r.primary !== null && typeof r.primary !== "string") return null;
  const primary = typeof r.primary === "string" && r.primary.trim().length > 0 ? r.primary.trim() : null;
  if (r.pinned !== undefined && !Array.isArray(r.pinned)) return null;
  const pinned: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(r.pinned)) {
    for (const item of r.pinned) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      pinned.push(id);
    }
  }
  return { primary, pinned };
}

/** The home source and pinned secondary catalogs the user picked (plugin ids). */
const choice = persisted<CatalogConfig>("ntv.catalog.v1", { primary: null, pinned: [] }, parseCatalogConfig);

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
  const id = plugin.manifest.id;
  choice.update((s) => (s.primary === id ? s : { ...s, primary: id }));
}

/** Ordered persisted IDs of NTV JS catalog plugins pinned to Home. */
export const pinnedCatalogIds = (): string[] => choice.get().pinned;

/** Whether `id` is currently in the persisted pinned NTV JS catalogs list. */
export const isPinnedCatalog = (id: string): boolean => choice.get().pinned.includes(id);

/** Configured secondary NTV JS catalog plugins (all installed configured catalog plugins excluding the primary home source). */
export const secondaryCatalogs = computed<Plugin[]>(() => {
  const primaryId = primaryCatalog().manifest.id;
  return pluginsProviding("catalog").filter((p) => p.manifest.id !== primaryId && isConfigured(p));
});

/** Resolved pinned NTV JS catalog plugins in display order (installed, configured, catalog-providing, never duplicating `primaryCatalog`). */
export const pinnedCatalogs = computed<Plugin[]>(() => {
  const primaryId = primaryCatalog().manifest.id;
  const out: Plugin[] = [];
  for (const id of choice.get().pinned) {
    if (id === primaryId) continue;
    const plugin = pluginById(id);
    if (plugin && provides(plugin, "catalog") && isConfigured(plugin)) {
      out.push(plugin);
    }
  }
  return out;
});

/** Toggles or explicitly sets whether NTV JS catalog plugin `id` is pinned to Home. Returns the resulting pinned state. */
export function togglePinnedCatalog(id: string, pinned?: boolean): boolean {
  const clean = id.trim();
  if (!clean) return false;
  let result = false;
  choice.update((s) => {
    const exists = s.pinned.includes(clean);
    const nextPinned = pinned ?? !exists;
    result = nextPinned;
    if (nextPinned === exists) return s;
    return {
      ...s,
      pinned: nextPinned ? [...s.pinned, clean] : s.pinned.filter((item) => item !== clean),
    };
  });
  return result;
}

/** Reorders pinned NTV JS catalogs according to `ids`; unknown IDs are ignored and unlisted pinned IDs stay appended in prior order. */
export function reorderPinnedCatalogs(ids: readonly string[]): void {
  choice.update((s) => {
    if (s.pinned.length <= 1) return s;
    const existing = new Set(s.pinned);
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const raw of ids) {
      const id = raw.trim();
      if (existing.has(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    for (const id of s.pinned) {
      if (!seen.has(id)) ordered.push(id);
    }
    const changed = ordered.some((id, idx) => id !== s.pinned[idx]);
    return changed ? { ...s, pinned: ordered } : s;
  });
}

/** On uninstalling a plugin: restores the default primary when it was the home source and removes it from pinned catalogs. */
export function forgetCatalog(pluginId: string): void {
  choice.update((s) => {
    const clearPrimary = s.primary === pluginId;
    const hadPinned = s.pinned.includes(pluginId);
    if (!clearPrimary && !hadPinned) return s;
    return {
      primary: clearPrimary ? null : s.primary,
      pinned: hadPinned ? s.pinned.filter((id) => id !== pluginId) : s.pinned,
    };
  });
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
