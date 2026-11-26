// The plugin repositories (indexes) added: only the URL and the name are kept and the content is downloaded again each time it is opened. Persisted on the device.
import { persisted } from "./persist";

export interface SavedIndex {
  url: string;
  name: string;
  addedAt: number;
}

const state = persisted<SavedIndex[]>("ntv.plugin-indexes.v1", [], parseIndexes);

/** Every repository, the first added first. */
export const allIndexes = () => state.get();

export const indexByUrl = (url: string) => state.get().find((i) => i.url === url);

/** Records a repository, only updating the name when it already exists. */
export function saveIndex(url: string, name: string) {
  state.update((list) =>
    list.some((i) => i.url === url)
      ? list.map((i) => (i.url === url ? { ...i, name } : i))
      : [...list, { url, name, addedAt: Date.now() }],
  );
}

export function removeIndex(url: string) {
  state.update((list) => list.filter((i) => i.url !== url));
}

function parseIndexes(raw: unknown): SavedIndex[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (v): v is SavedIndex =>
      typeof v === "object" && v !== null && typeof v.url === "string" && typeof v.name === "string" && typeof v.addedAt === "number",
  );
}
