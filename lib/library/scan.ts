// Library scanning: from the directories the user picked (store/library) it browses down level by level, writes the films it recognizes into the library index (store/library-index) and scrapes the ones not scraped yet.
//
// - One directory goes at most 8 levels down and lists 2000 directories (cloud drives throttle per request and a scan cannot run on forever); bounded-parallel per level and the plugin caches the lists itself;
// - a directory that cannot be listed at all (the source is unavailable, the directory is gone) counts as failed and the films scanned before are kept, while a failing subdirectory is skipped
//   and films scanned there before but not seen this time are kept too (it is unknown whether they were deleted or just not listed), with a complete listing being the last word;
// - a film's first scan time and the match picked by hand survive across scans;
// - a disabled source is not scanned (its films stay but are not shown) and a deleted source goes along with its directories and films;
// - nested directories (a subdirectory added first and a directory above it later): the upper one skips the subdirectory and records that it lies within it (within in store/library)
//   and the subdirectory scans itself, while deleting the subdirectory hands its films to the upper directory and rescans it (removeLibraryRoot);
// - when to scan: after adding a directory, on start-up with a full pass once more than a day has passed since the last complete one, and from the library page's refresh button.
import { Sources } from "ntv-native";
import { signal, untracked } from "nsh";
import { errorMessage } from "../error";
import { primaryCatalog } from "../../store/catalog";
import { activate, allInstances, instanceById } from "../../store/instances";
import { type LibraryEntry, libraryEntries, peekScrape, updateLibraryEntries } from "../../store/library-index";
import { merged, walk } from "./walk";
import { lastScanAt, libraryRoots, type LibraryRoot, markScanned, markWithin, pruneRoots, removeRoot, sameRoot } from "../../store/library";
import { scrapeFor, scrapeKey } from "./scrape";

/** The interval of the automatic scan: one day. */
const AUTO_INTERVAL = 24 * 60 * 60 * 1000;

const scanningRoots = signal<string[]>([]);
const failures = signal<Record<string, string>>({});

const rootKey = (r: Pick<LibraryRoot, "instance" | "path">) => `${r.instance}|${r.path}`;

/** A scan is running (spinning the library page's refresh button). */
export const scanning = () => scanningRoots().length > 0;
/** This directory is being scanned. */
export const scanningRoot = (r: LibraryRoot) => scanningRoots().includes(rootKey(r));
/** Why this directory's last scan failed; null without a failure. */
export const scanFailure = (r: LibraryRoot) => failures()[rootKey(r)] ?? null;

/** The query used for scraping: a film's title, year and kind. */
export const queryOf = (e: Pick<LibraryEntry, "title" | "aliases" | "year" | "kind">) => ({ title: e.title, aliases: e.aliases, year: e.year, kind: e.kind });

/** Every film in the library without a match picked by hand and not scraped yet is scraped (queued, at most 2 at a time, deduplicated per scrape key). Changing the home source rescrapes against the new one. */
export function scrapePending() {
  const plugin = untracked(primaryCatalog);
  const catalogId = plugin.manifest.id;
  const entries = untracked(libraryEntries);
  const queuedKeys = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.manual) continue;
    const key = scrapeKey(catalogId, e);
    if (queuedKeys.has(key) || peekScrape(key) !== undefined) continue;
    queuedKeys.add(key);
    scrapeFor(plugin, queryOf(e), key).catch(() => {});
  }
}

/** Scans every directory, without scanning one already being scanned again. */
export async function scanLibrary() {
  // A deleted source: its directories and films go together (O(1) Set membership check)
  const alive = new Set<string>();
  for (const inst of untracked(allInstances)) alive.add(inst.id);
  pruneRoots((id) => alive.has(id));
  updateLibraryEntries((entries) => {
    let stale = false;
    for (let i = 0; i < entries.length; i++) {
      if (!alive.has(entries[i].instance)) {
        stale = true;
        break;
      }
    }
    return stale ? entries.filter((e) => alive.has(e.instance)) : entries;
  });
  await Promise.all(untracked(libraryRoots).map((r) => scanRootInternal(r, false)));
  scrapePending();
  markScanned(Date.now());
}

/** On start-up: a full pass when more than a day has passed since the last complete one, otherwise only the unscraped films are scraped. */
export function autoScan() {
  const last = untracked(lastScanAt);
  if (untracked(libraryRoots).length > 0 && (last === null || Date.now() - last > AUTO_INTERVAL)) void scanLibrary();
  else scrapePending();
}

/** Scans one directory, doing nothing while the source is disabled or unavailable. */
export async function scanRoot(root: Pick<LibraryRoot, "instance" | "path">) {
  await scanRootInternal(root, true);
}

async function scanRootInternal(root: Pick<LibraryRoot, "instance" | "path">, triggerScrape: boolean) {
  const key = rootKey(root);
  if (untracked(scanningRoots).includes(key)) return;
  const instance = untracked(() => instanceById(root.instance));
  const source = instance?.enabled ? untracked(() => activate(instance)) : null;
  if (!source) return;
  scanningRoots.update((list) => [...list, key]);
  try {
    // Another library directory of the same source: skipped here since it scans itself
    const others = new Set<string>();
    for (const r of untracked(libraryRoots)) {
      if (r.instance === root.instance && r.path !== root.path) others.add(r.path);
    }
    const { items, complete, skipped } = await walk((path) => Sources.browse(source.ref, path), root.path, others);
    // The user deleted the directory while it was scanned: nothing is written back
    if (!untracked(libraryRoots).some((r) => sameRoot(r, root))) return;
    updateLibraryEntries((entries) => merged(entries, root, items, complete, Date.now()));
    markWithin(root.instance, skipped, root.path);
    failures.update(({ [key]: _done, ...rest }) => rest);
    if (triggerScrape) scrapePending();
  } catch (e) {
    failures.update((all) => ({ ...all, [key]: errorMessage(e) }));
  } finally {
    scanningRoots.update((list) => list.filter((k) => k !== key));
  }
}

/**
 * Removes a directory from the library: one lying within another library directory (within) hands its films to that one (keeping the added time and the match picked by hand) and has it rescanned,
 * otherwise it goes along with its films.
 */
export function removeLibraryRoot(root: LibraryRoot) {
  const heir = root.within !== null && untracked(libraryRoots).some((r) => sameRoot(r, { instance: root.instance, path: root.within! }))
    ? root.within
    : null;
  removeRoot(root, heir);
  if (heir !== null) void scanRoot({ instance: root.instance, path: heir });
}
