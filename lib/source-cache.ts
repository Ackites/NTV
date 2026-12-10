// Short-lived TTL + in-flight coalescing cache for playback source search and detail calls.
// Shares results seamlessly between automatic matching (lib/playback-source) and manual source picking (lib/source-search),
// avoiding duplicate QuickJS plugin invocations and network round trips. Errors and null details are never cached.
import { type SourceDetail, type SourcePage, Sources } from "ntv-native";
import type { ActiveInstance } from "../store/instances";
import { pluginIdentity } from "../store/plugins";
import { pluginKey } from "../store/settings";
import { AsyncTtlCache } from "./cache";
import { withCancel } from "./cancel";
import { uiLanguage } from "./i18n";

const TTL_MS = 60_000;
const searchCache = new AsyncTtlCache<SourcePage>(128, TTL_MS);
const detailCache = new AsyncTtlCache<SourceDetail | null>(64, TTL_MS);

/** Cached key prefix per ActiveInstance object identity (ActiveInstance is rebuilt whenever instance/plugin/settings/lang changes). */
const instancePrefixCache = new WeakMap<ActiveInstance, string>();

function prefixOf(source: ActiveInstance): string {
  let prefix = instancePrefixCache.get(source);
  if (prefix === undefined) {
    const cfg = source.instance.config;
    const cfgStr = Object.keys(cfg).length === 0 ? "{}" : JSON.stringify(cfg);
    prefix = `${source.instance.id}|${pluginIdentity(source.plugin)}|${pluginKey(source.plugin)}|${cfgStr}|${uiLanguage()}`;
    instancePrefixCache.set(source, prefix);
  }
  return prefix;
}

/** Searches a playback source with TTL caching and in-flight request coalescing. */
export const cachedSourceSearch = (
  source: ActiveInstance,
  keyword: string,
  page: number,
  signal?: AbortSignal,
  bypass?: boolean,
): Promise<SourcePage> =>
  searchCache.getOrLoad(
    `s|${prefixOf(source)}|${page}|${keyword}`,
    (inner) => withCancel(source.ref, inner, (ref) => Sources.search(ref, keyword, page)),
    { signal, bypass },
  );

/** Fetches a playback source film's detail with TTL caching and in-flight coalescing (null/errors are not cached). */
export const cachedSourceDetail = (
  source: ActiveInstance,
  itemId: string,
  signal?: AbortSignal,
  bypass?: boolean,
): Promise<SourceDetail | null> =>
  detailCache.getOrLoad(
    `d|${prefixOf(source)}|${itemId}`,
    (inner) => withCancel(source.ref, inner, (ref) => Sources.detail(ref, itemId)),
    { signal, bypass, shouldCache: (detail) => detail !== null },
  );
