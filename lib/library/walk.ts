// The pure logic of library scanning (used by lib/library/scan and tested on its own): listing down from one directory and merging the films scanned into the index.
import type { SourceItem } from "ntv-native";
import type { LibraryEntry } from "../../store/library-index";
import type { LibraryRoot } from "../../store/library";

/** How many levels down and how many directories to list (cloud drives throttle per request and a scan cannot run on forever). */
export const MAX_DEPTH = 8;
export const MAX_FOLDERS = 2000;

/** Bounded per-level BFS browse concurrency (matches the host's per-site limit of 6 while avoiding cloud-drive stampedes). */
const WALK_CONCURRENCY = 6;

type BrowseResult = { folders: { path: string }[]; items: SourceItem[] } | null;

/**
 * Lists down from `path` (breadth first, bounded-parallel per level, each directory once), throwing when `path` itself cannot be listed;
 * a subdirectory that cannot be listed is skipped with `complete` false. A source without library support (a null browse) gives nothing at all.
 * `skip` holds the same source's other library directories: they are not descended into (they scan themselves) and are recorded in `skipped`.
 */
export async function walk(
  browse: (path: string) => Promise<BrowseResult>,
  path: string,
  skip: ReadonlySet<string> = new Set(),
): Promise<{ items: SourceItem[]; complete: boolean; skipped: string[] }> {
  const items = new Map<string, SourceItem>();
  const skipped: string[] = [];
  const seen = new Set<string>([path]);
  let queue = [path];
  let complete = true;

  for (let depth = 0; depth <= MAX_DEPTH && queue.length > 0; depth++) {
    const levelSize = queue.length;
    const outcomes = new Array<{ ok: true; page: BrowseResult } | { ok: false; error: unknown }>(levelSize);
    let nextIdx = 0;

    // Dispatch in deterministic BFS queue order with bounded concurrency; merge results in exact queue order below.
    const worker = async () => {
      while (nextIdx < levelSize) {
        const idx = nextIdx++;
        const current = queue[idx];
        try {
          outcomes[idx] = { ok: true, page: await browse(current) };
        } catch (error) {
          outcomes[idx] = { ok: false, error };
        }
      }
    };

    const concurrency = Math.min(WALK_CONCURRENCY, levelSize);
    if (concurrency === 1) {
      await worker();
    } else {
      await Promise.all(Array.from({ length: concurrency }, worker));
    }

    const next: string[] = [];
    for (let i = 0; i < levelSize; i++) {
      const outcome = outcomes[i];
      if (!outcome.ok) {
        if (queue[i] === path) throw outcome.error;
        complete = false;
        continue;
      }
      const page = outcome.page;
      if (!page) continue;
      const pageItems = page.items;
      if (pageItems) {
        for (let j = 0; j < pageItems.length; j++) {
          const item = pageItems[j];
          if (!items.has(item.id)) items.set(item.id, item);
        }
      }
      const pageFolders = page.folders;
      if (pageFolders) {
        for (let j = 0; j < pageFolders.length; j++) {
          const folderPath = pageFolders[j].path;
          if (seen.has(folderPath)) continue;
          if (skip.has(folderPath)) {
            seen.add(folderPath);
            skipped.push(folderPath);
            continue;
          }
          if (seen.size >= MAX_FOLDERS) {
            complete = false;
            break;
          }
          seen.add(folderPath);
          next.push(folderPath);
        }
      }
    }
    queue = next;
    if (depth === MAX_DEPTH && queue.length > 0) complete = false;
  }
  return { items: Array.from(items.values()), complete, skipped };
}

/** Merges the films scanned in one directory into the index in a single pass, keeping the first scan time and the match picked by hand and, when the listing was incomplete, the old films not seen this time. */
export function merged(
  entries: readonly LibraryEntry[],
  root: Pick<LibraryRoot, "instance" | "path">,
  items: readonly SourceItem[],
  complete: boolean,
  now: number,
): LibraryEntry[] {
  const inst = root.instance;
  const rootPath = root.path;
  const out: LibraryEntry[] = [];
  const old = new Map<string, LibraryEntry>();

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.instance === inst && e.root === rootPath) old.set(e.itemId, e);
    else out.push(e);
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const before = old.get(item.id);
    if (before !== undefined && !complete) old.delete(item.id);
    out.push({
      instance: inst,
      itemId: item.id,
      title: item.title,
      aliases: item.aliases ?? [],
      year: item.year ?? null,
      kind: item.kind === "movie" || item.kind === "tv" ? item.kind : null,
      remarks: item.remarks ?? null,
      poster: item.poster ?? null,
      root: rootPath,
      addedAt: before?.addedAt ?? now,
      manual: before?.manual ?? null,
    });
  }

  if (!complete && old.size > 0) {
    for (const kept of old.values()) out.push(kept);
  }
  return out;
}
