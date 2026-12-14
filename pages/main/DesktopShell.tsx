// Desktop persistent left-sidebar workspace: hidden system title bar with app-drawn header bar
// (brand lockup over the sidebar, search field over the content column, reserving native window controls
// via `titleBar()`), persistent left sidebar reusing `SidebarItem`/`SidebarSection`/`mineGroups`,
// and the right content area backed by `paneStack` where details push in place while playback covers the window.
import {
  appInfo,
  cleanup,
  computed,
  effect,
  Image,
  type InputRef,
  type JSX,
  Scroll,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { NavStack } from "nsh/base";
import { titleBar } from "nsh/desktop";
import logo from "../../assets/launch/logo@3x.png";
import { createUnifiedSearch, SearchResults, type UnifiedSearch } from "../../components/SearchResults";
import { bindDesktopCommands } from "../../lib/desktop-commands";
import { t, uiLanguage } from "../../lib/i18n";
import { paneStack, type Route, selectPane, setDesktopNavigateHook } from "../../nav";
import { canDownloadMedia } from "../../store/capabilities";
import { catalogReady, primaryCatalog, primaryKey } from "../../store/catalog";
import { watchDownloads } from "../../store/downloads";
import { languageLoaded } from "../../store/language";
import {
  Button,
  DESKTOP_TITLE_BAR_HEIGHT,
  PAGE_END,
  PaneLevel,
  SearchField,
  SidebarItem,
  SidebarSection,
  sidebarWidth,
  TAP_THROUGH,
} from "../../ui";
import { type MineEntry, mineGroups } from "../mine/entries";

export function DesktopShell(props: {
  /** Route-to-page renderer (`pages/routes`), injected to avoid circular module imports. */
  render: (route: Route) => JSX.Element;
}) {
  const searching = signal(false);
  const pendingDraft = signal("");
  const searchState = signal<{ key: string; search: UnifiedSearch } | null>(null);
  let searchInput: InputRef | undefined;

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
    if (carry && untracked(searching)) {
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

  const expandSearch = () => searching.set(true);
  const focusSearch = () => {
    if (!untracked(searching)) searching.set(true);
    searchInput?.focus();
  };
  const changeSearch = (value: string) => {
    if (!untracked(searching)) expandSearch();
    const active = untracked(searchState);
    if (active) active.search.change(value);
    else pendingDraft.set(value);
  };
  const submitSearch = () => {
    untracked(searchState)?.search.submit();
  };
  const collapseSearch = () => {
    pendingDraft.set("");
    untracked(searchState)?.search.clear();
    searching.set(false);
  };

  const activeDraft = computed(() => searchState()?.search.draft() ?? pendingDraft());
  const activeSearchOverlay = computed(() => {
    if (!searching()) return [];
    const active = searchState();
    return active && active.search.keyword() ? [active] : [];
  });

  bindDesktopCommands({
    focusSearch,
    collapseSearch,
    isSearching: () => searching(),
  });

  setDesktopNavigateHook(() => {
    if (untracked(searching)) collapseSearch();
  });
  cleanup(() => setDesktopNavigateHook(null));

  const barMetrics = computed(() => {
    const tb = titleBar();
    return {
      height: tb.height > 0 ? tb.height : DESKTOP_TITLE_BAR_HEIGHT,
      left: tb.left,
      right: tb.right,
    };
  });

  const activeRoot = computed(() => paneStack.routes()[0]?.name ?? "home");
  const appName = appInfo().name ?? "NTV";

  const selectRoot = (route: Route) => {
    if (untracked(searching)) collapseSearch();
    selectPane(route);
  };

  return (
    <View class="flex-1 flex-row bg-background">
      <DesktopSidebar
        appName={appName}
        barHeight={barMetrics().height}
        leftInset={barMetrics().left}
        activeRoot={searching() ? "" : activeRoot()}
        onSelect={selectRoot}
      />
      <View class="min-w-0 flex-1 bg-background">
        <DesktopTitleBar
          height={barMetrics().height}
          rightInset={barMetrics().right}
          draft={activeDraft()}
          searching={searching()}
          inputRef={(node) => (searchInput = node)}
          onChange={changeSearch}
          onSubmit={submitSearch}
          onExpand={expandSearch}
          onCancel={collapseSearch}
        />
        <View class="relative flex-1 overflow-hidden">
          <View class="flex-1" classList={{ hidden: searching() }}>
            <PaneLevel.Provider value={{ depth: () => paneStack.routes().length }}>
              <NavStack state={paneStack} class="flex-1">
                {(route) => props.render(route)}
              </NavStack>
            </PaneLevel.Provider>
          </View>
          <If when={searching()}>
            <View class="absolute inset-0 bg-background">
              <Each of={activeSearchOverlay()} key={(e) => e.key}>
                {(entry) => <SearchResults search={entry().search} />}
              </Each>
            </View>
          </If>
        </View>
      </View>
    </View>
  );
}

/** Persistent left navigation column carrying its own surface up to the window's top edge. */
function DesktopSidebar(props: {
  appName: string;
  barHeight: number;
  leftInset: number;
  activeRoot: string;
  onSelect: (route: Route) => void;
}) {
  const isSelected = (entry: MineEntry) => props.activeRoot === entry.route.name;
  return (
    <View
      class="border-r border-border bg-card"
      style={{ width: sidebarWidth() }}
    >
      <View
        desktop={{ windowDrag: true }}
        class="flex-row items-center gap-2.5 pr-3"
        style={{ height: props.barHeight, paddingLeft: Math.max(16, props.leftInset + 12) }}
      >
        <Image src={logo} fadeDuration={0} class="size-5" accessibilityElementsHidden />
        <Text class="text-[15px] font-bold text-foreground line-clamp-1">{props.appName}</Text>
      </View>
      <Scroll class="flex-1" scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
        <View class={`gap-5 px-3 pt-2 ${PAGE_END}`}>
          <View class="gap-0.5">
            <SidebarItem
              icon="home"
              color="blue"
              title={t("main.home")}
              selected={props.activeRoot === "home"}
              onPress={() => props.onSelect({ name: "home" })}
            />
            <SidebarItem
              icon="film"
              color="purple"
              title={t("main.library")}
              selected={props.activeRoot === "library"}
              onPress={() => props.onSelect({ name: "library" })}
            />
          </View>
          <Each of={mineGroups()} key={(g) => g.id}>
            {(group) => (
              <SidebarSection title={group().title()}>
                <Each of={group().entries} key={(e) => e.route.name}>
                  {(entry) => (
                    <SidebarItem
                      icon={entry().icon}
                      color={entry().color}
                      title={entry().title()}
                      value={entry().caption()}
                      selected={isSelected(entry())}
                      onPress={() => props.onSelect(entry().route)}
                    />
                  )}
                </Each>
              </SidebarSection>
            )}
          </Each>
          <View class="h-4" />
        </View>
      </Scroll>
    </View>
  );
}

/** Content-area top bar: draggable background with an interactive search field and native window-button clearance. */
function DesktopTitleBar(props: {
  height: number;
  rightInset: number;
  draft: string;
  searching: boolean;
  inputRef: (node: InputRef) => void;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onExpand: () => void;
  onCancel: () => void;
}) {
  return (
    <View
      desktop={{ windowDrag: true }}
      class="flex-row items-center gap-3 border-b border-border/60 bg-background pl-6"
      style={{ height: props.height, paddingRight: Math.max(16, props.rightInset + 12) }}
    >
      <View desktop={{ windowDrag: false }} class="max-w-[420px] flex-1 flex-row items-center gap-2">
        <SearchField
          value={props.draft}
          onChange={props.onChange}
          onSubmit={props.onSubmit}
          expanded={props.searching}
          onExpand={props.onExpand}
          inputRef={props.inputRef}
          label={t("main.search")}
          placeholder={t("search.placeholder")}
          accessibilityLabel={t("search.label")}
        />
        <If when={props.searching}>
          <Button label={t("common.cancel")} variant="ghost" size="sm" onPress={props.onCancel} />
        </If>
      </View>
      <View class="flex-1" />
    </View>
  );
}
