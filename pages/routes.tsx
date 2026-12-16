// The route to page mapping, shared by the root navigation stack and a tablet's "我的" column (which only ever receives nav.ts's PaneRoute). It only picks a page by route and holds no page logic.
import type { JSX } from "nsh";
import type { Route } from "../nav";
import { About } from "./About";
import { AppUpdate } from "./AppUpdate";
import { BackupSync } from "./BackupSync";
import { CatalogBrowse } from "./CatalogBrowse";
import { Catalogs } from "./Catalogs";
import { DownloadDetail } from "./DownloadDetail";
import { Downloads } from "./Downloads";
import { Favorites } from "./Favorites";
import { History } from "./History";
import { Library } from "./Library";
import { LibraryFolders } from "./LibraryFolders";
import { LibraryMatch } from "./LibraryMatch";
import { Language } from "./Language";
import { LibraryPick } from "./LibraryPick";
import { LicenseDetail, Licenses } from "./Licenses";
import { isTv } from "../ui";
import { DesktopHomePage, Main, TvHomePage, TvSearchPage } from "./Main";
import { DesktopSearchPage } from "./main/DesktopSearch";
import { Match } from "./Match";
import { MediaDetail } from "./MediaDetail";
import { MediaList } from "./MediaList";
import { Player } from "./Player";
import { PluginAdd } from "./PluginAdd";
import { PluginDetail } from "./PluginDetail";
import { PluginIndexPage } from "./PluginIndex";
import { Plugins } from "./Plugins";
import { Resolvers } from "./Resolvers";
import { Settings } from "./Settings";
import { SourceAdd } from "./SourceAdd";
import { SourceEdit } from "./SourceEdit";
import { Sources } from "./Sources";
import { StremioAddonCatalog } from "./StremioAddonCatalog";
import { StremioAddonDetail } from "./StremioAddonDetail";
import { StremioAddons } from "./StremioAddons";
import { StremioConfigureWeb } from "./StremioConfigureWeb";
import { StremioDiscover } from "./StremioDiscover";
import { StremioInstall } from "./StremioInstall";
import { Themes } from "./Themes";
import { TorrentOpen } from "./TorrentOpen";
import { TorrentSettings } from "./TorrentSettings";

export function renderRoute(route: Route): JSX.Element {
  switch (route.name) {
    case "main":
      return <Main render={renderRoute} />;
    case "home":
      return isTv() ? <TvHomePage /> : <DesktopHomePage />;
    case "search":
      return isTv() ? <TvSearchPage /> : <DesktopSearchPage />;
    case "settings":
      return <Settings render={renderRoute} />;
    case "sources":
      return <Sources />;
    case "source-add":
      return <SourceAdd plugin={route.plugin} />;
    case "source-edit":
      return <SourceEdit id={route.id} />;
    case "history":
      return <History />;
    case "favorites":
      return <Favorites />;
    case "downloads":
      return <Downloads />;
    case "download-detail":
      return <DownloadDetail catalog={route.catalog} id={route.id} season={route.season} />;
    case "language":
      return <Language />;
    case "about":
      return <About />;
    case "app-update":
      return <AppUpdate />;
    case "licenses":
      return <Licenses />;
    case "license":
      return <LicenseDetail index={route.index} />;
    case "catalogs":
      return <Catalogs />;
    case "themes":
      return <Themes />;
    case "resolvers":
      return <Resolvers />;
    case "plugins":
      return <Plugins />;
    case "plugin":
      return <PluginDetail id={route.id} />;
    case "plugin-add":
      return <PluginAdd />;
    case "plugin-index":
      return <PluginIndexPage url={route.url} />;
    case "stremio-addons":
      return <StremioAddons />;
    case "stremio-install":
      return <StremioInstall url={route.url} instanceId={route.instanceId} />;
    case "stremio-addon":
      return <StremioAddonDetail instanceId={route.instanceId} />;
    case "stremio-configure":
      return <StremioConfigureWeb url={route.url} instanceId={route.instanceId} title={route.title} />;
    case "stremio-addon-catalog":
      return (
        <StremioAddonCatalog
          instanceId={route.instanceId}
          type={route.type}
          catalogId={route.catalogId}
          title={route.title}
        />
      );
    case "torrent-settings":
      return <TorrentSettings />;
    case "torrent-open":
      return <TorrentOpen uri={route.uri} filePath={route.filePath} title={route.title} />;
    case "backup-sync":
      return <BackupSync />;
    case "stremio-discover":
      return (
        <StremioDiscover
          instanceId={route.instanceId}
          type={route.type}
          catalogId={route.catalogId}
          genre={route.genre}
          title={route.title}
        />
      );
    case "catalog-browse":
      return <CatalogBrowse catalog={route.catalog} title={route.title} />;
    case "media-list":
      return <MediaList catalog={route.catalog} listId={route.listId} title={route.title} />;
    case "media":
      return <MediaDetail {...route} />;
    case "library":
      return <Library />;
    case "library-folders":
      return <LibraryFolders />;
    case "library-pick":
      return <LibraryPick instance={route.instance} trail={route.trail ?? []} />;
    case "library-match":
      return <LibraryMatch title={route.title} entries={route.entries} />;
    case "match":
      return <Match media={route} target={route.target} />;
    case "player":
      return <Player {...route} />;
  }
}
