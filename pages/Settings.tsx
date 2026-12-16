// Settings two-column workspace:
// - Desktop (`FORM === "desktop"`): borderless two-column Settings hub rendered inside `DesktopShell`'s retained root switcher —
//   publishes "设置" into the unified `DesktopTitleBar`, displays a macOS-style colored category rail (`desktopSettingsGroups`, NO `border-r`)
//   backed by `SidebarRail`'s sliding selection pill starting cleanly right below the top bar, and pairs it with a right `settingsStack`
//   detail pane whose category headers and pushed sub-routes (`PluginDetail`, `SourceAdd`, `AppUpdate`, `Licenses`, etc.) integrate with the top-bar Back button.
// - Tablet (`FORM === "tablet"`): iPad-style "我的" split page opened from TabletHome's gear button, keeping colored `IconTile`s
//   and its `paneStack` right column unchanged.
import { cleanup, type JSX, Scroll, View } from "nsh";
import { NavStack } from "nsh/base";
import { t } from "../lib/i18n";
import {
  closeSettings,
  type DesktopSettingsCategory,
  paneStack,
  type Route,
  selectPane,
  selectSettingsCategory,
  settingsStack,
} from "../nav";
import { appUpdateToOffer } from "../store/app-update";
import { canDownloadMedia } from "../store/capabilities";
import { watchDownloads } from "../store/downloads";
import {
  DesktopChrome,
  desktopSettingsWidth,
  FORM,
  GAP,
  IconButton,
  isTv,
  Page,
  PAGE_END,
  PaneLevel,
  SidebarItem,
  SidebarRail,
  SidebarSection,
  sidebarWidth,
  TAP_THROUGH,
} from "../ui";
import { desktopSettingsGroups, type MineEntry, mineGroups } from "./mine/entries";

export function Settings(props: {
  /** The route to page mapping (pages/routes), passed in by the caller so the two do not reference each other. */
  render: (route: Route) => JSX.Element;
}) {
  if (FORM === "desktop") {
    return <DesktopSettings render={props.render} />;
  }
  if (isTv()) {
    return <TvSettings render={props.render} />;
  }
  if (canDownloadMedia()) cleanup(watchDownloads());
  return (
    <Page title={t("mine.title")} bar="bare">
      <View class="flex-1 flex-row">
        <TabletSidebar />
        {/* The right column is clipped to its own area: in a push or pop transition the page sliding out must not cover the left column (unclipped, it covers the left column's right half, flickering).
            The divider is drawn on the left column's right edge, not on the right column: clipping includes the border, which a sliding page would cover and make disappear during a transition */}
        <View class="flex-1 overflow-hidden">
          <PaneLevel.Provider value={{ depth: () => paneStack.routes().length }}>
            <NavStack state={paneStack} class="flex-1">
              {(route) => props.render(route)}
            </NavStack>
          </PaneLevel.Provider>
        </View>
      </View>
    </Page>
  );
}

/** Borderless two-column desktop Settings hub inside `DesktopShell`'s content area. */
function DesktopSettings(props: { render: (route: Route) => JSX.Element }) {
  const selected = (entry: MineEntry) => settingsStack.routes()[0]?.name === entry.route.name;
  const update = () => appUpdateToOffer();

  return (
    <Page title={t("desktop.settings")} bar="standard">
      <View class="min-h-0 flex-1 flex-row bg-background">
        <View testID="desktop-settings-nav" class="bg-background" style={{ width: desktopSettingsWidth() }}>
          <Scroll class="flex-1" scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
            {/* `pl-5` (20pt) + item/heading `px-3` (12pt) = 32pt, aligning directly below the `pl-8` top-bar "设置" title; `pt-3` aligns with the right pane's category header. */}
            <SidebarRail
              testID="desktop-settings-rail"
              indicatorInset="left-5 right-3"
              accessibilityLabel={t("desktop.settings")}
              class={`${GAP.section} pl-5 pr-3 pt-3 ${PAGE_END}`}
            >
              <Each of={desktopSettingsGroups()} key={(g) => g.id}>
                {(group) => (
                  <SidebarSection title={group().title()}>
                    <Each of={group().entries} key={(e) => e.route.name}>
                      {(entry) => {
                        const isAbout = () => entry().route.name === "about";
                        const badge = () => (isAbout() ? update()?.version : undefined);
                        return (
                          <SidebarItem
                            icon={entry().icon}
                            color={entry().color}
                            title={entry().title()}
                            value={badge() ? undefined : entry().caption()}
                            badge={badge()}
                            badgeVariant="highlight"
                            selected={selected(entry())}
                            onPress={() => selectSettingsCategory(entry().route as DesktopSettingsCategory)}
                          />
                        );
                      }}
                    </Each>
                  </SidebarSection>
                )}
              </Each>
            </SidebarRail>
          </Scroll>
        </View>
        <View class="min-w-0 flex-1 overflow-hidden bg-background">
          <DesktopChrome.Provider value={{ topInset: () => 0, inSettings: true }}>
            <PaneLevel.Provider value={{ depth: () => settingsStack.routes().length }}>
              <NavStack state={settingsStack} class="flex-1">
                {(route) => props.render(route)}
              </NavStack>
            </PaneLevel.Provider>
          </DesktopChrome.Provider>
        </View>
      </View>
    </Page>
  );
}

