// The entries of "我的": the phone's "我的" tab (pages/Mine, a grouped list) and the tablet's two column page (pages/Settings, its left column) share one list, drawn differently.
// Each entry is a route (the column's first page on a tablet), a name, an icon and a one line caption (a count, the plugin in use).
// Names and captions are functions, read while rendering, so they follow the language.
import { downloadCaption } from "../../lib/download-label";
import { t, tn } from "../../lib/i18n";
import type { PaneRoute } from "../../nav";
import { appUpdateToOffer } from "../../store/app-update";
import { canDownloadMedia } from "../../store/capabilities";
import { primaryCatalog } from "../../store/catalog";
import { allDownloads } from "../../store/downloads";
import { favoritesCount } from "../../store/favorites";
import { historyCount } from "../../store/history";
import { activeInstances, allInstances } from "../../store/instances";
import { languageChoice } from "../../store/language";
import { allPlugins } from "../../store/plugins";
import { activeResolvers, orderedResolvers } from "../../store/resolvers";
import { enabledStremioAddons, stremioAddons } from "../../store/stremio";
import { syncConfig, syncStatus } from "../../store/sync";
import { activeTheme } from "../../store/theme";
import { torrentSettings } from "../../store/torrent";
import type { IconName, TileColor } from "../../ui";
import { versionLabel } from "../About";
import { languageName } from "../Language";

export interface MineEntry {
  route: PaneRoute;
  title: () => string;
  icon: IconName;
  color: TileColor;
  /** The caption: a count or the plugin in use; undefined with nothing to say (subscribed where read). */
  caption: () => string | undefined;
}

interface MineGroup {
  /** Stable across languages, for keyed lists. */
  id: string;
  title: () => string;
  entries: MineEntry[];
}

/** The number of titles, or none without a single one. */
const countCaption = (n: number) => (n > 0 ? tn("mine.titles", n) : undefined);

/** How many are enabled out of how many, the plain count when all are, or none without a single one. */
const enabledCaption = (enabled: number, total: number) =>
  total === 0 ? undefined : enabled === total ? t("common.count", { count: total }) : t("mine.enabled", { enabled, total });

/** Content: playback history, favorites, and offline downloads (when supported by the platform). */
const contentGroup = (): MineGroup => ({
  id: "content",
  title: () => t("mine.group.content"),
  entries: [
    { route: { name: "history" }, title: () => t("mine.history"), icon: "history", color: "blue", caption: () => countCaption(historyCount()) },
    { route: { name: "favorites" }, title: () => t("mine.favorites"), icon: "star", color: "orange", caption: () => countCaption(favoritesCount()) },
    ...(canDownloadMedia()
      ? [{ route: { name: "downloads" } as PaneRoute, title: () => t("mine.downloads"), icon: "download" as IconName, color: "teal" as TileColor, caption: () => (allDownloads().length ? downloadCaption(allDownloads()) : undefined) }]
      : []),
  ],
});

/**
 * Capabilities: choosing and managing each capability the plugins provide plus the plugins themselves (subscribed where read). Web resolving is an advanced capability left out while no such plugin is installed,
 * since an ordinary user only touches the home source, the playback sources and the theme.
 */
const featureGroup = (): MineGroup => ({
  id: "features",
  title: () => t("mine.group.features"),
  entries: [
    { route: { name: "catalogs" }, title: () => t("mine.catalogs"), icon: "film", color: "indigo", caption: () => primaryCatalog().manifest.name },
    {
      route: { name: "sources" },
      title: () => t("mine.sources"),
      icon: "server",
      color: "green",
      caption: () => enabledCaption(activeInstances().length, allInstances().length),
    },
    ...(orderedResolvers().length > 0 ? [RESOLVERS] : []),
    {
      route: { name: "themes" },
      title: () => t("mine.themes"),
      icon: "sparkles",
      color: "purple",
      caption: () => activeTheme()?.manifest.name ?? t("mine.theme.default"),
    },
    { route: { name: "plugins" }, title: () => t("mine.plugins"), icon: "grid", color: "blue", caption: () => t("common.count", { count: allPlugins().length }) },
    {
      route: { name: "stremio-addons" },
      title: () => t("stremio.addons"),
      icon: "tv",
      color: "pink",
      caption: () => enabledCaption(enabledStremioAddons().length, stremioAddons().length),
    },
    {
      route: { name: "torrent-settings" },
      title: () => t("torrent.title"),
      icon: "rocket",
      color: "teal",
      caption: () => (torrentSettings().mode === "external" ? t("torrent.modeExternal") : t("torrent.modeEmbedded")),
    },
  ],
});

const RESOLVERS: MineEntry = {
  route: { name: "resolvers" },
  title: () => t("mine.resolvers"),
  icon: "bolt",
  color: "orange",
  caption: () => enabledCaption(activeResolvers().length, orderedResolvers().length),
};

/** About's caption: a newer release found by the start-up check (until skipped), otherwise this build's version. */
function aboutCaption(): string | undefined {
  const update = appUpdateToOffer();
  return update ? t("update.available", { version: update.version }) : versionLabel() || undefined;
}

/** Backup & Sync's caption: active sync status when configured, otherwise empty. */
function backupCaption(): string | undefined {
  if (syncStatus() === "syncing") return t("backup.syncing");
  const cfg = syncConfig();
  if (!cfg.enabled) return undefined;
  return cfg.lastSyncAt !== null ? t("backup.synced") : t("backup.webdavSync");
}

/** Other (phone/tablet "我的"): direct link opener, backup & sync, language, and about at the end. */
const OTHERS: MineGroup = {
  id: "others",
  title: () => t("mine.group.others"),
  entries: [
    { route: { name: "torrent-open" }, title: () => t("torrent.openLink"), icon: "play", color: "indigo", caption: () => undefined },
    { route: { name: "backup-sync" }, title: () => t("backup.title"), icon: "refresh", color: "indigo", caption: backupCaption },
    { route: { name: "language" }, title: () => t("mine.language"), icon: "globe", color: "blue", caption: () => languageName(languageChoice()) },
    { route: { name: "about" }, title: () => t("mine.about"), icon: "info", color: "gray", caption: aboutCaption },
  ],
};

/** Other (desktop Settings hub): excludes `torrent-open`, which lives in the main desktop browse sidebar. */
const DESKTOP_SETTINGS_OTHERS: MineGroup = {
  id: "others",
  title: () => t("mine.group.others"),
  entries: OTHERS.entries.filter((entry) => entry.route.name !== "torrent-open"),
};

export const mineGroups = (): MineGroup[] => [contentGroup(), featureGroup(), OTHERS];

/** Grouped categories displayed in the desktop two-column Settings hub. */
export const desktopSettingsGroups = (): MineGroup[] => [featureGroup(), DESKTOP_SETTINGS_OTHERS];
