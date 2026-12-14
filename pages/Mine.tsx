// The "我的" tab (a phone): content, plugin capabilities and app entries (shared with tablet pages/Settings via pages/mine/entries).
import { effect, Scroll, View } from "nsh";
import { nav } from "../nav";
import { canDownloadMedia } from "../store/capabilities";
import { watchDownloads } from "../store/downloads";
import { DividedList, GUTTER_X, IconTile, ListItem, ListSection, TabBarSpacer } from "../ui";
import { mineGroups } from "./mine/entries";

export function Mine(props: { active?: boolean } = {}) {
  // Poll downloads only while the Mine tab is active (never in the background while hidden).
  effect(() => {
    if (props.active === false || !canDownloadMedia()) return;
    return watchDownloads();
  });
  return (
    <Scroll class="flex-1" scrollbar={false}>
      <View class={`gap-6 pt-3 ${GUTTER_X}`}>
        <Each of={mineGroups()} key={(g) => g.id}>
          {(group) => (
            <ListSection title={group().title()}>
              <DividedList each={group().entries} key={(e) => e.route.name} inset>
                {(entry) => (
                  <ListItem
                    title={entry().title()}
                    value={entry().caption()}
                    leading={<IconTile icon={entry().icon} color={entry().color} />}
                    onPress={() => nav.push(entry().route)}
                  />
                )}
              </DividedList>
            </ListSection>
          )}
        </Each>
      </View>
      <TabBarSpacer />
    </Scroll>
  );
}
