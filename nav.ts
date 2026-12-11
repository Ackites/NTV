// The app's navigation: one root navigation stack plus, on a tablet, the stack of the "我的" column; pages move forward and back through `nav` only and never touch the stacks themselves.
//
// - the root stack (`rootStack`, App.tsx's NavStack) has the home page at its root (three tabs on a phone) with detail, playback and other pages over it.
// - the column stack (`paneStack`, the right column of a tablet's "我的", pages/Settings): as in an iPad's settings, the page picked on the left is the column's first page
//   and the pages opened from it (a plugin detail, editing a playback source...) push inside the column, where going back only pops the column.
// - `nav.push` routes by kind: with "我的" on top of the root stack the pages belonging to it (`PANE_ROUTES`) go into the column while the rest (detail, playback) cover the whole screen on the root stack;
//   opening one of the left column's items from elsewhere on a tablet (the home page's download button, "继续观看 → 全部") opens "我的" with that item picked rather than covering the screen with a page of its own;
//   `nav.pop` and `nav.replace` act on the stack holding the page the user is looking at, and only a visible page calls them, so the choice is never wrong.
// - The Android back key goes through nsh to the innermost stack that can still pop (the root one once the column holds a single page), which matches these rules.
import { createNavStack, type NavStackState } from "nsh/base";
import type { PlayLine } from "ntv-native";
import type { MatchTarget } from "./lib/match/target";
import type { Binding } from "./store/bindings";
import type { MediaRef, MediaSnapshot } from "./store/snapshot";
import { TABLET } from "./ui/layout";

/** Stremio, P2P BitTorrent, or Live playback metadata carried on a `player` route alongside `NTV.Source` playback. */
export interface StremioPlayerContext {
  type: string;
  videoId: string;
  showId: string;
  season?: number | null;
  episode?: number | null;
  addonInstanceId?: string | null;
  bingeGroup?: string | null;
  live?: boolean;
  filename?: string | null;
  videoSize?: number | null;
  torrentHandleId?: string | null;
  streamTitle?: string | null;
}

export type Route =
  | { name: "main" }
  /** A tablet's "我的": the left column of grouped lists with the picked page in the right one (paneStack). On a phone "我的" is a tab and this route is not used. */
  | { name: "settings" }
  /** The playback source instances, adding one (`plugin` being the plugin providing source, with the plugin picked first when absent) and editing one (rename, delete). */
  | { name: "sources" }
  | { name: "source-add"; plugin?: string }
  | { name: "source-edit"; id: string }
  | { name: "history" }
  /** Downloads grouped by media, and one media's downloads (the episodes, pausing, deleting, offline playback). */
  | { name: "downloads" }
  | { name: "download-detail"; catalog: string; id: string; season: number | null }
  | { name: "favorites" }
  | { name: "language" }
  | { name: "about" }
  /** A newer release of the app: its notes, downloading it and handing it to the system installer. */
  | { name: "app-update" }
  /** The open source licenses, and one component's (its index in lib/licenses' list). */
  | { name: "licenses" }
  | { name: "license"; index: number }
  /** Picking: the home source and the theme, plus the enablement and order of the web resolver plugins. */
  | { name: "catalogs" }
  | { name: "themes" }
  | { name: "resolvers" }
  /** The plugin list (filtered by capability), one plugin's settings and subscription, and adding a plugin or a repository by URL. */
  | { name: "plugins" }
  | { name: "plugin"; id: string }
  | { name: "plugin-add" }
  /** A plugin repository: the plugins of its index, to install from. */
  | { name: "plugin-index"; url: string }
  /** Stremio addons management, install/update preview, addon details, in-app web configuration, directory browsing, and P2P torrent settings. */
  | { name: "stremio-addons" }
  | { name: "stremio-install"; url?: string; instanceId?: string }
  | { name: "stremio-addon"; instanceId: string }
  | { name: "stremio-configure"; url: string; instanceId?: string; title?: string }
  | { name: "stremio-addon-catalog"; instanceId?: string; type?: string; catalogId?: string; title?: string }
  | { name: "torrent-settings" }
  /** Opening a magnet link or `.torrent` file directly to inspect and play multi-file torrents. */
  | { name: "torrent-open"; uri?: string; filePath?: string; title?: string }
  /** Local encrypted/plain backup export/import and WebDAV cross-device sync. */
  | { name: "backup-sync" }
  /** Stremio catalog discovery with type, catalog, and genre filtering plus infinite pagination. */
  | { name: "stremio-discover"; instanceId?: string; type?: string; catalogId?: string; genre?: string; title?: string }
  /** Browsing a secondary NTV JS catalog plugin's home sections and rankings. */
  | { name: "catalog-browse"; catalog: string; title?: string }
  /** A ranking page: the media library plugin id, the ranking id and its name. */
  | { name: "media-list"; catalog: string; listId: string; title: string }
  /** A media detail (the media library). `prefer`: the playback source film picked when opened from the library, recorded as this media's source. */
  | ({ name: "media"; prefer?: Binding } & MediaRef)
  /** The library (a tablet page, a tab on a phone). */
  | { name: "library" }
  /** The library directories: those picked on each playback source. */
  | { name: "library-folders" }
  /** Picking a library directory: the source is picked first without an `instance`, and `trail` holds the directories gone through (the last one being this level and an empty one the source's root). */
  | { name: "library-pick"; instance?: string; trail?: { path: string; name: string }[] }
  /** Picking the media of a library film by hand (nothing scraped, or the wrong thing): these playback source films change together. */
  | { name: "library-match"; title: string; entries: { instance: string; itemId: string }[] }
  /** Choosing a playback source: looking for a media (media library plugin + entry id) across the sources by its match target (title, alternative titles, year and so on) and remembering the choice. */
  | { name: "match"; catalog: string; id: string; season: number | null; target: MatchTarget }
  /** Playback: the media snapshot (for the history), the matched playback source instance and film, every line, the starting line and episode index and the starting position (seconds, for resuming), plus optional Stremio/P2P/Live context. */
  | {
      name: "player";
      media: MediaSnapshot;
      instance: string;
      itemId: string;
      lines: PlayLine[];
      line: number;
      episode: number;
      start: number;
      stremio?: StremioPlayerContext;
    };

