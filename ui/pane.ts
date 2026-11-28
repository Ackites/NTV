// The column a page lives in: the right column of a tablet's "我的" (pages/Settings) provides it to the whole column's navigation stack, which `Page` uses to decide on a back button.
// It is null outside that column (for a page on the root navigation stack).
//
// It is provided outside the navigation stack rather than outside each page, since NavStack requires each route to render a NavPage as its outermost element with no Provider in between.
// A page's position follows from how many pages the column held when it was created: the column only pushes, pops or replaces everything with one page, so a page keeps its place while it exists.
import { type Accessor, context } from "nsh";

export interface PaneLevel {
  /** How many pages the column holds now (read when a page is created). */
  depth: Accessor<number>;
}

export const PaneLevel = context<PaneLevel | null>(null);
