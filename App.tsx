// The app shell: the root view and the root navigation stack (the route to page mapping is in pages/routes) holding no page logic, with the launch cover on top (leaving once the first screen is ready).
import { mount, View } from "nsh";
import { NavStack } from "nsh/base";
import { rootStack } from "./nav";
import { renderRoute } from "./pages/routes";
import { LaunchCover } from "./ui";

function App() {
  return (
    <View class="flex-1 bg-background">
      <NavStack state={rootStack} class="flex-1">
        {(route) => renderRoute(route)}
      </NavStack>
      <LaunchCover />
    </View>
  );
}

mount(App);
