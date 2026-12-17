// Desktop persistent workspace: borderless tonal left sidebar (`bg-card` vs `bg-background`, zero `border-r`)
// with monochrome browse destinations and pinned bottom Settings, paired with one unified borderless 44pt
// `DesktopTitleBar` (solid over standard pages, transparent with subtle top scrim over `bar="overlay"` pages like `MediaDetail`)
// holding `[Back]` + either contextual `SearchField` (Home, Library, Search) or active `Page Title` on the left,
// draggable middle space, and active page trailing actions on the right before the native Windows caption buttons.
// Visited sidebar root panes stay lazy-mounted inside `paneStack`'s pinned index-0 root switcher (`DesktopRootPanes`)
// so switching sidebar items is instantaneous with zero unmount/remount flash and preserved scroll state.
import {
  type Accessor,
  appInfo,
  cleanup,
  computed,
  effect,
  Image,
  type InputRef,
  type JSX,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { NavPage, NavStack } from "nsh/base";
import { titleBar } from "nsh/desktop";
import logo from "../../assets/launch/logo@3x.png";
import { createUnifiedSearch } from "../../components/SearchResults";
import { bindDesktopCommands } from "../../lib/desktop-commands";
import { t, uiLanguage } from "../../lib/i18n";
import {
  canDesktopGoBack,
  desktopRoot,
  type DesktopRootName,
  nav,
  paneStack,
  type Route,
  selectPane,
  setDesktopSearchClearHook,
} from "../../nav";
import { appUpdateToOffer } from "../../store/app-update";
import { canDownloadMedia } from "../../store/capabilities";
import { catalogReady, primaryCatalog, primaryKey } from "../../store/catalog";
import { watchDownloads } from "../../store/downloads";
import { languageLoaded } from "../../store/language";
import {
  DESKTOP_TITLE_BAR_HEIGHT,
  DesktopChrome,
  type DesktopHeaderEntry,
  GAP,
  IconButton,
  LAYOUT_SPACE,
  PaneLevel,
  SearchField,
  SidebarItem,
  SidebarRail,
  sidebarWidth,
} from "../../ui";
import { Library } from "../Library";
import { DesktopSearchContext, type DesktopSearchEntry } from "./DesktopSearch";

/** Content-pane routes whose top bar places the contextual search field on the left in place of a redundant text title. */
const SEARCH_FIELD_ROUTES: ReadonlySet<Route["name"]> = new Set(["home", "library", "search"]);

export function DesktopShell(props: {
  /** Route-to-page renderer (`pages/routes`), injected to avoid circular module imports. */
  render: (route: Route) => JSX.Element;
}) {
  const pendingDraft = signal("");
  const searchFocused = signal(false);
  const searchState = signal<DesktopSearchEntry | null>(null);
  const headers = signal<readonly DesktopHeaderEntry[]>([]);
  let searchInput: InputRef | undefined;
  /** Set by Ctrl+F / Ctrl+K on a page without the field: the field focuses as soon as the results route mounts it. */
  let focusWhenShown = false;

  const registerHeader = (entry: DesktopHeaderEntry) => {
    headers.update((list) => [...list, entry]);
    return () => {
      headers.update((list) => list.filter((e) => e.id !== entry.id));
    };
  };

  const activeHeader = computed<DesktopHeaderEntry | null>(() => {
    const list = headers();
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].active()) return list[i];
    }
    return null;
  });

  const atRoot = computed(() => paneStack.routes().length === 1);
  const topRouteName = computed<Route["name"]>(() => {
    const routes = paneStack.routes();
    return routes.length > 1 ? routes[routes.length - 1].name : desktopRoot();
  });
  const hasSearchRoute = computed(() => paneStack.routes().slice(1).some((r) => r.name === "search"));
  const topIsSearch = computed(() => topRouteName() === "search");
  const isOverlay = computed(() => topRouteName() === "media");
  const searchVisible = computed(() => SEARCH_FIELD_ROUTES.has(topRouteName()));

  // A hidden field holds no focus: without this a field unmounted while focused (opening a result) would keep
  // Escape bound to exiting search on the page that replaced it.
  effect(() => {
    if (searchVisible()) return;
    searchInput = undefined;
    searchFocused.set(false);
  });

  // Rebuild desktop search reactively whenever catalog hydration, primary catalog, or UI language changes
  // (matching Phone/Tablet rebuild semantics in pages/Main.tsx without remounting the sidebar or paneStack).
  effect(() => {
    if (!catalogReady() || !languageLoaded()) {
      searchState.set(null);
      return;
    }
    const key = `${primaryKey()} ${uiLanguage()}`;
    const next = untracked(() => createUnifiedSearch(primaryCatalog()));
    const carry = untracked(() => searchState()?.search.draft() || pendingDraft());
    if (carry && untracked(hasSearchRoute)) {
      untracked(() => {
        pendingDraft.set("");
        next.change(carry);
      });
    }
    searchState.set({ key, search: next });
    return () => {
      next.clear();
    };
  });

  if (canDownloadMedia()) {
    cleanup(watchDownloads());
  }

  const resetSearchState = () => {
    pendingDraft.set("");
    untracked(searchState)?.search.clear();
  };

  const clearSearchQuery = () => {
    resetSearchState();
    searchFocused.set(false);
    searchInput?.blur();
  };

  // When navigating back past `{ name: "search" }` (or resetting paneStack), clear the search input cleanly.
  let hadSearchRoute = false;
  effect(() => {
    const present = hasSearchRoute();
    if (hadSearchRoute && !present) {
      if (untracked(searchFocused)) untracked(resetSearchState);
      else untracked(clearSearchQuery);
    }
    hadSearchRoute = present;
  });

  const ensureSearchRoute = () => {
    const routes = untracked(paneStack.routes);
    if (routes.length > 1 && routes[routes.length - 1].name === "search") return;
    // Keep at most one search route above the pinned root sentinel: re-searching from a pushed detail page
    // replaces any prior search entry so Back never revisits a stale duplicate search screen.
    const pushed = routes.slice(1).filter((r) => r.name !== "search");
    if (pushed.length !== routes.length - 1) {
      paneStack.setRoutes([routes[0], ...pushed, { name: "search" }]);
    } else {
      paneStack.push({ name: "search" });
    }
  };

  /**
   * Ctrl+F / Ctrl+K: focuses the field where the page shows it (Home, Library, results); elsewhere opens the results
   * route (moving an existing one to the top, see `ensureSearchRoute`) and focuses the field once it mounts there.
   */
  const focusSearch = () => {
    if (untracked(searchVisible) && searchInput) {
      searchFocused.set(true);
      searchInput.focus();
      return;
    }
    focusWhenShown = true;
    ensureSearchRoute();
  };

  const attachSearchInput = (node: InputRef) => {
    searchInput = node;
    if (!focusWhenShown) return;
    focusWhenShown = false;
    searchFocused.set(true);
    node.focus();
  };

  const changeSearch = (value: string) => {
    const active = untracked(searchState);
    if (active) active.search.change(value);
    else pendingDraft.set(value);
    // The field only shows on a root or on the results route itself, so no emptied search route can hide below it.
    if (value.trim().length > 0) ensureSearchRoute();
  };

  const submitSearch = () => {
    const draft = untracked(() => searchState()?.search.draft() ?? pendingDraft()).trim();
    if (!draft) return;
    ensureSearchRoute();
    untracked(searchState)?.search.submit();
  };

  const exitSearch = () => {
    clearSearchQuery();
    if (untracked(topIsSearch)) paneStack.pop();
  };

  const activeDraft = computed(() => searchState()?.search.draft() ?? pendingDraft());
  const searchExpanded = computed(() => searchFocused() || activeDraft().length > 0);

  bindDesktopCommands({
    focusSearch,
    exitSearch,
    canEscapeSearch: () => searchFocused() || topIsSearch(),
  });

  setDesktopSearchClearHook(() => {
    clearSearchQuery();
  });
  cleanup(() => setDesktopSearchClearHook(null));

  const barMetrics = computed(() => {
    const tb = titleBar();
    return {
      height: tb.height > 0 ? tb.height : DESKTOP_TITLE_BAR_HEIGHT,
      left: tb.left,
      right: tb.right,
    };
  });

  const topInset = () => barMetrics().height;
  const activeTitle = computed(() => {
    if (searchVisible()) return "";
    const header = activeHeader();
    return header && !header.overlay() ? header.title() : "";
  });
  const activeActionsEntry = computed(() => {
    const header = activeHeader();
    return header && !header.overlay() && header.hasActions ? header : null;
  });

  const appName = appInfo().name ?? "NTV";

  const selectRoot = (route: Route) => {
    selectPane(route);
  };

  return (
    <View class="flex-1 flex-row bg-background">
      <DesktopSidebar
        appName={appName}
        barHeight={barMetrics().height}
        leftInset={barMetrics().left}
        activeRoot={desktopRoot()}
        onSelect={selectRoot}
      />
      <View class="relative min-w-0 flex-1 bg-background">
        <View class="flex-1 overflow-hidden">
          <DesktopChrome.Provider value={{ topInset, inSettings: false, inTabPane: false, registerHeader }}>
            <DesktopSearchContext.Provider value={{ active: () => searchState() }}>
              <PaneLevel.Provider value={{ depth: () => paneStack.routes().length }}>
                <NavStack state={paneStack} class="flex-1">
                  {(route, index) =>
                    untracked(index) === 0 ? (
                      <DesktopRootPanes
                        appName={appName}
                        activeRoot={desktopRoot()}
                        atRoot={atRoot()}
                        topInset={topInset}
                        registerHeader={registerHeader}
                        render={props.render}
                      />
                    ) : (
                      props.render(route)
                    )
                  }
                </NavStack>
              </PaneLevel.Provider>
            </DesktopSearchContext.Provider>
          </DesktopChrome.Provider>
        </View>
        <DesktopTitleBar
          height={barMetrics().height}
          rightInset={barMetrics().right}
          overlay={isOverlay()}
          canGoBack={canDesktopGoBack()}
          title={activeTitle()}
          actionsEntry={activeActionsEntry()}
          showSearch={searchVisible()}
          searchExpanded={searchExpanded()}
          draft={activeDraft()}
          inputRef={attachSearchInput}
          onBack={() => nav.pop()}
          onChange={changeSearch}
          onSubmit={submitSearch}
          onFocus={() => searchFocused.set(true)}
          onBlur={() => searchFocused.set(false)}
          onClear={exitSearch}
        />
      </View>
    </View>
  );
}

