// The app shell: the root view and the root navigation stack (the route to page mapping is in pages/routes) holding no page logic, with the launch cover on top (leaving once the first screen is ready)
// and the language the user chose applied (store/language).
import { mount, View } from "nsh";
import { NavStack } from "nsh/base";
import { rootStack } from "./nav";
import { renderRoute } from "./pages/routes";
import { followLanguage } from "./store/language";
import { LaunchCover, LightboxHost, ToastHost } from "./ui";

function App() {
  followLanguage();
  return (
    <View class="flex-1 bg-background">
      <NavStack state={rootStack} class="flex-1">
        {(route) => renderRoute(route)}
      </NavStack>
      <LightboxHost />
      <ToastHost />
      <LaunchCover />
    </View>
  );
}

mount(App);
