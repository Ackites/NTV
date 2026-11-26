// The recommendations: several media's related items composed into one row.
// One item is taken from each list in turn (so the first film's recommendations do not fill the row), deduplicated by id and stripped of what was watched or favorited.

import type { Media } from "ntv-native";

/** Composes one row: `lists` ordered by seed (the most recently watched first), `exclude` holding the ids to drop and `limit` the most items. */
export function mergeRelated(lists: readonly (readonly Media[])[], exclude: ReadonlySet<string>, limit: number): Media[] {
  const out: Media[] = [];
  const seen = new Set(exclude);
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest && out.length < limit; i++) {
    for (const list of lists) {
      const media = list[i];
      if (!media || seen.has(media.id)) continue;
      seen.add(media.id);
      out.push(media);
      if (out.length >= limit) break;
    }
  }
  return out;
}
