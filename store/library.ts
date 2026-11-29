// Library directories: the directories the user picked on each playback source (playback source instance + directory path), where the scanning starts. There are few, so they live in Storage;
// the films scanned and the scrape results live in the library index file (store/library-index). Deleting a directory deletes the films found in it.
import { persisted } from "./persist";
import { updateLibraryIndex } from "./library-index";

/** One library directory. */
export interface LibraryRoot {
  /** The playback source instance id. */
  instance: string;
  /** The path in the plugin's notation (SourceFolder.path; an empty string being the root). */
  path: string;
  /** The displayed path, such as "影视 / 电影". */
  name: string;
}

interface LibraryState {
  roots: LibraryRoot[];
  /** When the last complete scan finished (ms), since an automatic one runs daily. */
  scannedAt: number | null;
}

const state = persisted<LibraryState>("ntv.library.v1", { roots: [], scannedAt: null }, parseState);

export const libraryLoaded = () => state.loaded();
export const libraryRoots = () => state.get().roots;
export const lastScanAt = () => state.get().scannedAt;

export const sameRoot = (a: Pick<LibraryRoot, "instance" | "path">, b: Pick<LibraryRoot, "instance" | "path">) =>
  a.instance === b.instance && a.path === b.path;

export const hasRoot = (instance: string, path: string) => libraryRoots().some((r) => sameRoot(r, { instance, path }));

/** Adds a directory (not adding one that already exists). */
export function addRoot(root: LibraryRoot) {
  if (hasRoot(root.instance, root.path)) return;
  state.update((s) => ({ ...s, roots: [...s.roots, root] }));
}

export function removeRoot(root: Pick<LibraryRoot, "instance" | "path">) {
  state.update((s) => ({ ...s, roots: s.roots.filter((r) => !sameRoot(r, root)) }));
  updateLibraryIndex((index) => ({
    ...index,
    entries: index.entries.filter((e) => !(e.instance === root.instance && e.root === root.path)),
  }));
}

/** Deletes the directories whose instance is gone (cleaned up while scanning). */
export function pruneRoots(alive: (instance: string) => boolean) {
  if (libraryRoots().every((r) => alive(r.instance))) return;
  state.update((s) => ({ ...s, roots: s.roots.filter((r) => alive(r.instance)) }));
}

export function markScanned(at: number) {
  state.update((s) => ({ ...s, scannedAt: at }));
}

function parseState(raw: unknown): LibraryState | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.roots)) return null;
  const roots: LibraryRoot[] = [];
  for (const value of r.roots) {
    const v = value as Record<string, unknown> | null;
    if (v && typeof v.instance === "string" && typeof v.path === "string" && typeof v.name === "string") {
      roots.push({ instance: v.instance, path: v.path, name: v.name });
    }
  }
  return { roots, scannedAt: typeof r.scannedAt === "number" ? r.scannedAt : null };
}
