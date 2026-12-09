// The enablement and order of the web resolver plugins: with several able to resolve one URL the earliest is used and disabled ones take no part.
// Only what the user adjusted is recorded: a plugin missing from the order (a freshly installed one) comes after in install order and is enabled by default.
import { type Move, moved } from "../lib/order";
import { persisted } from "./persist";
import { type Plugin, pluginsProviding } from "./plugins";
import { allSettings, isConfigured } from "./settings";

interface Prefs {
  /** The plugin ids by priority. */
  order: string[];
  /** The disabled plugin ids. */
  disabled: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const state = persisted<Prefs>("ntv.resolvers.v1", { order: [], disabled: [] }, (raw) => {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  return { order: strings(r.order), disabled: strings(r.disabled) };
});

let resolverCache: {
  prefs: Prefs;
  plugins: Plugin[];
  settings: Record<string, Record<string, string>>;
  disabledSet: Set<string>;
  ordered: Plugin[];
  active: Plugin[];
  version: number;
} | null = null;

let versionCounter = 0;

function snapshot() {
  const prefs = state.get();
  const plugins = pluginsProviding("resolver");
  const settings = allSettings();
  if (resolverCache !== null && resolverCache.prefs === prefs && resolverCache.plugins === plugins && resolverCache.settings === settings) {
    return resolverCache;
  }

  const disabledSet = new Set(prefs.disabled);
  let ordered: Plugin[];
  if (prefs.order.length === 0 || plugins.length <= 1) {
    ordered = plugins;
  } else {
    const rankMap = new Map<string, number>();
    for (let i = 0; i < prefs.order.length; i++) rankMap.set(prefs.order[i], i);
    const fallback = prefs.order.length;
    ordered = plugins
      .map((plugin, index) => ({ plugin, index, rank: rankMap.get(plugin.manifest.id) ?? fallback }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((x) => x.plugin);
  }

  const active: Plugin[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const p = ordered[i];
    if (!disabledSet.has(p.manifest.id) && isConfigured(p)) active.push(p);
  }

  // Only bump version when the effective active resolver list or versions changed.
  let version = resolverCache?.version ?? 0;
  const prevActive = resolverCache?.active;
  let sameActive = prevActive !== undefined && prevActive.length === active.length;
  if (sameActive) {
    for (let i = 0; i < active.length; i++) {
      if (
        prevActive![i].manifest.id !== active[i].manifest.id ||
        prevActive![i].manifest.version !== active[i].manifest.version ||
        prevActive![i].source !== active[i].source
      ) {
        sameActive = false;
        break;
      }
    }
  }
  if (!sameActive) version = ++versionCounter;

  resolverCache = { prefs, plugins, settings, disabledSet, ordered, active, version };
  return resolverCache;
}

/** The plugins providing web resolving, in the user's priority (unranked ones after, in install order). */
export function orderedResolvers(): Plugin[] {
  return snapshot().ordered;
}

export const isResolverEnabled = (plugin: Plugin) => !snapshot().disabledSet.has(plugin.manifest.id);

/** The plugins taking part: enabled with their required settings complete, by priority (O(1) cached). */
export const activeResolvers = (): Plugin[] => snapshot().active;

/** Monotonic version integer incremented only when the effective active resolver list changes (for O(1) cache validation). */
export const activeResolversVersion = (): number => snapshot().version;

export function setResolverEnabled(plugin: Plugin, enabled: boolean) {
  const id = plugin.manifest.id;
  state.update((s) => {
    const has = s.disabled.includes(id);
    if (enabled ? !has : has) return s;
    return { ...s, disabled: enabled ? s.disabled.filter((x) => x !== id) : [...s.disabled, id] };
  });
}

/** Adjusts the priority, recording the whole order after moving one within the order shown. */
export function moveResolver(plugin: Plugin, move: Move) {
  const ids = orderedResolvers().map((p) => p.manifest.id);
  state.update((s) => ({ ...s, order: moved(ids, ids.indexOf(plugin.manifest.id), move) }));
}

/** On uninstalling a plugin: its records are removed. */
export function forgetResolver(pluginId: string) {
  state.update((s) => {
    if (!s.order.includes(pluginId) && !s.disabled.includes(pluginId)) return s;
    return { order: s.order.filter((x) => x !== pluginId), disabled: s.disabled.filter((x) => x !== pluginId) };
  });
}
