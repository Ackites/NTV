// 10-foot Android TV / Box persistent workspace shell:
// - Borderless tonal left navigation rail (`208pt` wide, overscan-safe padding, high-contrast 3pt D-pad focus rings,
//   and native vertical `<Tabs>` sliding selection indicator) with Home, Search, Library, History, Favorites,
//   Open Link, optional Downloads, and pinned bottom Settings — zero desktop window chrome or caption insets.
// - Right content area powered by `paneStack` with zero-flash lazy-mounted retained root panes (`TvRootPanes`).
// - Clean TV Back key handling: lets modals, Player, pushed `paneStack` routes, and pushed `settingsStack` routes pop
//   first, then returns from any non-Home sidebar root back to Home before exiting the app.
import { appInfo, cleanup, computed, effect, Image, type JSX, Scroll, signal, Text, untracked, View } from "nsh";
import { NavPage, NavStack } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import logo from "../../assets/launch/logo@3x.png";
import { t } from "../../lib/i18n";
import {
  desktopRoot,
  type DesktopRootName,
  paneStack,
  rootStack,
  type Route,
  selectPane,
  settingsStack,
} from "../../nav";
import { appUpdateToOffer } from "../../store/app-update";
import { canDownloadMedia } from "../../store/capabilities";
import { watchDownloads } from "../../store/downloads";
import {
  DesktopChrome,
  GAP,
  LAYOUT_SPACE,
  PaneLevel,
  SidebarItem,
  SidebarRail,
  sidebarWidth,
  TAP_THROUGH,
} from "../../ui";
import { Library } from "../Library";

const TV_ORIENTATIONS: ("portrait" | "landscape")[] = ["landscape"];
const TV_STATUS_BAR = { hidden: true, foreground: "light" as const };
const ZERO_TOP_INSET = () => 0;

export function TvShell(props: {
  /** Route-to-page renderer (`pages/routes`), injected to avoid circular module imports. */
  render: (route: Route) => JSX.Element;
}) {
  const atRoot = computed(() => paneStack.routes().length === 1);
  const appName = appInfo().name ?? "NTV";

  if (canDownloadMedia()) {
    cleanup(watchDownloads());
  }

  // Android TV Back key: pop nested stacks first, then return from any non-Home rail destination back to Home before exiting.
  cleanup(
    BackHandler.on("press", () => {
      if (untracked(rootStack.routes).length > 1) return false;
      if (untracked(paneStack.routes).length > 1) return false;
      if (untracked(desktopRoot) === "settings" && untracked(settingsStack.routes).length > 1) return false;
      if (untracked(desktopRoot) !== "home") {
        selectPane({ name: "home" });
        return true;
      }
      return false;
    }),
  );

  return (
    <View testID="tv-shell" class="flex-1 flex-row bg-background">
      <TvSidebar appName={appName} activeRoot={desktopRoot()} onSelect={selectPane} />
      <View class="relative min-w-0 flex-1 overflow-hidden bg-background">
        <DesktopChrome.Provider value={{ topInset: ZERO_TOP_INSET, inSettings: false, inTabPane: false }}>
          <PaneLevel.Provider value={{ depth: () => paneStack.routes().length }}>
            <NavStack state={paneStack} class="flex-1">
              {(route, index) =>
                untracked(index) === 0 ? (
                  <TvRootPanes
                    appName={appName}
                    activeRoot={desktopRoot()}
                    atRoot={atRoot()}
                    render={props.render}
                  />
                ) : (
                  props.render(route)
                )
              }
            </NavStack>
          </PaneLevel.Provider>
        </DesktopChrome.Provider>
      </View>
    </View>
  );
}

/** Lazy-mounted retained TV root pane: mounts once on first activation and hides with `display: none` thereafter. */
function TvRootTab(props: {
  id: DesktopRootName;
  activeRoot: DesktopRootName;
  atRoot: boolean;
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
            topInset: ZERO_TOP_INSET,
            inSettings: false,
            inTabPane: true,
            active: () => props.activeRoot === props.id && props.atRoot,
          }}
        >
          {props.children}
        </DesktopChrome.Provider>
      </If>
    </View>
  );
}

/** Pinned index-0 page of TV `paneStack`: hosts every sidebar root pane so switching roots never flashes or loses state. */
function TvRootPanes(props: {
  appName: string;
  activeRoot: DesktopRootName;
  atRoot: boolean;
  render: (route: Route) => JSX.Element;
}) {
  return (
    <NavPage
      title={props.appName}
      headerVisible={false}
      animation="none"
      statusBar={TV_STATUS_BAR}
      android={{ supportedOrientations: TV_ORIENTATIONS }}
    >
      <View class="flex-1 bg-background">
        <TvRootTab id="home" activeRoot={props.activeRoot} atRoot={props.atRoot}>
          {props.render({ name: "home" })}
        </TvRootTab>
        <TvRootTab id="search" activeRoot={props.activeRoot} atRoot={props.atRoot}>
          {props.render({ name: "search" })}
        </TvRootTab>
        <TvRootTab id="library" activeRoot={props.activeRoot} atRoot={props.atRoot}>
          <Library active={props.activeRoot === "library" && props.atRoot} />
        </TvRootTab>
        <TvRootTab id="history" activeRoot={props.activeRoot} atRoot={props.atRoot}>
          {props.render({ name: "history" })}
        </TvRootTab>
        <TvRootTab id="favorites" activeRoot={props.activeRoot} atRoot={props.atRoot}>
          {props.render({ name: "favorites" })}
        </TvRootTab>
        <TvRootTab id="torrent-open" activeRoot={props.activeRoot} atRoot={props.atRoot}>
          {props.render({ name: "torrent-open" })}
        </TvRootTab>
        <If when={canDownloadMedia()}>
          <TvRootTab id="downloads" activeRoot={props.activeRoot} atRoot={props.atRoot}>
            {props.render({ name: "downloads" })}
          </TvRootTab>
        </If>
        <TvRootTab id="settings" activeRoot={props.activeRoot} atRoot={props.atRoot}>
          {props.render({ name: "settings" })}
        </TvRootTab>
      </View>
    </NavPage>
  );
}

/** Borderless 10-foot left navigation rail (`208pt`, overscan-safe insets, scrollable on compact landscape screens). */
function TvSidebar(props: {
  appName: string;
  activeRoot: DesktopRootName;
  onSelect: (route: Route) => void;
}) {
  const update = () => appUpdateToOffer();
  return (
    <View testID="tv-sidebar" class="bg-card" style={{ width: sidebarWidth() }}>
      <Scroll class="flex-1" contentClass="grow" scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
        <View class="flex-1 py-6 pl-6 pr-3">
          <View class={`flex-row items-center ${LAYOUT_SPACE.rowColumns} px-3 pb-4`}>
            <Image src={logo} fadeDuration={0} class="size-6" accessibilityElementsHidden />
            <Text class="text-[17px] font-bold text-foreground line-clamp-1">{props.appName}</Text>
          </View>
          <SidebarRail
            testID="tv-sidebar-rail"
            indicatorInset="inset-x-0"
            accessibilityLabel={t("common.main_navigation")}
            class={`flex-1 ${GAP.tight}`}
          >
            <SidebarItem
              icon="home"
              title={t("main.home")}
              selected={props.activeRoot === "home"}
              onPress={() => props.onSelect({ name: "home" })}
            />
            <SidebarItem
              icon="search"
              title={t("main.search")}
              selected={props.activeRoot === "search"}
              onPress={() => props.onSelect({ name: "search" })}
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
      </Scroll>
    </View>
  );
}
