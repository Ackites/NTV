import { persisted } from "./persist";

export interface Source {
  id: string;
  name: string;
  api: string;
}

interface SourcesState {
  sources: Source[];
}

const state = persisted<SourcesState>("ntv.sources.v1", { sources: [] }, parseState);

/** Whether the read at start-up has finished. */
export const sourcesLoaded = () => state.loaded();

export const allSources = () => state.get().sources;

export const hasSourceApi = (api: string) => state.get().sources.some((s) => s.api === api);

export function addSource(name: string, api: string): Source {
  const source: Source = { id: newId(), name, api };
  state.update((s) => ({ sources: [...s.sources, source] }));
  return source;
}

export function renameSource(id: string, name: string) {
  state.update((s) => ({ sources: s.sources.map((source) => (source.id === id ? { ...source, name } : source)) }));
}

export const sourceById = (id: string) => state.get().sources.find((s) => s.id === id) ?? null;

export function removeSource(id: string) {
  state.update((s) => ({ sources: s.sources.filter((source) => source.id !== id) }));
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function isSource(value: unknown): value is Source {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.name === "string" && typeof v.api === "string";
}

function parseState(raw: unknown): SourcesState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.sources)) return null;
  return { sources: r.sources.filter(isSource) };
}
