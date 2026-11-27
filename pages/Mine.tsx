import { appInfo, cleanup, Scroll, View } from "nsh";
import { nav } from "../nav";
import { primaryCatalog } from "../store/catalog";
import { allDownloads, watchDownloads } from "../store/downloads";
import { allFavorites } from "../store/favorites";
import { allHistory } from "../store/history";
import { activeInstances, allInstances } from "../store/instances";
import { allPlugins } from "../store/plugins";
import { activeResolvers, orderedResolvers } from "../store/resolvers";
import { activeTheme } from "../store/theme";
import { versionLabel } from "./About";
import { IconTile, ListItem, ListSection, Separator, TabBarSpacer } from "../ui";

/** "已启用 N 个 / 共 M 个", or "暂无" without a single one. */
const enabledCaption = (enabled: number, total: number) =>
  total === 0 ? "暂无" : enabled === total ? `${total} 个` : `已启用 ${enabled} 个 · 共 ${total} 个`;

export function Mine() {
  cleanup(watchDownloads());
  const downloadCaption = () => {
    const all = allDownloads();
    if (all.length === 0) return "暂无";
    const active = all.filter((d) => d.state === "downloading" || d.state === "queued").length;
    const done = all.filter((d) => d.state === "done").length;
    return active > 0 ? `${done} 集 · 下载中 ${active}` : `${done} 集`;
  };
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
            title="下载"
            subtitle={downloadCaption()}
            leading={<IconTile icon="download" color="teal" />}
            onPress={() => nav.push({ name: "downloads" })}
          />
        </ListSection>
        <ListSection title="功能">
          <ListItem
            title="首页来源"
            subtitle={primaryCatalog().manifest.name}
            leading={<IconTile icon="film" color="indigo" />}
            onPress={() => nav.push({ name: "catalogs" })}
          />
          <Separator inset />
          <ListItem
            title="播放源"
            subtitle={enabledCaption(activeInstances().length, allInstances().length)}
            leading={<IconTile icon="server" color="green" />}
            onPress={() => nav.push({ name: "sources" })}
          />
          <Separator inset />
          <ListItem
            title="地址解析"
            subtitle={enabledCaption(activeResolvers().length, orderedResolvers().length)}
            leading={<IconTile icon="bolt" color="orange" />}
            onPress={() => nav.push({ name: "resolvers" })}
          />
          <Separator inset />
          <ListItem
            title="主题"
            subtitle={activeTheme()?.manifest.name ?? "默认"}
            leading={<IconTile icon="sparkles" color="purple" />}
            onPress={() => nav.push({ name: "themes" })}
          />
          <Separator inset />
          <ListItem
            title="插件"
            subtitle={`${allPlugins().length} 个`}
            leading={<IconTile icon="grid" color="blue" />}
            onPress={() => nav.push({ name: "plugins" })}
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
