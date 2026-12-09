// Media → playback source: the playback source film (instance + film id) chosen for each media (media library plugin + entry id), remembered after an automatic or manual pick and used directly next time.
import { persisted } from "./persist";
import { type MediaKey, mediaKeyOf } from "./snapshot";

/** The playback source film bound. */
export interface Binding {
  /** The playback source instance id. */
  instance: string;
  /** The film id on that instance. */
  itemId: string;
  /** The title on the source (for display and troubleshooting). */
  title: string;
}

const state = persisted<Record<string, Binding>>("ntv.bindings.v2", {}, parseBindings);

/** Whether the read at start-up has finished. */
export const bindingsLoaded = () => state.loaded();

/** One media's binding; null without one. */
export const bindingOf = (m: MediaKey): Binding | null => state.get()[mediaKeyOf(m)] ?? null;

/** Whether two bindings point at the same playback source film. */
export const sameBinding = (a: Binding, b: Binding) => a.instance === b.instance && a.itemId === b.itemId;

/** Remembers (or replaces) a binding, writing nothing when it matches the existing one. */
export function setBinding(m: MediaKey, binding: Binding) {
  const key = mediaKeyOf(m);
  const current = state.get()[key];
  if (current && sameBinding(current, binding)) return;
  state.update((all) => ({ ...all, [key]: binding }));
}

/** Forgets a binding, so the next tap on "播放" matches by title again. */
export function removeBinding(m: MediaKey) {
  const key = mediaKeyOf(m);
  if (!(key in state.get())) return;
  state.update((all) => {
    if (!(key in all)) return all;
    const next = { ...all };
    delete next[key];
    return next;
  });
}

function parseBindings(raw: unknown): Record<string, Binding> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result: Record<string, Binding> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as Record<string, unknown> | null;
    if (v && typeof v.instance === "string" && typeof v.itemId === "string" && typeof v.title === "string") {
      result[key] = { instance: v.instance, itemId: v.itemId, title: v.title };
    }
  }
  return result;
}