/** Borderless 10-foot two-column TV Settings hub inside `TvShell`'s content area with D-pad category navigation. */
function TvSettings(props: { render: (route: Route) => JSX.Element }) {
  const selected = (entry: MineEntry) => settingsStack.routes()[0]?.name === entry.route.name;
  const update = () => appUpdateToOffer();

  return (
    <Page title={t("desktop.settings")} bar="bare">
      <View testID="tv-settings-root" class="min-h-0 flex-1 flex-row bg-background">
        <View testID="tv-settings-nav" class="bg-background" style={{ width: desktopSettingsWidth() }}>
          <Scroll class="flex-1" scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
            <SidebarRail
              testID="tv-settings-rail"
              indicatorInset="left-6 right-3"
              accessibilityLabel={t("desktop.settings")}
              class={`${GAP.section} pl-6 pr-3 pt-6 ${PAGE_END}`}
            >
              <Each of={desktopSettingsGroups()} key={(g) => g.id}>
                {(group) => (
                  <SidebarSection title={group().title()}>
                    <Each of={group().entries} key={(e) => e.route.name}>
                      {(entry) => {
                        const isAbout = () => entry().route.name === "about";
                        const badge = () => (isAbout() ? update()?.version : undefined);
                        return (
                          <SidebarItem
                            icon={entry().icon}
                            color={entry().color}
                            title={entry().title()}
                            value={badge() ? undefined : entry().caption()}
                            badge={badge()}
                            badgeVariant="highlight"
                            selected={selected(entry())}
                            onPress={() => selectSettingsCategory(entry().route as DesktopSettingsCategory)}
                          />
                        );
                      }}
                    </Each>
                  </SidebarSection>
                )}
              </Each>
            </SidebarRail>
          </Scroll>
        </View>
        <View class="min-w-0 flex-1 overflow-hidden bg-background">
          <DesktopChrome.Provider value={{ topInset: () => 0, inSettings: true }}>
            <PaneLevel.Provider value={{ depth: () => settingsStack.routes().length }}>
              <NavStack state={settingsStack} class="flex-1">
                {(route) => props.render(route)}
              </NavStack>
            </PaneLevel.Provider>
          </DesktopChrome.Provider>
        </View>
      </View>
    </Page>
  );
}

/** Tablet left column (iPad Settings idiom). */
function TabletSidebar() {
  /** The picked item: the route name of the column's first page. */
  const selected = (entry: MineEntry) => paneStack.routes()[0]?.name === entry.route.name;
  return (
    <View class="border-r border-border bg-card pt-[env(safe-area-inset-top)]" style={{ width: sidebarWidth() }}>
      <Scroll class="flex-1" scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
        <View class={`${GAP.section} px-4 pt-2 ${PAGE_END}`}>
          <IconButton icon="back" label={t("common.back")} variant="ghost" onPress={closeSettings} />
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
                      selected={selected(entry())}
                      onPress={() => selectPane(entry().route)}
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