/** Lazy-mounted retained desktop root pane: mounts once on first activation and hides with `display: none` thereafter. */
function DesktopRootTab(props: {
  id: DesktopRootName;
  activeRoot: DesktopRootName;
  atRoot: boolean;
  topInset: Accessor<number>;
  registerHeader: (entry: DesktopHeaderEntry) => () => void;
  children: JSX.Element;
}) {
  const selected = () => props.activeRoot === props.id;
  const mounted = signal(untracked(selected));
  effect(() => {
    if (selected()) mounted.set(true);
  });
  return (
    <View class="flex-1" classList={{ hidden: !selected() }}>
      <If when={mounted()}>
        <DesktopChrome.Provider
          value={{
            topInset: props.topInset,
            inSettings: false,
            inTabPane: true,
            active: () => props.activeRoot === props.id && props.atRoot,
            registerHeader: props.registerHeader,
          }}
        >
          {props.children}
        </DesktopChrome.Provider>
      </If>
    </View>
  );
}

/** Pinned index-0 page of desktop `paneStack`: hosts every sidebar root pane so switching roots never flashes or loses state. */
function DesktopRootPanes(props: {
  appName: string;
  activeRoot: DesktopRootName;
  atRoot: boolean;
  topInset: Accessor<number>;
  registerHeader: (entry: DesktopHeaderEntry) => () => void;
  render: (route: Route) => JSX.Element;
}) {
  return (
    <NavPage title={props.appName} headerVisible={false} animation="none">
      <View class="flex-1 bg-background">
        <DesktopRootTab
          id="home"
          activeRoot={props.activeRoot}
          atRoot={props.atRoot}
          topInset={props.topInset}
          registerHeader={props.registerHeader}
        >
          {props.render({ name: "home" })}
        </DesktopRootTab>
        <DesktopRootTab
          id="library"
          activeRoot={props.activeRoot}
          atRoot={props.atRoot}
          topInset={props.topInset}
          registerHeader={props.registerHeader}
        >
          <Library active={props.activeRoot === "library" && props.atRoot} />
        </DesktopRootTab>
        <DesktopRootTab
          id="history"
          activeRoot={props.activeRoot}
          atRoot={props.atRoot}
          topInset={props.topInset}
          registerHeader={props.registerHeader}
        >
          {props.render({ name: "history" })}
        </DesktopRootTab>
        <DesktopRootTab
          id="favorites"
          activeRoot={props.activeRoot}
          atRoot={props.atRoot}
          topInset={props.topInset}
          registerHeader={props.registerHeader}
        >
          {props.render({ name: "favorites" })}
        </DesktopRootTab>
        <DesktopRootTab
          id="torrent-open"
          activeRoot={props.activeRoot}
          atRoot={props.atRoot}
          topInset={props.topInset}
          registerHeader={props.registerHeader}
        >
          {props.render({ name: "torrent-open" })}
        </DesktopRootTab>
        <If when={canDownloadMedia()}>
          <DesktopRootTab
            id="downloads"
            activeRoot={props.activeRoot}
            atRoot={props.atRoot}
            topInset={props.topInset}
            registerHeader={props.registerHeader}
          >
            {props.render({ name: "downloads" })}
          </DesktopRootTab>
        </If>
        <DesktopRootTab
          id="settings"
          activeRoot={props.activeRoot}
          atRoot={props.atRoot}
          topInset={props.topInset}
          registerHeader={props.registerHeader}
        >
          {props.render({ name: "settings" })}
        </DesktopRootTab>
      </View>
    </NavPage>
  );
}

