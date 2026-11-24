import { persisted } from "./persist";

export interface Source {
  id: string;
  name: string;
  api: string;
}

interface SourcesState {
  sources: Source[];
  currentId: string | null;
}

const state = persisted<SourcesState>("ntv.sources.v1", { sources: [], currentId: null }, parseState);

/** Whether the read at start-up has finished. */
export const sourcesLoaded = () => state.loaded();

export const allSources = () => state.get().sources;

export function currentSource(): Source | null {
  const { sources, currentId } = state.get();
  return sources.find((s) => s.id === currentId) ?? sources[0] ?? null;
}

export const hasSourceApi = (api: string) => state.get().sources.some((s) => s.api === api);

export function addSource(name: string, api: string): Source {
  const source: Source = { id: newId(), name, api };
  state.update((s) => ({ sources: [...s.sources, source], currentId: source.id }));
  return source;
}

export function removeSource(id: string) {
  state.update((s) => ({
    sources: s.sources.filter((source) => source.id !== id),
    currentId: s.currentId === id ? null : s.currentId,
  }));
}

export function selectSource(id: string) {
  state.update((s) => ({ ...s, currentId: id }));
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
  return {
    sources: r.sources.filter(isSource),
    currentId: typeof r.currentId === "string" ? r.currentId : null,
  };
}
