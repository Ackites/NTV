// The entries of "我的": the phone's "我的" tab (pages/Mine, a grouped list) and the tablet's two column page (pages/Settings, its left column) share one list, drawn differently.
// Each entry is a route (the column's first page on a tablet), a name, an icon and a one line caption (a count, the plugin in use).
import { appInfo } from "nsh";
import { downloadCaption } from "../../lib/download-label";
import type { PaneRoute } from "../../nav";
import { primaryCatalog } from "../../store/catalog";
import { allDownloads } from "../../store/downloads";
import { allFavorites } from "../../store/favorites";
import { allHistory } from "../../store/history";
import { activeInstances, allInstances } from "../../store/instances";
import { allPlugins } from "../../store/plugins";
import { activeResolvers, orderedResolvers } from "../../store/resolvers";
import { activeTheme } from "../../store/theme";
import type { IconName, TileColor } from "../../ui";
import { versionLabel } from "../About";

export interface MineEntry {
  route: PaneRoute;
  title: string;
  icon: IconName;
  color: TileColor;
  /** The caption: a count or the plugin in use; undefined with nothing to say (subscribed where read). */
  caption: () => string | undefined;
}

export interface MineGroup {
  title: string;
  entries: MineEntry[];
}

/** "N 部", or "暂无" without a single one. */
const countCaption = (n: number) => (n > 0 ? `${n} 部` : "暂无");

/** "已启用 N 个 / 共 M 个", or "暂无" without a single one. */
const enabledCaption = (enabled: number, total: number) =>
  total === 0 ? "暂无" : enabled === total ? `${total} 个` : `已启用 ${enabled} 个 · 共 ${total} 个`;

/** Content: the playback history, the favorites and the downloads. */
export const CONTENT: MineGroup = {
  title: "内容",
  entries: [
    { route: { name: "history" }, title: "播放历史", icon: "history", color: "blue", caption: () => countCaption(allHistory().length) },
    { route: { name: "favorites" }, title: "收藏", icon: "star", color: "orange", caption: () => countCaption(allFavorites().length) },
    { route: { name: "downloads" }, title: "下载", icon: "download", color: "teal", caption: () => downloadCaption(allDownloads()) },
  ],
};

/**
 * Capabilities: choosing and managing each capability the plugins provide plus the plugins themselves (subscribed where read). Web resolving is an advanced capability left out while no such plugin is installed,
 * since an ordinary user only touches the home source, the playback sources and the theme.
 */
export const featureGroup = (): MineGroup => ({
  title: "功能",
  entries: [
    { route: { name: "catalogs" }, title: "首页来源", icon: "film", color: "indigo", caption: () => primaryCatalog().manifest.name },
    {
      route: { name: "sources" },
      title: "播放源",
      icon: "server",
      color: "green",
      caption: () => enabledCaption(activeInstances().length, allInstances().length),
    },
    ...(orderedResolvers().length > 0 ? [RESOLVERS] : []),
    { route: { name: "themes" }, title: "主题", icon: "sparkles", color: "purple", caption: () => activeTheme()?.manifest.name ?? "默认" },
    { route: { name: "plugins" }, title: "插件", icon: "grid", color: "blue", caption: () => `${allPlugins().length} 个` },
  ],
});

const RESOLVERS: MineEntry = {
  route: { name: "resolvers" },
  title: "网页解析",
  icon: "bolt",
  color: "orange",
  caption: () => enabledCaption(activeResolvers().length, orderedResolvers().length),
};

/** Other: about, plus the component gallery in a development build (nsh run / dev / test) which a release does not have. */
export function otherGroups(): MineGroup[] {
  const groups: MineGroup[] = [
    { title: "其他", entries: [{ route: { name: "about" }, title: "关于", icon: "info", color: "gray", caption: () => versionLabel() || undefined }] },
  ];
  if (appInfo().development) {
    groups.push({ title: "开发", entries: [{ route: { name: "gallery" }, title: "组件展示", icon: "grid", color: "purple", caption: () => undefined }] });
  }
  return groups;
}
