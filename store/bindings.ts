import { persisted } from "./persist";

export interface Binding {
  api: string;
  vodId: string;
  name: string;
}

export interface MediaKey {
  ext: string;
  id: string;
}

const keyOf = (m: MediaKey) => `${m.ext}|${m.id}`;

const state = persisted<Record<string, Binding>>("ntv.bindings.v1", {}, parseBindings);

/** Whether the read at start-up has finished. */
export const bindingsLoaded = () => state.loaded();

/** One media's binding; null without one. */
export const bindingOf = (m: MediaKey): Binding | null => state.get()[keyOf(m)] ?? null;

/** Remembers (or replaces) a binding, writing nothing when it matches the existing one. */
export function setBinding(m: MediaKey, binding: Binding) {
  const current = bindingOf(m);
  if (current && current.api === binding.api && current.vodId === binding.vodId) return;
  state.update((all) => ({ ...all, [keyOf(m)]: binding }));
}

export function clearBinding(m: MediaKey) {
  state.update((all) => {
    const next = { ...all };
    delete next[keyOf(m)];
    return next;
  });
}

function parseBindings(raw: unknown): Record<string, Binding> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result: Record<string, Binding> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as Record<string, unknown> | null;
    if (v && typeof v.api === "string" && typeof v.vodId === "string" && typeof v.name === "string") {
      result[key] = { api: v.api, vodId: v.vodId, name: v.name };
    }
  }
  return result;
}
