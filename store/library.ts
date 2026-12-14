// Library directories: the directories the user picked on each playback source (playback source instance + directory path), where the scanning starts. There are few, so they live in Storage;
// the films scanned and the scrape results live in the library index file (store/library-index). Deleting a directory deletes the films found in it.
//
// Directories may nest: the picker page does not allow adding under one already added (showing "已包含"), while adding a subdirectory first and the directory above it later is allowed.
// Then the subdirectory still scans itself, the upper one skips it while scanning (lib/library/walk) and records that it lies within it (`within`):
// deleting the subdirectory hands its films to the upper one (keeping the added time and the match picked by hand) which then rescans.
// A directory's path is in the plugin's own notation (a folder id on Quark) and does not reveal the hierarchy, so nesting is only found while scanning.
import { computed } from "nsh";
import { updateLibraryEntries } from "./library-index";
import { persisted } from "./persist";

/** One library directory. */
export interface LibraryRoot {
  /** The playback source instance id. */
  instance: string;
  /** The path in the plugin's notation (SourceFolder.path; an empty string being the root). */
  path: string;
  /** The displayed path, such as "影视 / 电影". */
  name: string;
  /** The library directory containing it (a path on the same source), found while that one was scanned; null without one. */
  within: string | null;
  /** Whether scanned entries under this root scrape TMDB/Douban metadata (`true` by default). */
  scrape?: boolean;
}

interface LibraryState {
  roots: LibraryRoot[];
  /** When the last complete scan finished (ms), since an automatic one runs daily. */
  scannedAt: number | null;
}

const state = persisted<LibraryState>("ntv.library.v1", { roots: [], scannedAt: null }, parseState);

export const libraryLoaded = () => state.loaded();
/** Memoized root list so metadata-only writes such as `markScanned` do not re-notify directory lists. */
export const libraryRoots = computed(() => state.get().roots);
export const lastScanAt = () => state.get().scannedAt;

export const sameRoot = (a: Pick<LibraryRoot, "instance" | "path">, b: Pick<LibraryRoot, "instance" | "path">) =>
  a.instance === b.instance && a.path === b.path;

export const hasRoot = (instance: string, path: string) => libraryRoots().some((r) => sameRoot(r, { instance, path }));

/** Whether metadata scraping is enabled for a library root (`true` when unset). */
export const isLibraryRootScrapeEnabled = (root: Pick<LibraryRoot, "scrape">): boolean => root.scrape !== false;

/** Adds a directory (not adding one that already exists). */
export function addRoot(root: Omit<LibraryRoot, "within">) {
  if (!hasRoot(root.instance, root.path)) {
    state.update((s) => ({ ...s, roots: [...s.roots, { ...root, within: null, scrape: root.scrape !== false }] }));
  }
}

/** Enables or disables TMDB/Douban metadata scraping for one library directory. */
export function setLibraryRootScrape(instance: string, path: string, scrape: boolean) {
  state.update((s) => {
    let changed = false;
    const roots = s.roots.map((r) => {
      if (r.instance !== instance || r.path !== path) return r;
      if ((r.scrape !== false) === scrape) return r;
      changed = true;
      return { ...r, scrape };
    });
    return changed ? { ...s, roots } : s;
  });
}

/**
 * Deletes a directory: the films it found go to `heir` (the directory containing it, rescanned by the caller) or are deleted with it, and the directories recorded as lying within it no longer lie within anything.
 */
export function removeRoot(root: Pick<LibraryRoot, "instance" | "path">, heir: string | null = null) {
  const mine = (r: Pick<LibraryRoot, "instance">) => r.instance === root.instance;
  state.update((s) => ({
    ...s,
    roots: s.roots
      .filter((r) => !sameRoot(r, root))
      .map((r) => (mine(r) && r.within === root.path ? { ...r, within: null } : r)),
  }));
  updateLibraryEntries((entries) => {
    const next: typeof entries = [];
    let changed = false;
    for (const e of entries) {
      if (!(mine(e) && e.root === root.path)) next.push(e);
      else {
        changed = true;
        if (heir !== null) next.push({ ...e, root: heir });
      }
    }
    return changed ? next : entries;
  });
}

/** These library directories turned up while scanning `parent`, so they are recorded as lying within it. */
export function markWithin(instance: string, paths: readonly string[], parent: string) {
  if (!libraryRoots().some((r) => r.instance === instance && paths.includes(r.path) && r.within !== parent)) return;
  state.update((s) => ({
    ...s,
    roots: s.roots.map((r) => (r.instance === instance && paths.includes(r.path) ? { ...r, within: parent } : r)),
  }));
}

/** Deletes the directories whose instance is gone (cleaned up while scanning). */
export function pruneRoots(alive: (instance: string) => boolean) {
  if (libraryRoots().every((r) => alive(r.instance))) return;
  state.update((s) => ({ ...s, roots: s.roots.filter((r) => alive(r.instance)) }));
}

export const markScanned = (at: number) => state.update((s) => ({ ...s, scannedAt: at }));

function parseState(raw: unknown): LibraryState | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.roots)) return null;
  const roots: LibraryRoot[] = [];
  for (const value of r.roots) {
    const v = value as Record<string, unknown> | null;
    if (v && typeof v.instance === "string" && typeof v.path === "string" && typeof v.name === "string") {
      roots.push({
        instance: v.instance,
        path: v.path,
        name: v.name,
        within: typeof v.within === "string" ? v.within : null,
        scrape: v.scrape !== false,
      });
    }
  }
  return { roots, scannedAt: typeof r.scannedAt === "number" ? r.scannedAt : null };
}
