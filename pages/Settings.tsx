// "我的" (a tablet): two columns styled after an iPad's settings, opened from the gear in the home page's top bar (openSettings in nav.ts).
//
// - the left column (300 to 340 wide with the screen and a slightly lighter background) holds the back button over the grouped lists "内容", "功能" and "其他",
//   each row giving a count or the plugin in use at its right. The entry list is shared with the phone's "我的" tab (pages/mine/entries).
// - the right column is a navigation stack (paneStack in nav.ts) whose first page is the item picked on the left and where pages opened from it push inside the column;
//   the column's first page shows no back button (ui/pane) and the back key pops the column first, leaving "我的" only once the first page alone remains.
// - detail, playback and other pages still cover the whole split page across the screen (nav.push routing them apart).
// The pages inside the column are the phone's own pages rather than a second set.
import { cleanup, type JSX, Scroll, View } from "nsh";
import { NavStack } from "nsh/base";
import { t } from "../lib/i18n";
import { closeSettings, paneStack, type Route, selectPane } from "../nav";
import { canDownloadMedia } from "../store/capabilities";
import { watchDownloads } from "../store/downloads";
import { IconButton, Page, PAGE_END, PaneLevel, SidebarItem, SidebarSection, sidebarWidth, TAP_THROUGH } from "../ui";
import { type MineEntry, mineGroups } from "./mine/entries";

export function Settings(props: {
  /** The route to page mapping (pages/routes), passed in by the caller so the two do not reference each other. */
  render: (route: Route) => JSX.Element;
}) {
  if (canDownloadMedia()) cleanup(watchDownloads());
  return (
    <Page title={t("mine.title")} bar="bare">
      <View class="flex-1 flex-row">
        <Sidebar />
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

/** The left column. */
function Sidebar() {
  /** The picked item: the route name of the column's first page. */
  const selected = (entry: MineEntry) => paneStack.routes()[0]?.name === entry.route.name;
  return (
    <View class="border-r border-border bg-card pt-[env(safe-area-inset-top)]" style={{ width: sidebarWidth() }}>
      <Scroll class="flex-1" scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
        <View class={`gap-7 px-4 pt-2 ${PAGE_END}`}>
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
