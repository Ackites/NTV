import { mount, View } from "nsh";
import { NavStack } from "nsh/base";
import { nav } from "./nav";
import { ExtensionAdd } from "./pages/ExtensionAdd";
import { ExtensionDetail } from "./pages/ExtensionDetail";
import { Extensions } from "./pages/Extensions";
import { Favorites } from "./pages/Favorites";
import { History } from "./pages/History";
import { Main } from "./pages/Main";
import { Match } from "./pages/Match";
import { MediaDetail } from "./pages/MediaDetail";
import { MediaList } from "./pages/MediaList";
import { Player } from "./pages/Player";
import { SourceAdd } from "./pages/SourceAdd";
import { SourceEdit } from "./pages/SourceEdit";
import { Sources } from "./pages/Sources";
import { UiGallery } from "./pages/UiGallery";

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
              return <SourceAdd />;
            case "source-edit":
              return <SourceEdit id={route.id} />;
            case "history":
              return <History />;
            case "favorites":
              return <Favorites />;
            case "gallery":
              return <UiGallery />;
            case "extensions":
              return <Extensions />;
            case "extension":
              return <ExtensionDetail id={route.id} />;
            case "extension-add":
              return <ExtensionAdd />;
            case "media-list":
              return <MediaList ext={route.ext} listId={route.listId} title={route.title} />;
            case "media":
              return (
                <MediaDetail ext={route.ext} id={route.id} title={route.title} poster={route.poster} backdrop={route.backdrop} />
              );
            case "match":
              return <Match ext={route.ext} id={route.id} title={route.title} year={route.year} />;
            case "player":
              return (
                <Player
                  media={route.media}
                  api={route.api}
                  vodId={route.vodId}
                  lines={route.lines}
                  line={route.line}
                  episode={route.episode}
                  start={route.start}
                />
              );
          }
        }}
      </NavStack>
    </View>
  );
}

mount(App);
