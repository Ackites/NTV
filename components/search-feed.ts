// The search state: the input's draft, the active keyword and the paged results (the media library plugin's catalog.search). Shared by the phone's search tab and the search box at the top of the tablet home page.
// Searching starts 0.5 seconds after typing stops (so pinyin input does not request on every letter) and at once on the keyboard's search key; clearing it returns to the not-searched state.
// It has to be created inside a component (the paged list and the timer die with the component).
import { cleanup, signal, untracked } from "nsh";
import type { Media } from "ntv-native";
import { type PagedList, pagedList } from "../lib/paged";
import { fetchSearch } from "../store/catalog";
import type { Plugin } from "../store/plugins";

/** How long (ms) after typing stops the search starts by itself. */
const AUTO_SEARCH_DELAY = 500;

export interface SearchFeed {
  /** The text in the input. */
  draft: () => string;
  /** The keyword being searched; null for none (showing the not-searched state). */
  keyword: () => string | null;
  feed: PagedList<Media>;
  /** The input changed: the search starts after the pause. */
  change: (value: string) => void;
  /** The search key: search at once, and pressing it again with the same keyword reloads (after a failure, say). */
  submit: () => void;
  /** Clears the input and the results (when the search box is put away). */
  clear: () => void;
}

export function createSearchFeed(plugin: Plugin): SearchFeed {
  const draft = signal("");
  const keyword = signal<string | null>(null);
  const feed = pagedList(
    () => keyword(),
    (kw, page, signal) => fetchSearch(plugin, kw, page, signal),
    (m) => m.id,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));

  const change = (value: string) => {
    draft.set(value);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const kw = value.trim();
      if (kw !== untracked(keyword)) keyword.set(kw || null);
    }, AUTO_SEARCH_DELAY);
  };
  const submit = () => {
    clearTimeout(timer);
    const kw = untracked(draft).trim();
    if (!kw) return;
    if (kw === untracked(keyword)) feed.refresh();
    else keyword.set(kw);
  };
  const clear = () => {
    clearTimeout(timer);
    draft.set("");
    keyword.set(null);
  };
  return { draft, keyword, feed, change, submit, clear };
}
