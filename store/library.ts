import {
  type EnvSpec,
  type ExtensionManifest,
  Library,
  type MediaDetail,
  type MediaList,
  type MediaPage,
} from "ntv-native";
import { persisted } from "./persist";
import { allSubscriptions, manifestOf, removeSubscription, subscriptionsLoaded } from "./subscriptions";

export interface Extension {
  manifest: ExtensionManifest;
  source: string;
  url: string | null;
}

const builtins: Extension[] = Library.builtins().map((source) => ({ source, manifest: Library.manifest(source), url: null }));

export const isBuiltinId = (id: string) => builtins.some((e) => e.manifest.id === id);

const subscribed = new Map<string, Extension>();

export const subscribedExtensions = (): Extension[] =>
  allSubscriptions().map((s) => {
    let ext = subscribed.get(s.url);
    if (ext?.source !== s.source) {
      ext = { source: s.source, manifest: manifestOf(s.source), url: s.url };
      subscribed.set(s.url, ext);
    }
    return ext;
  });

export const allExtensions = (): Extension[] => [...builtins, ...subscribedExtensions()];

export const extensionById = (id: string): Extension | undefined => allExtensions().find((e) => e.manifest.id === id);

export const imageReferer = (ext: Extension): string | null => ext.manifest.imageReferer ?? null;

export function refererFor(extId: string): string | null {
  const ext = extensionById(extId);
  return ext ? imageReferer(ext) : null;
}

const env = persisted<Record<string, Record<string, string>>>("ntv.extension-env.v1", {}, parseEnv);

export const envOf = (ext: Extension): Record<string, string> => env.get()[ext.manifest.id] ?? {};

export function setEnv(ext: Extension, name: string, value: string) {
  env.update((all) => {
    const current = { ...(all[ext.manifest.id] ?? {}) };
    if (value.trim()) current[name] = value.trim();
    else delete current[name];
    return { ...all, [ext.manifest.id]: current };
  });
}

export const missingEnv = (ext: Extension): EnvSpec[] => ext.manifest.env.filter((spec) => !envOf(ext)[spec.name]);

const settings = persisted<{ primary: string | null }>("ntv.library.v1", { primary: null }, (raw) => {
  const primary = (raw as { primary?: unknown } | null)?.primary;
  return typeof primary === "string" || primary === null ? { primary } : null;
});

export function primaryExtension(): Extension {
  const chosen = settings.get().primary;
  const ext = chosen ? extensionById(chosen) : undefined;
  return ext && missingEnv(ext).length === 0 ? ext : builtins[0];
}

export const isPrimary = (ext: Extension) => primaryExtension().manifest.id === ext.manifest.id;

export function setPrimaryExtension(ext: Extension) {
  settings.set({ primary: ext.manifest.id });
}

/** The source setting, the settings and the subscriptions are all read from storage, and the home page holds off until then so it does not load once with the default source and then switch. */
export const libraryReady = () => settings.loaded() && env.loaded() && subscriptionsLoaded();

export function removeExtension(ext: Extension) {
  if (!ext.url) return;
  const id = ext.manifest.id;
  removeSubscription(ext.url);
  env.update((all) => {
    const next = { ...all };
    delete next[id];
    return next;
  });
  if (settings.get().primary === id) settings.set({ primary: null });
}

/** The identity of the home source and its settings, which recreates the home page and search when it changes (a new source or a changed token both need a reload). */
export function primaryKey(): string {
  const ext = primaryExtension();
  return `${ext.manifest.id}|${JSON.stringify(envOf(ext))}`;
}

export const fetchLists = (ext: Extension): Promise<MediaList[]> => Library.lists(ext.source, envOf(ext));

export const fetchList = (ext: Extension, listId: string, page: number): Promise<MediaPage> =>
  Library.list(ext.source, envOf(ext), listId, page);

export const fetchSearch = (ext: Extension, keyword: string, page: number): Promise<MediaPage> =>
  Library.search(ext.source, envOf(ext), keyword, page);

export const fetchDetail = (ext: Extension, id: string): Promise<MediaDetail | null> =>
  Library.detail(ext.source, envOf(ext), id);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseEnv(raw: unknown): Record<string, Record<string, string>> | null {
  if (!isRecord(raw)) return null;
  const result: Record<string, Record<string, string>> = {};
  for (const [id, values] of Object.entries(raw)) {
    if (!isRecord(values)) continue;
    result[id] = Object.fromEntries(Object.entries(values).filter((e): e is [string, string] => typeof e[1] === "string"));
  }
  return result;
}
