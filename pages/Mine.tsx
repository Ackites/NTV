import { appInfo, Scroll, View } from "nsh";
import { nav } from "../nav";
import { allFavorites } from "../store/favorites";
import { allHistory } from "../store/history";
import { primaryCatalog } from "../store/catalog";
import { allInstances } from "../store/instances";
import { versionLabel } from "./About";
import { IconTile, ListItem, ListSection, Separator, TabBarSpacer } from "../ui";

export function Mine() {
  return (
    <Scroll class="flex-1" scrollbar={false}>
      <View class="gap-6 px-4 pt-3">
        <ListSection title="内容">
          <ListItem
            title="播放历史"
            subtitle={allHistory().length > 0 ? `${allHistory().length} 部` : "暂无"}
            leading={<IconTile icon="history" color="blue" />}
            onPress={() => nav.push({ name: "history" })}
          />
          <Separator inset />
          <ListItem
            title="收藏"
            subtitle={allFavorites().length > 0 ? `${allFavorites().length} 部` : "暂无"}
            leading={<IconTile icon="star" color="orange" />}
            onPress={() => nav.push({ name: "favorites" })}
          />
          <Separator inset />
          <ListItem
            title="插件"
            subtitle={`首页来源：${primaryCatalog().manifest.name}`}
            leading={<IconTile icon="film" color="indigo" />}
            onPress={() => nav.push({ name: "plugins" })}
          />
          <Separator inset />
          <ListItem
            title="播放源"
            subtitle={`已添加 ${allInstances().length} 个`}
            leading={<IconTile icon="server" color="green" />}
            onPress={() => nav.push({ name: "sources" })}
          />
        </ListSection>
        <ListSection title="其他">
          <ListItem
            title="关于"
            subtitle={versionLabel() || undefined}
            leading={<IconTile icon="info" color="gray" />}
            onPress={() => nav.push({ name: "about" })}
          />
        </ListSection>
        <If when={appInfo().development}>
          <ListSection title="开发">
            <ListItem
              title="组件展示"
              leading={<IconTile icon="grid" color="purple" />}
              onPress={() => nav.push({ name: "gallery" })}
            />
          </ListSection>
        </If>
        <TabBarSpacer />
      </View>
    </Scroll>
  );
}
