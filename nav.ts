// The app's navigation: one root navigation stack plus a content pane stack (`paneStack`) and, on desktop,
// a dedicated Settings detail stack (`settingsStack`) inside the two-column Settings hub.
// Pages navigate strictly through `nav` (and `openSettings`/`closeSettings`/`selectPane`/`selectSettingsCategory`)
// without touching stacks directly.
//
// - Phone (`FORM === "phone"`): `rootStack` holds `{ name: "main" }` (four bottom tabs) with detail, settings, and playback pages pushed over it.
// - Tablet (`FORM === "tablet"`): `rootStack` holds `{ name: "main" }` (TabletHome), `{ name: "settings" }` (two-column Settings with `paneStack`),
//   and full-screen detail/playback pages; `PANE_ROUTES` push inside `paneStack` while Settings is on top.
// - Desktop (`FORM === "desktop"`): `rootStack` holds `{ name: "main" }` (DesktopShell, whose content area renders `paneStack`)
//   and `{ name: "player" }` (which takes the full window over the sidebar and title bar).
//   Index 0 of desktop `paneStack` stays pinned to one immutable root sentinel (`DesktopRootPanes`) while `desktopRoot()`
//   switches between lazy-mounted, retained sidebar roots (`home`, `library`, `history`, `favorites`, `torrent-open`,
//   `downloads`, `settings`) with zero unmount/remount flash; `{ name: "search" }`, detail pages, and non-settings
//   sub-pages push above index 0 on `paneStack`; when `desktopRoot() === "settings"` at depth 1, category pages and
//   settings sub-routes push/pop inside `settingsStack` while keeping the top-bar Back button in sync.
import { signal } from "nsh";
import { createNavStack, type NavStackState } from "nsh/base";
import type { PlayLine } from "ntv-native";
import type { MatchTarget } from "./lib/match/target";
import type { Binding } from "./store/bindings";
import type { MediaRef, MediaSnapshot } from "./store/snapshot";
import { activeForm, FORM, type FormFactor, isTv } from "./ui/layout";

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
  /** Desktop content-pane root for the Home view. */
  | { name: "home" }
  /** Desktop content-pane search results route pushed from the top bar search field. */
  | { name: "search" }
  /** Tablet "我的" split page or desktop two-column Settings hub. */
  | { name: "settings" }
  /** Playback source instances, adding one, and editing one. */
  | { name: "sources" }
  | { name: "source-add"; plugin?: string }
  | { name: "source-edit"; id: string }
  | { name: "history" }
  /** Downloads grouped by media, and one media's downloads. */
  | { name: "downloads" }
  | { name: "download-detail"; catalog: string; id: string; season: number | null }
  | { name: "favorites" }
  | { name: "language" }
  | { name: "about" }
  /** A newer release of the app: release notes and update installer. */
  | { name: "app-update" }
  /** Open source licenses list and one component's full text. */
  | { name: "licenses" }
  | { name: "license"; index: number }
  /** Home catalog selection, theme selection, and web resolver order. */
  | { name: "catalogs" }
  | { name: "themes" }
  | { name: "resolvers" }
  /** Plugin management, detail, install, and repository index browsing. */
  | { name: "plugins" }
  | { name: "plugin"; id: string }
  | { name: "plugin-add" }
  | { name: "plugin-index"; url: string }
  /** Stremio addons management, install/update preview, detail, hosted web configuration, directory, and torrent settings. */
  | { name: "stremio-addons" }
  | { name: "stremio-install"; url?: string; instanceId?: string }
  | { name: "stremio-addon"; instanceId: string }
  | { name: "stremio-configure"; url: string; instanceId?: string; title?: string }
  | { name: "stremio-addon-catalog"; instanceId?: string; type?: string; catalogId?: string; title?: string }
  | { name: "torrent-settings" }
  /** Opening a magnet link, direct video URL, or `.torrent` file. */
  | { name: "torrent-open"; uri?: string; filePath?: string; title?: string }
  /** Local encrypted/plain backup export/import and WebDAV cross-device sync. */
  | { name: "backup-sync" }
  /** Stremio catalog discovery with type, catalog, and genre filtering plus infinite pagination. */
  | { name: "stremio-discover"; instanceId?: string; type?: string; catalogId?: string; genre?: string; title?: string }
  /** Browsing a secondary NTV JS catalog plugin's home sections and rankings. */
  | { name: "catalog-browse"; catalog: string; title?: string }
  /** A ranking page: the catalog plugin id, the ranking id and its title. */
  | { name: "media-list"; catalog: string; listId: string; title: string }
  /** Media detail view. `prefer`: playback source binding picked when opened from the library. */
  | ({ name: "media"; prefer?: Binding } & MediaRef)
  /** The library (desktop sidebar root, tablet page, phone tab). */
  | { name: "library" }
  /** Library directories configured per playback source. */
  | { name: "library-folders" }
  /** Picking a library directory on a playback source. */
  | { name: "library-pick"; instance?: string; trail?: { path: string; name: string }[] }
  /** Manually matching a library entry to a catalog title. */
  | { name: "library-match"; title: string; entries: { instance: string; itemId: string }[] }
  /** Choosing a playback source match across active sources. */
  | { name: "match"; catalog: string; id: string; season: number | null; target: MatchTarget }
  /** Full-window media playback. */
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

