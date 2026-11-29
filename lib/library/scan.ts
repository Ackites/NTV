// Library scanning: from the directories the user picked (store/library) it browses down level by level, writes the films it recognizes into the library index (store/library-index) and scrapes the ones not scraped yet.
//
// - One directory goes at most 8 levels down and lists 2000 directories (cloud drives throttle per request and a scan cannot run on forever); one is listed at a time and the plugin caches the lists itself;
// - a directory that cannot be listed at all (the source is unavailable, the directory is gone) counts as failed and the films scanned before are kept, while a failing subdirectory is skipped
//   and films scanned there before but not seen this time are kept too (it is unknown whether they were deleted or just not listed), with a complete listing being the last word;
// - a film's first scan time and the match picked by hand survive across scans;
// - a disabled source is not scanned (its films stay but are not shown) and a deleted source goes along with its directories and films;
// - when to scan: after adding a directory, on start-up with a full pass once more than a day has passed since the last complete one, and from the library page's refresh button.
import { Sources } from "ntv-native";
import { signal, untracked } from "nsh";
import { errorMessage } from "../error";
import { activate, instanceById } from "../../store/instances";
import { type LibraryEntry, libraryIndex, updateLibraryIndex } from "../../store/library-index";
import { merged, walk } from "./walk";
import { lastScanAt, libraryRoots, type LibraryRoot, markScanned, pruneRoots, sameRoot } from "../../store/library";
import { scrape, scraped } from "./scrape";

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

/** Every film in the library without a match picked by hand and not scraped yet is scraped (queued, at most 2 at a time). Changing the home source rescrapes against the new one. */
export function scrapePending() {
  for (const e of untracked(libraryIndex).entries) {
    if (e.manual || untracked(() => scraped(queryOf(e)))) continue;
    scrape(queryOf(e)).catch(() => {});
  }
}

/** Scans every directory, without scanning one already being scanned again. */
export async function scanLibrary() {
  // A deleted source: its directories and films go together
  pruneRoots((id) => instanceById(id) !== null);
  updateLibraryIndex((index) => ({ ...index, entries: index.entries.filter((e) => instanceById(e.instance) !== null) }));
  await Promise.all(untracked(libraryRoots).map(scanRoot));
  markScanned(Date.now());
}

/** On start-up: a full pass when more than a day has passed since the last complete one, otherwise only the unscraped films are scraped. */
export function autoScan() {
  const last = untracked(lastScanAt);
  if (untracked(libraryRoots).length > 0 && (last === null || Date.now() - last > AUTO_INTERVAL)) void scanLibrary();
  else scrapePending();
}

/** Scans one directory, doing nothing while the source is disabled or unavailable. */
export async function scanRoot(root: LibraryRoot) {
  const key = rootKey(root);
  if (untracked(scanningRoots).includes(key)) return;
  const instance = instanceById(root.instance);
  const source = instance?.enabled ? activate(instance) : null;
  if (!source) return;
  scanningRoots.update((list) => [...list, key]);
  try {
    const { items, complete } = await walk((path) => Sources.browse(source.ref, path), root.path);
    // The user deleted the directory while it was scanned: nothing is written back
    if (!untracked(libraryRoots).some((r) => sameRoot(r, root))) return;
    updateLibraryIndex((index) => ({ ...index, entries: merged(index.entries, root, items, complete, Date.now()) }));
    failures.update(({ [key]: _done, ...rest }) => rest);
    scrapePending();
  } catch (e) {
    failures.update((all) => ({ ...all, [key]: errorMessage(e) }));
  } finally {
    scanningRoots.update((list) => list.filter((k) => k !== key));
  }
}