/** Borderless persistent left navigation rail (`bg-card`) with monochrome core browse items and pinned bottom Settings. */
function DesktopSidebar(props: {
  appName: string;
  barHeight: number;
  leftInset: number;
  activeRoot: DesktopRootName;
  onSelect: (route: Route) => void;
}) {
  const update = () => appUpdateToOffer();
  return (
    <View testID="desktop-sidebar" class="bg-card" style={{ width: sidebarWidth() }}>
      <View
        desktop={{ windowDrag: true }}
        // 20pt left inset + 20pt logo + 12pt (`LAYOUT_SPACE.rowColumns`) aligns brand text cleanly on the 52pt sidebar label spine.
        class={`flex-row items-center ${LAYOUT_SPACE.rowColumns} pr-3`}
        style={{ height: props.barHeight, paddingLeft: Math.max(20, props.leftInset + 12) }}
      >
        <Image src={logo} fadeDuration={0} class="size-5" accessibilityElementsHidden />
        <Text class="text-[15px] font-bold text-foreground line-clamp-1">{props.appName}</Text>
      </View>
      <SidebarRail testID="desktop-sidebar-rail" indicatorInset="inset-x-2" class={`flex-1 ${GAP.tight} px-2 pt-2 pb-3`}>
        <SidebarItem
          icon="home"
          title={t("main.home")}
          selected={props.activeRoot === "home"}
          onPress={() => props.onSelect({ name: "home" })}
        />
        <SidebarItem
          icon="film"
          title={t("main.library")}
          selected={props.activeRoot === "library"}
          onPress={() => props.onSelect({ name: "library" })}
        />
        <SidebarItem
          icon="history"
          title={t("mine.history")}
          selected={props.activeRoot === "history"}
          onPress={() => props.onSelect({ name: "history" })}
        />
        <SidebarItem
          icon="star"
          title={t("mine.favorites")}
          selected={props.activeRoot === "favorites"}
          onPress={() => props.onSelect({ name: "favorites" })}
        />
        <SidebarItem
          icon="link"
          title={t("torrent.openLink")}
          selected={props.activeRoot === "torrent-open"}
          onPress={() => props.onSelect({ name: "torrent-open" })}
        />
        <If when={canDownloadMedia()}>
          <SidebarItem
            icon="download"
            title={t("mine.downloads")}
            selected={props.activeRoot === "downloads"}
            onPress={() => props.onSelect({ name: "downloads" })}
          />
        </If>
        <View class="flex-1" />
        <SidebarItem
          icon="gear"
          title={t("desktop.settings")}
          selected={props.activeRoot === "settings"}
          badge={update()?.version}
          badgeVariant="highlight"
          onPress={() => props.onSelect({ name: "settings" })}
        />
      </SidebarRail>
    </View>
  );
}

