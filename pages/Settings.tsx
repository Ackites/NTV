// "我的" (a tablet): two columns styled after an iPad's settings, opened from the gear in the home page's top bar (openSettings in nav.ts).
//
// - the right column is a navigation stack (paneStack in nav.ts) whose first page is the item picked on the left and where pages opened from it push inside the column;
//   the column's first page shows no back button (ui/pane) and the back key pops the column first, leaving "我的" only once the first page alone remains.
// - detail, playback and other pages still cover the whole split page across the screen (nav.push routing them apart).
// The pages inside the column are the phone's own pages rather than a second set.
import { cleanup, type JSX, Scroll, Text, View } from "nsh";
import { NavStack } from "nsh/base";
import { closeSettings, paneStack, type Route, selectPane } from "../nav";
import { watchDownloads } from "../store/downloads";
import { IconButton, Page, PaneLevel, SidebarCard, SidebarItem, SidebarSection, sidebarWidth } from "../ui";
import { CONTENT, FEATURES, type MineEntry, otherGroups } from "./mine/entries";

export function Settings(props: {
  /** The route to page mapping (pages/routes), passed in by the caller so the two do not reference each other. */
  render: (route: Route) => JSX.Element;
}) {
  cleanup(watchDownloads());
  return (
    <Page title="我的" bar="bare">
      <View class="flex-1 flex-row">
        <Sidebar />
        <View class="flex-1 border-l border-border">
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
    <View class="bg-card pt-[env(safe-area-inset-top)]" style={{ width: sidebarWidth() }}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-7 px-4 pt-2 pb-[env(safe-area-inset-bottom)]">
          <View class="gap-3">
            <IconButton icon="back" label="返回" variant="secondary" onPress={closeSettings} />
            <Text class="px-1 text-[34px] font-bold text-foreground">我的</Text>
          </View>
          <View class="flex-row gap-2">
            <Each of={CONTENT.entries} key={(e) => e.route.name}>
              {(entry) => (
                <SidebarCard
                  icon={entry().icon}
                  color={entry().color}
                  title={entry().title}
                  caption={entry().caption() ?? ""}
                  selected={selected(entry())}
                  onPress={() => selectPane(entry().route)}
                />
              )}
            </Each>
          </View>
          <Each of={[FEATURES, ...otherGroups()]} key={(g) => g.title}>
            {(group) => (
              <SidebarSection title={group().title}>
                <Each of={group().entries} key={(e) => e.route.name}>
                  {(entry) => (
                    <SidebarItem
                      icon={entry().icon}
                      color={entry().color}
                      title={entry().title}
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
