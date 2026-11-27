// The media library: which plugin providing catalog serves the home page, the rankings and search (the home source the user picked) and how data is taken through it.
// Pages take data through the functions here rather than calling Catalog themselves, since this carries the plugin's source and settings along.
import { Catalog, type Media, type MediaDetail, type MediaPage, type Section } from "ntv-native";
import { cancellable } from "../lib/cancel";
import { persisted } from "./persist";
import { builtinPlugins, type Plugin, pluginById, provides } from "./plugins";
import { isConfigured, refOf, settingsLoaded, settingsOf } from "./settings";
import { subscriptionsLoaded } from "./subscriptions";

/** The home source the user picked (a plugin id). */
const choice = persisted<{ primary: string | null }>("ntv.catalog.v1", { primary: null }, (raw) => {
  const primary = (raw as { primary?: unknown } | null)?.primary;
  return typeof primary === "string" || primary === null ? { primary } : null;
});

/** The default home source: the first built-in plugin providing a media library. */
const fallback = (): Plugin => {
  const plugin = builtinPlugins().find((p) => provides(p, "catalog"));
  if (!plugin) throw new Error("没有内置的媒体库插件");
  return plugin;
};

/** The plugin serving the home page, the rankings and search: the user's choice, or the default when none was picked, it is gone, it offers no media library or its settings are incomplete. */
export function primaryCatalog(): Plugin {
  const chosen = choice.get().primary;
  const plugin = chosen ? pluginById(chosen) : undefined;
  return plugin && provides(plugin, "catalog") && isConfigured(plugin) ? plugin : fallback();
}

export const isPrimary = (plugin: Plugin) => primaryCatalog().manifest.id === plugin.manifest.id;

export function setPrimaryCatalog(plugin: Plugin) {
  choice.set({ primary: plugin.manifest.id });
}

/** On uninstalling a plugin: the default takes over when it was the home source. */
export function forgetPrimary(pluginId: string) {
  if (choice.get().primary === pluginId) choice.set({ primary: null });
}

/** The source setting, the settings and the subscriptions are all read from storage, and the home page holds off until then so it does not load once with the default source and then switch. */
export const catalogReady = () => choice.loaded() && settingsLoaded() && subscriptionsLoaded();

/** The identity of the home source and its settings, which recreates the home page and search when it changes (a new source or a changed token both need a reload). */
export function primaryKey(): string {
  const plugin = primaryCatalog();
  return `${plugin.manifest.id}|${plugin.manifest.version}|${JSON.stringify(settingsOf(plugin))}`;
}

// The functions taking data below all accept a `signal` (a resource's info.signal and the like), which stops the plugin side too when aborted (lib/cancel).

/** The home page's sections (the plugin's catalog.home(), tidied up). */
export const fetchHome = (plugin: Plugin, signal?: AbortSignal): Promise<Section[]> =>
  Catalog.home(cancellable(refOf(plugin), signal));

export const fetchList = (plugin: Plugin, listId: string, page: number, signal?: AbortSignal): Promise<MediaPage> =>
  Catalog.list(cancellable(refOf(plugin), signal), listId, page);

export const fetchSearch = (plugin: Plugin, keyword: string, page: number, signal?: AbortSignal): Promise<MediaPage> =>
  Catalog.search(cancellable(refOf(plugin), signal), keyword, page);

export const fetchDetail = (plugin: Plugin, id: string, signal?: AbortSignal): Promise<MediaDetail | null> =>
  Catalog.detail(cancellable(refOf(plugin), signal), id);

/** The related items, an empty array when the plugin offers none. */
export const fetchRelated = (plugin: Plugin, id: string, signal?: AbortSignal): Promise<Media[]> =>
  Catalog.related(cancellable(refOf(plugin), signal), id);