/**
 * Unified borderless top bar floating at the top of the content column:
 * - Solid `bg-background` over standard pages (zero `border-b`); transparent with subtle top contrast scrim over `bar="overlay"` (`MediaDetail`).
 * - Left: optional Back button (`canGoBack`) + either contextual `SearchField` (Home, Library, Search) or active page title (`16px font-semibold`, draggable with empty middle space; omitted on overlay).
 * - Right (clear of native Windows caption buttons): active page trailing actions.
 */
function DesktopTitleBar(props: {
  height: number;
  rightInset: number;
  overlay: boolean;
  canGoBack: boolean;
  title: string;
  actionsEntry: DesktopHeaderEntry | null;
  showSearch: boolean;
  searchExpanded: boolean;
  draft: string;
  inputRef: (node: InputRef) => void;
  onBack: () => void;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onFocus: () => void;
  onBlur: () => void;
  onClear: () => void;
}) {
  return (
    <View testID="desktop-titlebar" class="absolute inset-x-0 top-0" style={{ pointerEvents: "box-none" }}>
      <If when={props.overlay}>
        <View
          class="absolute inset-x-0 top-0 h-28 bg-linear-to-b from-background/60 via-background/20 to-transparent"
          style={{ pointerEvents: "none" }}
        />
      </If>
      <View
        desktop={{ windowDrag: true }}
        class="flex-row items-center gap-2"
        classList={{
          "bg-background": !props.overlay,
          "pl-6": props.canGoBack,
          "pl-8": !props.canGoBack,
        }}
        style={{ height: props.height, paddingRight: Math.max(16, props.rightInset + 12) }}
      >
        <If when={props.canGoBack}>
          <View testID="desktop-titlebar-back" desktop={{ windowDrag: false }} class="flex-none">
            <IconButton
              icon="back"
              label={t("common.back")}
              variant={props.overlay ? "glass" : "ghost"}
              onPress={props.onBack}
            />
          </View>
        </If>
        <If when={props.showSearch}>
          <View testID="desktop-titlebar-search" desktop={{ windowDrag: false }} class="flex-none">
            <SearchField
              value={props.draft}
              onChange={props.onChange}
              onSubmit={props.onSubmit}
              onClear={props.onClear}
              expanded={props.searchExpanded}
              onExpand={props.onFocus}
              onBlur={props.onBlur}
              inputRef={props.inputRef}
              label={t("main.search")}
              placeholder={t("search.placeholder")}
              accessibilityLabel={t("search.label")}
            />
          </View>
        </If>
        <If when={!props.overlay && !props.showSearch && props.title}>
          <Text
            role="header"
            testID="desktop-titlebar-title"
            class="min-w-0 shrink text-[16px] font-semibold text-foreground line-clamp-1"
          >
            {props.title}
          </Text>
        </If>
        <View class="min-w-4 flex-1" />
        <If when={props.actionsEntry !== null}>
          <View
            testID="desktop-titlebar-actions"
            desktop={{ windowDrag: false }}
            class={`flex-none flex-row items-center ${LAYOUT_SPACE.actionRow}`}
          >
            <Each of={props.actionsEntry ? [props.actionsEntry] : []} key={(e) => e.id}>
              {(entry) => entry().renderActions()}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}
