//
// {
//   "ntvPluginIndex": 1,
//   "name": "示例插件库",
//   "description": "optional",
//   "plugins": [{ "url": "douban-plus.js", "name": "豆瓣增强", "description": "可选" }]
// }
//

export const INDEX_FORMAT = 1;

/** At most this many entries are read. */
const MAX_ENTRIES = 200;

export interface IndexEntry {
  /** The plugin URL (absolute). */
  url: string;
  name: string;
  description: string | null;
}

export interface PluginIndex {
  name: string;
  description: string | null;
  entries: IndexEntry[];
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Reads a plugin repository, giving null when `text` is not one (a plugin's source, say) and throwing a Chinese reason when it is one in the wrong format.
 * `baseUrl` is the repository file's URL, used to resolve relative ones.
 */
export function parseIndex(source: string, baseUrl: string): PluginIndex | null {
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
    throw new Error("这个插件仓库的格式比应用新，请更新应用");
  }
  const name = text(r.name);
  if (!name) throw new Error("插件仓库缺少 name");
  if (!Array.isArray(r.plugins)) throw new Error("插件仓库缺少 plugins 列表");
  const seen = new Set<string>();
  const entries: IndexEntry[] = [];
  for (const item of r.plugins.slice(0, MAX_ENTRIES)) {
    const e = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const url = absolute(text(e.url), baseUrl);
    const entryName = text(e.name);
    if (!url || !entryName || seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, name: entryName, description: text(e.description) });
  }
  return { name, description: text(r.description), entries };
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
