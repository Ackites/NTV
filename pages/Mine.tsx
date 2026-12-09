// The "我的" tab (a phone): the playback history, the favorites and the downloads, plus one entry per capability the plugins provide — home source, playback source, web resolving and theme (chosen and managed here) —
// and the plugins themselves (installing, configuring, updating, deleting) under "插件", plus about. The entry list is in pages/mine/entries (the tablet's two column page pages/Settings uses the same).
import { effect, Scroll, View } from "nsh";
import { nav } from "../nav";
import { watchDownloads } from "../store/downloads";
import { GUTTER_X, IconTile, ListItem, ListSection, Separator, TabBarSpacer } from "../ui";
import { CONTENT, featureGroup, type MineGroup, otherGroups } from "./mine/entries";

export function Mine(props: { active?: boolean } = {}) {
  // Poll downloads only while the Mine tab is active (never in the background while hidden).
  effect(() => {
    if (props.active === false) return;
    return watchDownloads();
  });
  return (
    <Scroll class="flex-1" scrollbar={false}>
      <View class={`gap-6 pt-3 ${GUTTER_X}`}>
        <Group group={CONTENT} />
        <Group group={featureGroup()} />
        <Each of={otherGroups()} key={(g) => g.id}>
          {(group) => <Group group={group()} />}
        </Each>
      </View>
      <TabBarSpacer />
    </Scroll>
  );
}

/** A group of entries: a grouped list where a tap opens the matching page. */
function Group(props: { group: MineGroup }) {
  return (
    <ListSection title={props.group.title()}>
      <Each of={props.group.entries} key={(e) => e.route.name}>
        {(entry, index) => (
          <View>
            <If when={index() > 0}>
              <Separator inset />
            </If>
            <ListItem
              title={entry().title()}
              subtitle={entry().caption()}
              leading={<IconTile icon={entry().icon} color={entry().color} />}
              onPress={() => nav.push(entry().route)}
            />
          </View>
        )}
      </Each>
    </ListSection>
  );
}
