import {
  type EnvSpec,
  type ExtensionManifest,
  Library,
  type MediaDetail,
  type MediaList,
  type MediaPage,
} from "ntv-native";
import { persisted } from "./persist";

export interface Extension {
  manifest: ExtensionManifest;
  source: string;
}

export interface MediaRef {
  ext: string;
  id: string;
  title: string;
  poster?: string | null;
  backdrop?: string | null;
}

const builtins: Extension[] = Library.builtins().map((source) => ({ source, manifest: Library.manifest(source) }));

export const allExtensions = (): Extension[] => builtins;

export const extensionById = (id: string): Extension | undefined => builtins.find((e) => e.manifest.id === id);

export const imageReferer = (ext: Extension): string | null => ext.manifest.imageReferer ?? null;

export function refererFor(extId: string): string | null {
  const ext = extensionById(extId);
  return ext ? imageReferer(ext) : null;
}

const env = persisted<Record<string, Record<string, string>>>("ntv.extension-env.v1", {}, (raw) =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, Record<string, string>>) : null,
);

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
