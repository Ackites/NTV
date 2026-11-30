// The pure logic of library scanning (used by lib/library/scan and tested on its own): listing down from one directory and merging the films scanned into the index.
import type { SourceItem } from "ntv-native";
import type { LibraryEntry } from "../../store/library-index";
import type { LibraryRoot } from "../../store/library";

/** How many levels down and how many directories to list (cloud drives throttle per request and a scan cannot run on forever). */
export const MAX_DEPTH = 8;
export const MAX_FOLDERS = 2000;

/**
 * Lists down from `path` (breadth first, each directory once), throwing when `path` itself cannot be listed;
 * a subdirectory that cannot be listed is skipped with `complete` false. A source without library support (a null browse) gives nothing at all.
 * `skip` holds the same source's other library directories: they are not descended into (they scan themselves) and are recorded in `skipped`.
 */
export async function walk(
  browse: (path: string) => Promise<{ folders: { path: string }[]; items: SourceItem[] } | null>,
  path: string,
  skip: ReadonlySet<string> = new Set(),
): Promise<{ items: SourceItem[]; complete: boolean; skipped: string[] }> {
  const items = new Map<string, SourceItem>();
  const skipped: string[] = [];
  const seen = new Set<string>([path]);
  let queue = [path];
  let complete = true;
  for (let depth = 0; depth <= MAX_DEPTH && queue.length > 0; depth++) {
    const next: string[] = [];
    for (const current of queue) {
      let page;
      try {
        page = await browse(current);
      } catch (e) {
        if (current === path) throw e;
        complete = false;
        continue;
      }
      for (const item of page?.items ?? []) if (!items.has(item.id)) items.set(item.id, item);
      for (const folder of page?.folders ?? []) {
        if (seen.has(folder.path)) continue;
        if (skip.has(folder.path)) {
          seen.add(folder.path);
          skipped.push(folder.path);
          continue;
        }
        if (seen.size >= MAX_FOLDERS) {
          complete = false;
          break;
        }
        seen.add(folder.path);
        next.push(folder.path);
      }
    }
    queue = next;
    if (depth === MAX_DEPTH && queue.length > 0) complete = false;
  }
  return { items: [...items.values()], complete, skipped };
}

/** Merges the films scanned in one directory into the index, keeping the first scan time and the match picked by hand and, when the listing was incomplete, the old films not seen this time. */
export function merged(
  entries: readonly LibraryEntry[],
  root: Pick<LibraryRoot, "instance" | "path">,
  items: readonly SourceItem[],
  complete: boolean,
  now: number,
): LibraryEntry[] {
  const mine = (e: LibraryEntry) => e.instance === root.instance && e.root === root.path;
  const old = new Map(entries.filter(mine).map((e) => [e.itemId, e]));
  const fresh: LibraryEntry[] = items.map((item) => {
    const before = old.get(item.id);
    return {
      instance: root.instance,
      itemId: item.id,
      title: item.title,
      aliases: item.aliases ?? [],
      year: item.year ?? null,
      kind: item.kind === "movie" || item.kind === "tv" ? item.kind : null,
      remarks: item.remarks ?? null,
      poster: item.poster ?? null,
      root: root.path,
      addedAt: before?.addedAt ?? now,
      manual: before?.manual ?? null,
    };
  });
  const seen = new Set(items.map((i) => i.id));
  const kept = complete ? [] : entries.filter((e) => mine(e) && !seen.has(e.itemId));
  return [...entries.filter((e) => !mine(e)), ...fresh, ...kept];
}
