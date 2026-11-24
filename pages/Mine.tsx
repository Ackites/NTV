import { Scroll, View } from "nsh";
import { nav } from "../nav";
import { allSources } from "../store/sources";
import { Icon, ListItem, ListSection } from "../ui";

export function Mine() {
  return (
    <Scroll class="flex-1">
      <View class="gap-6 p-4">
        <ListSection title="内容">
          <ListItem
            title="资源站管理"
            subtitle={`已添加 ${allSources().length} 个`}
            leading={<Icon name="server" tone="muted" />}
            onPress={() => nav.push({ name: "sources" })}
          />
        </ListSection>
        <ListSection title="开发">
          <ListItem
            title="组件展示"
            leading={<Icon name="grid" tone="muted" />}
            onPress={() => nav.push({ name: "gallery" })}
          />
        </ListSection>
      </View>
    </Scroll>
  );
}