/** The routes the column may hold: the pages of "我的". */
export type PaneRoute = Extract<Route, { name: (typeof PANE_ROUTE_NAMES)[number] }>;

const SIDEBAR_ROUTE_NAMES = [
  "history",
  "favorites",
  "downloads",
  "catalogs",
  "sources",
  "resolvers",
  "themes",
  "plugins",
  "stremio-addons",
  "torrent-settings",
  "backup-sync",
  "language",
  "about",
] as const;

const PANE_ROUTE_NAMES = [
  ...SIDEBAR_ROUTE_NAMES,
  "download-detail",
  "source-add",
  "source-edit",
  "plugin",
  "plugin-add",
  "plugin-index",
  "stremio-install",
  "stremio-addon",
  "stremio-configure",
  "stremio-addon-catalog",
  "torrent-open",
  "app-update",
  "licenses",
  "license",
] as const;

const PANE_ROUTES: ReadonlySet<string> = new Set(PANE_ROUTE_NAMES);

const isPaneRoute = (route: Route): route is PaneRoute => PANE_ROUTES.has(route.name);

/** The items of a tablet's "我的" left column, which are the only ones the column's first page can be. */
const SIDEBAR_ROUTES: ReadonlySet<string> = new Set(SIDEBAR_ROUTE_NAMES);

/** The root navigation stack (rendered by App.tsx). */
export const rootStack = createNavStack<Route>([{ name: "main" }]);

/** The navigation stack of the "我的" column (a tablet, rendered by pages/Settings), whose first page is the item picked on the left, the playback history by default. */
export const paneStack = createNavStack<PaneRoute>([{ name: "history" }]);

/** Whether "我的" (on a tablet) is on top of the root stack, in which case the pages belonging to it go into the column. */
function paneShown(): boolean {
  const routes = rootStack.routes();
  return routes[routes.length - 1]?.name === "settings";
}

/** The stack holding the page the user is looking at: the column once it has pushed a page and the root stack otherwise. */
function currentStack(): NavStackState<Route> | NavStackState<PaneRoute> {
  return paneShown() && paneStack.routes().length > 1 ? paneStack : rootStack;
}

export const nav = {
  /** Opens a page: one of "我的" goes into the column while "我的" shows, opening one of the left column's items from elsewhere on a tablet opens "我的" with it picked, and everything else covers the root stack. */
  push(route: Route) {
    if (paneShown() && isPaneRoute(route)) paneStack.push(route);
    else if (TABLET && isPaneRoute(route) && SIDEBAR_ROUTES.has(route.name)) openSettings(route);
    else rootStack.push(route);
  },
  /** Leaves the current page. */
  pop() {
    currentStack().pop();
  },
  /** Replaces the current page with another (the plugin page after adding one), doing so in the stack holding it. */
  replace(route: Route) {
    if (paneShown() && isPaneRoute(route)) {
      // A page above the column's first is replaced, and with only the first one left (which cannot happen since the add page is always pushed) it pushes instead
      if (paneStack.routes().length > 1) paneStack.replace(route);
      else paneStack.push(route);
    } else rootStack.replace(route);
  },
};

/** Opens "我的" (a tablet) with the column on `select` (one of the left column's items), or back at the first page of the item picked last without one. */
export function openSettings(select?: PaneRoute) {
  const first = select ?? paneStack.routes()[0];
  if (first) paneStack.setRoutes([first]);
  rootStack.push({ name: "settings" });
}

/** Leaves "我的" (the back button of a tablet's left column), leaving the whole split page however many pages the column pushed. */
export function closeSettings() {
  const routes = rootStack.routes();
  if (routes[routes.length - 1]?.name === "settings") rootStack.pop();
}

/** Picks an item on the left, replacing the column with it (tapping the same item again returning to its first page). */
export function selectPane(route: PaneRoute) {
  paneStack.setRoutes([route]);
}

/** Opens a media detail, showing the card's title, poster and backdrop first and replacing them once the detail loads. A season number (continue watching, the history) opens that season. */
export function openMedia(catalog: string, m: Omit<MediaRef, "catalog">, prefer?: Binding) {
  nav.push({ name: "media", catalog, id: m.id, title: m.title, poster: m.poster ?? null, backdrop: m.backdrop ?? null, season: m.season ?? null, prefer });
}
