import { mount, View } from "nsh";
import { NavStack } from "nsh/base";
import { nav } from "./nav";
import { About } from "./pages/About";
import { DownloadDetail } from "./pages/DownloadDetail";
import { Downloads } from "./pages/Downloads";
import { Favorites } from "./pages/Favorites";
import { History } from "./pages/History";
import { Main } from "./pages/Main";
import { Match } from "./pages/Match";
import { MediaDetail } from "./pages/MediaDetail";
import { MediaList } from "./pages/MediaList";
import { Player } from "./pages/Player";
import { PluginAdd } from "./pages/PluginAdd";
import { PluginDetail } from "./pages/PluginDetail";
import { PluginIndexPage } from "./pages/PluginIndex";
import { Plugins } from "./pages/Plugins";
import { Catalogs } from "./pages/Catalogs";
import { Resolvers } from "./pages/Resolvers";
import { Themes } from "./pages/Themes";
import { SourceAdd } from "./pages/SourceAdd";
import { SourceEdit } from "./pages/SourceEdit";
import { Sources } from "./pages/Sources";
import { UiGallery } from "./pages/UiGallery";
import { LaunchCover } from "./ui";

function App() {
  return (
    <View class="flex-1 bg-background">
      <NavStack state={nav} class="flex-1">
        {(route) => {
          switch (route.name) {
            case "main":
              return <Main />;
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
            case "gallery":
              return <UiGallery />;
            case "about":
              return <About />;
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
            case "media-list":
              return <MediaList catalog={route.catalog} listId={route.listId} title={route.title} />;
            case "media":
              return (
                <MediaDetail
                  catalog={route.catalog}
                  id={route.id}
                  title={route.title}
                  poster={route.poster}
                  backdrop={route.backdrop}
                  season={route.season}
                />
              );
            case "match":
              return <Match media={{ catalog: route.catalog, id: route.id, season: route.season }} target={route.target} />;
            case "player":
              return (
                <Player
                  media={route.media}
                  instance={route.instance}
                  itemId={route.itemId}
                  lines={route.lines}
                  line={route.line}
                  episode={route.episode}
                  start={route.start}
                />
              );
          }
        }}
      </NavStack>
      <LaunchCover />
    </View>
  );
}

mount(App);
