import { mount, View } from "nsh";
import { NavStack } from "nsh/base";
import { nav } from "./nav";
import { Main } from "./pages/Main";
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
            case "gallery":
              return <UiGallery />;
          }
        }}
      </NavStack>
    </View>
  );
}

mount(App);
