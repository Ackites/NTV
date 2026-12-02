// A plugin repository (index): one JSON file listing several plugins' URLs, capabilities and descriptions, so the user adds it once and can browse by capability and install from it.
// Underneath it still subscribes by URL one by one and the update and permission rules are unchanged: the capabilities an index states only group the display while the manifest decides on install.
// It holds no state (the added repositories are in store/indexes).
//
// {
//   "ntvPluginIndex": 2,
//   "name": "示例插件库",
//   "description": "optional",
//   "plugins": [{ "url": "douban-plus.js", "name": "豆瓣增强", "name:en": "Douban Plus", "provides": ["catalog"], "description": "optional" }]
// }
//
// A plugin URL may be relative (to the repository file) and an invalid entry (without a URL, a name or a capability) is skipped on its own.
// "name:en", "description:en" and the like give a language's texts, read where the app shows it, as the manifest's @name:en is.
import type { Capability } from "ntv-native";
import { t, uiLanguage } from "./i18n";

/** The index format's version, which has to match (a newer app cannot read it and an older one lacks the capability grouping). */
export const INDEX_FORMAT = 2;

/** The recognized capabilities (the same as a plugin manifest's @provides). */
const CAPABILITIES: readonly Capability[] = ["catalog", "source", "resolver", "theme"];

/** At most this many entries are read. */
const MAX_ENTRIES = 200;

export interface IndexEntry {
  /** The plugin URL (absolute). */
  url: string;
  name: string;
  /** The capabilities provided (as the index states them, in the manifest's order, at least one). */
  provides: Capability[];
  description: string | null;
}

export interface PluginIndex {
  name: string;
  description: string | null;
  entries: IndexEntry[];
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** `key` in `language` (`"name:en"`), else the plain one. */
const localized = (o: Record<string, unknown>, key: string, language: string) => text(o[`${key}:${language}`]) ?? text(o[key]);

/**
 * Reads a plugin repository, giving null when `text` is not one (a plugin's source, say) and throwing a reason when it is one in the wrong format.
 * `baseUrl` is the repository file's URL, used to resolve relative ones; the names and descriptions are those of `language` where the repository has them.
 */
export function parseIndex(source: string, baseUrl: string, language: string = uiLanguage()): PluginIndex | null {
  const trimmed = source.trim();
  if (!trimmed.startsWith("{")) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || !("ntvPluginIndex" in raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ntvPluginIndex !== "number" || r.ntvPluginIndex > INDEX_FORMAT) {
    throw new Error(t("plugins.index.too_new"));
  }
  if (r.ntvPluginIndex < INDEX_FORMAT) {
    throw new Error(t("plugins.index.too_old"));
  }
  const name = text(r.name);
  if (!name) throw new Error(t("plugins.index.no_name"));
  if (!Array.isArray(r.plugins)) throw new Error(t("plugins.index.no_plugins"));
  const seen = new Set<string>();
  const entries: IndexEntry[] = [];
  for (const item of r.plugins.slice(0, MAX_ENTRIES)) {
    const e = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const url = absolute(text(e.url), baseUrl);
    const entryName = text(e.name) && localized(e, "name", language);
    const provides = capabilities(e.provides);
    if (!url || !entryName || provides.length === 0 || seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, name: entryName, provides, description: localized(e, "description", language) });
  }
  return { name: localized(r, "name", language) ?? name, description: localized(r, "description", language), entries };
}

/** The capability list: recognized ones only, deduplicated and in written order, empty when it is not an array. */
function capabilities(value: unknown): Capability[] {
  if (!Array.isArray(value)) return [];
  const known = value.filter((v): v is Capability => typeof v === "string" && (CAPABILITIES as string[]).includes(v));
  return [...new Set(known)];
}

/** A URL relative to the repository file becomes absolute, null when it is not http(s). */
function absolute(url: string | null, base: string): string | null {
  if (!url) return null;
  try {
    const resolved = new URL(url, base);
    return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.href : null;
  } catch {
    return null;
  }
}
