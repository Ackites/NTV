import { mount, View } from "nsh";
import { NavStack } from "nsh/base";
import { nav } from "./nav";
import { Detail } from "./pages/Detail";
import { Favorites } from "./pages/Favorites";
import { History } from "./pages/History";
import { Main } from "./pages/Main";
import { Player } from "./pages/Player";
import { SourceAdd } from "./pages/SourceAdd";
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
            case "history":
              return <History />;
            case "favorites":
              return <Favorites />;
            case "gallery":
              return <UiGallery />;
            case "detail":
              return <Detail api={route.api} id={route.id} title={route.title} />;
            case "player":
              return (
                <Player
                  api={route.api}
                  id={route.id}
                  title={route.title}
                  pic={route.pic}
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
