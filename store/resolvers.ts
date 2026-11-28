// The enablement and order of the web resolver plugins: with several able to resolve one URL the earliest is used and disabled ones take no part.
// Only what the user adjusted is recorded: a plugin missing from the order (a freshly installed one) comes after in install order and is enabled by default.
import { type Move, moved } from "../lib/order";
import { persisted } from "./persist";
import { type Plugin, pluginsProviding } from "./plugins";
import { isConfigured } from "./settings";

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

/** The plugins providing web resolving, in the user's priority (unranked ones after, in install order). */
export function orderedResolvers(): Plugin[] {
  const order = state.get().order;
  const rank = (p: Plugin) => {
    const i = order.indexOf(p.manifest.id);
    return i < 0 ? order.length : i;
  };
  // A stable sort keeps the unranked ones in install order
  return pluginsProviding("resolver")
    .map((plugin, index) => ({ plugin, index }))
    .sort((a, b) => rank(a.plugin) - rank(b.plugin) || a.index - b.index)
    .map((x) => x.plugin);
}

export const isResolverEnabled = (plugin: Plugin) => !state.get().disabled.includes(plugin.manifest.id);

/** The plugins taking part: enabled with their required settings complete, by priority. */
export const activeResolvers = (): Plugin[] => orderedResolvers().filter((p) => isResolverEnabled(p) && isConfigured(p));

export function setResolverEnabled(plugin: Plugin, enabled: boolean) {
  const id = plugin.manifest.id;
  state.update((s) => ({ ...s, disabled: enabled ? s.disabled.filter((x) => x !== id) : [...new Set([...s.disabled, id])] }));
}

/** Adjusts the priority, recording the whole order after moving one within the order shown. */
export function moveResolver(plugin: Plugin, move: Move) {
  const ids = orderedResolvers().map((p) => p.manifest.id);
  state.update((s) => ({ ...s, order: moved(ids, ids.indexOf(plugin.manifest.id), move) }));
}

/** On uninstalling a plugin: its records are removed. */
export function forgetResolver(pluginId: string) {
  state.update((s) => ({ order: s.order.filter((x) => x !== pluginId), disabled: s.disabled.filter((x) => x !== pluginId) }));
}
