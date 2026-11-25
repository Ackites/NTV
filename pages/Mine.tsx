import { Scroll, View } from "nsh";
import { nav } from "../nav";
import { allFavorites } from "../store/favorites";
import { allHistory } from "../store/history";
import { primaryExtension } from "../store/library";
import { allSources } from "../store/sources";
import { IconTile, LargeTitle, ListItem, ListSection, Separator, TabBarSpacer } from "../ui";

export function Mine() {
  return (
    <Scroll class="flex-1">
      <LargeTitle title="我的" class="pt-2" />
      <View class="gap-6 px-4 pt-2">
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
            title="资料来源"
            subtitle={primaryExtension().manifest.name}
            leading={<IconTile icon="film" color="indigo" />}
            onPress={() => nav.push({ name: "extensions" })}
          />
          <Separator inset />
          <ListItem
            title="资源站管理"
            subtitle={`已添加 ${allSources().length} 个`}
            leading={<IconTile icon="server" color="green" />}
            onPress={() => nav.push({ name: "sources" })}
          />
        </ListSection>
        <ListSection title="开发">
          <ListItem
            title="组件展示"
            leading={<IconTile icon="grid" color="purple" />}
            onPress={() => nav.push({ name: "gallery" })}
          />
        </ListSection>
        <TabBarSpacer />
      </View>
    </Scroll>
  );
}