/** The routes a tablet's "我的" column may hold. */
export type PaneRoute = Extract<Route, { name: (typeof PANE_ROUTE_NAMES)[number] }>;

const DESKTOP_SETTINGS_CATEGORY_NAMES = [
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

/** Top-level category routes displayed in the desktop two-column Settings hub. */
export type DesktopSettingsCategory = Extract<Route, { name: (typeof DESKTOP_SETTINGS_CATEGORY_NAMES)[number] }>;

const SIDEBAR_ROUTE_NAMES = [
  "history",
  "favorites",
  "downloads",
  ...DESKTOP_SETTINGS_CATEGORY_NAMES,
] as const;

const SETTINGS_DETAIL_ROUTE_NAMES = [
  "source-add",
  "source-edit",
  "plugin",
  "plugin-add",
  "plugin-index",
  "stremio-install",
  "stremio-addon",
  "stremio-configure",
  "stremio-addon-catalog",
  "app-update",
  "licenses",
  "license",
] as const;

const PANE_ROUTE_NAMES = [
  ...SIDEBAR_ROUTE_NAMES,
  "download-detail",
  ...SETTINGS_DETAIL_ROUTE_NAMES,
  "torrent-open",
] as const;

const PANE_ROUTES: ReadonlySet<string> = new Set(PANE_ROUTE_NAMES);
const isPaneRoute = (route: Route): route is PaneRoute => PANE_ROUTES.has(route.name);

/** The items of a tablet's "我的" left column, which are the only ones the column's first page can be. */
const SIDEBAR_ROUTES: ReadonlySet<string> = new Set(SIDEBAR_ROUTE_NAMES);

/** Top-level sidebar root destinations retained inside desktop `DesktopShell` and TV `TvShell`. */
export type DesktopRootName =
  | "home"
  | "search"
  | "library"
  | "history"
  | "favorites"
  | "torrent-open"
  | "downloads"
  | "settings";

/** Core browse destinations represented directly in the persistent workspace sidebar. */
const DESKTOP_BROWSE_ROOTS: ReadonlySet<string> = new Set([
  "home",
  "library",
  "history",
  "favorites",
  "downloads",
]);

/** Settings categories shown in the desktop/TV two-column Settings hub. */
const DESKTOP_SETTINGS_CATEGORIES: ReadonlySet<string> = new Set(DESKTOP_SETTINGS_CATEGORY_NAMES);

/** Routes owned by the desktop/TV Settings right-column stack (`settingsStack`) when Settings is active. */
const DESKTOP_SETTINGS_ROUTES: ReadonlySet<string> = new Set([
  ...DESKTOP_SETTINGS_CATEGORY_NAMES,
  ...SETTINGS_DETAIL_ROUTE_NAMES,
]);

/** Whether the active form factor uses the persistent left-rail workspace shell (`DesktopShell` or `TvShell`). */
const isWorkspaceForm = (): boolean => FORM === "desktop" || isTv();

/** Reports whether `route` is a plain workspace browse sidebar root (excluding parameterized `torrent-open` deep links). */
function isDesktopBrowseRoot(route: Route): boolean {
  if (route.name === "torrent-open") return !route.uri && !route.filePath;
  if (route.name === "search") return isTv();
  return DESKTOP_BROWSE_ROOTS.has(route.name);
}

/** Single immutable sentinel kept at index 0 of desktop `paneStack` so sidebar root switches never remount `DesktopRootPanes`. */
const DESKTOP_ROOT_ROUTE: Route = { name: "home" };

const activeDesktopRoot = signal<DesktopRootName>("home");

/** Currently active top-level desktop sidebar destination (reactive). */
export function desktopRoot(): DesktopRootName {
  return activeDesktopRoot();
}

/** The root navigation stack (rendered by App.tsx). */
export const rootStack = createNavStack<Route>([{ name: "main" }]);

/**
 * The pane navigation stack:
 * - On desktop: index 0 stays pinned to `DESKTOP_ROOT_ROUTE` (hosting retained sidebar root panes); pushed search/detail/sub-pages sit at index >= 1.
 * - On tablet: the right column of `Settings`, rooted at the selected sidebar item (`{ name: "history" }` by default).
 */
export const paneStack = createNavStack<Route>(
  FORM === "desktop" || FORM === "tv" ? [DESKTOP_ROOT_ROUTE] : [{ name: "history" }],
);

/** Desktop & TV two-column Settings detail stack (right column of Settings), rooted at the active category. */
export const settingsStack = createNavStack<Route>([{ name: "catalogs" }]);

/** Resets all navigation stacks cleanly when toggling TV Mode live on Android without requiring a cold restart. */
export function resetNavigationForFormFactor(form: FormFactor): void {
  onDesktopSearchClear?.();
  rootStack.setRoutes([{ name: "main" }]);
  paneStack.setRoutes(form === "desktop" || form === "tv" ? [DESKTOP_ROOT_ROUTE] : [{ name: "history" }]);
  settingsStack.setRoutes([{ name: "catalogs" }]);
  activeDesktopRoot.set("home");
}

/** Whether the tablet Settings split page is on top of the root stack. */
function tabletPaneShown(): boolean {
  const routes = rootStack.routes();
  return routes[routes.length - 1]?.name === "settings";
}

/** Whether the desktop/TV workspace shell (with its persistent `paneStack` content area) is currently visible on top. */
function desktopShellShown(): boolean {
  if (!isWorkspaceForm()) return false;
  const routes = rootStack.routes();
  return routes[routes.length - 1]?.name === "main";
}

/** Whether the desktop/TV two-column Settings hub is currently visible at the top of the workspace shell. */
export function desktopSettingsShown(): boolean {
  if (!desktopShellShown()) return false;
  return paneStack.routes().length === 1 && activeDesktopRoot() === "settings";
}

/** Reports whether the desktop/TV workspace currently has a back destination across root, pane, or settings stacks. */
export function canDesktopGoBack(): boolean {
  if (!isWorkspaceForm()) return false;
  if (rootStack.routes().length > 1) return true;
  if (paneStack.routes().length > 1) return true;
  return desktopSettingsShown() && settingsStack.routes().length > 1;
}

/** The stack holding the page the user is currently looking at (phone/tablet). */
function currentStack(): NavStackState<Route> {
  return tabletPaneShown() && paneStack.routes().length > 1 ? paneStack : rootStack;
}

/** Optional hook registered by `DesktopShell` to clear search input when switching top-level sidebar destinations. */
let onDesktopSearchClear: (() => void) | null = null;

/** Registers a callback invoked when desktop navigation resets to a sidebar root or opens Settings. */
export function setDesktopSearchClearHook(hook: (() => void) | null) {
  onDesktopSearchClear = hook;
}

export const nav = {
  /** Opens a page using form-factor routing rules (desktop/TV route Settings sub-pages into `settingsStack` and others into `paneStack`). */
  push(route: Route) {
    if (isWorkspaceForm()) {
      if (route.name === "player") {
        rootStack.push(route);
        return;
      }
      if (route.name === "settings") {
        openSettings();
        return;
      }
      if (!desktopShellShown()) {
        // A full-window route (e.g. player) is covering the shell: push over rootStack so deep links remain visible.
        rootStack.push(route);
        return;
      }
      if (desktopSettingsShown()) {
        if (DESKTOP_SETTINGS_ROUTES.has(route.name)) {
          settingsStack.push(route);
        } else {
          paneStack.push(route);
        }
        return;
      }
      if (DESKTOP_SETTINGS_CATEGORIES.has(route.name)) {
        openSettings(route as DesktopSettingsCategory);
        return;
      }
      if (isDesktopBrowseRoot(route)) {
        selectPane(route);
        return;
      }
      paneStack.push(route);
      return;
    }
    if (tabletPaneShown() && isPaneRoute(route)) paneStack.push(route);
    else if (activeForm() === "tablet" && isPaneRoute(route) && SIDEBAR_ROUTES.has(route.name)) openSettings(route);
    else rootStack.push(route);
  },
  /** Leaves the current page. */
  pop() {
    if (isWorkspaceForm()) {
      if (rootStack.routes().length > 1) {
        rootStack.pop();
      } else if (desktopSettingsShown() && settingsStack.routes().length > 1) {
        settingsStack.pop();
      } else if (paneStack.routes().length > 1) {
        paneStack.pop();
      }
      return;
    }
    currentStack().pop();
  },
  /** Replaces the current page with another in whichever stack holds it. */
  replace(route: Route) {
    if (isWorkspaceForm()) {
      if (route.name === "player") {
        if (rootStack.routes().length > 1) {
          rootStack.replace(route);
        } else {
          // Replacing an in-pane route (e.g. TorrentOpen auto-playing a single-file drop/deep link)
          // must keep `{ name: "main" }` (DesktopShell/TvShell) on rootStack: pop any transient pane route
          // deeper than root so Back returns cleanly to the prior workspace page, then push Player.
          if (paneStack.routes().length > 1) paneStack.pop();
          rootStack.push(route);
        }
      } else if (rootStack.routes().length > 1) {
        rootStack.replace(route);
      } else if (desktopSettingsShown() && DESKTOP_SETTINGS_ROUTES.has(route.name)) {
        if (settingsStack.routes().length > 1) settingsStack.replace(route);
        else settingsStack.setRoutes([route]);
      } else if (paneStack.routes().length > 1) {
        paneStack.replace(route);
      } else if (isDesktopBrowseRoot(route) || route.name === "settings") {
        selectPane(route);
      } else {
        paneStack.push(route);
      }
      return;
    }
    if (tabletPaneShown() && isPaneRoute(route)) {
      if (paneStack.routes().length > 1) paneStack.replace(route);
      else paneStack.push(route);
    } else rootStack.replace(route);
  },
};

/** Opens "我的" (tablet) or the two-column Settings hub (desktop/TV), optionally selecting a category. */
export function openSettings(select?: PaneRoute) {
  if (isWorkspaceForm()) {
    onDesktopSearchClear?.();
    if (rootStack.routes().length > 1) rootStack.setRoutes([{ name: "main" }]);
    const target =
      select && DESKTOP_SETTINGS_CATEGORIES.has(select.name)
        ? select
        : (settingsStack.routes()[0] ?? { name: "catalogs" });
    settingsStack.setRoutes([target]);
    activeDesktopRoot.set("settings");
    if (paneStack.routes().length > 1) paneStack.setRoutes([DESKTOP_ROOT_ROUTE]);
    return;
  }
  const first = select ?? paneStack.routes()[0];
  if (first) paneStack.setRoutes([first]);
  rootStack.push({ name: "settings" });
}

/** Leaves "我的" (the back button of a tablet's left column). */
export function closeSettings() {
  const routes = rootStack.routes();
  if (routes[routes.length - 1]?.name === "settings") rootStack.pop();
}

/** Switches the active category in the desktop/TV Settings hub, resetting any pushed sub-routes in the detail pane. */
export function selectSettingsCategory(route: DesktopSettingsCategory) {
  settingsStack.setRoutes([route]);
}

/** Picks a top-level item in the left sidebar (tablet Settings, desktop shell, or TV shell), resetting the content pane to it. */
export function selectPane(route: Route) {
  if (isWorkspaceForm()) {
    onDesktopSearchClear?.();
    if (rootStack.routes().length > 1) rootStack.setRoutes([{ name: "main" }]);
    if (route.name === "settings") {
      openSettings();
      return;
    }
    if (DESKTOP_SETTINGS_CATEGORIES.has(route.name)) {
      openSettings(route as DesktopSettingsCategory);
      return;
    }
    if (isDesktopBrowseRoot(route)) {
      if (settingsStack.routes().length > 1) settingsStack.popToRoot();
      activeDesktopRoot.set(route.name as DesktopRootName);
      if (paneStack.routes().length > 1) paneStack.setRoutes([DESKTOP_ROOT_ROUTE]);
      return;
    }
  }
  paneStack.setRoutes([route]);
}

/** Opens a media detail, showing the card's title, poster and backdrop first and replacing them once the detail loads. */
export function openMedia(catalog: string, m: Omit<MediaRef, "catalog">, prefer?: Binding) {
  nav.push({
    name: "media",
    catalog,
    id: m.id,
    title: m.title,
    poster: m.poster ?? null,
    backdrop: m.backdrop ?? null,
    season: m.season ?? null,
    prefer,
  });
}
