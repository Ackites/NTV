// Dedicated headless NSH test harness for `pages/StremioDiscover.tsx` (and route assertions)
// before Wave 3 wires `stremio-discover` in `pages/routes.tsx`.
import { host, mount, Text, View } from "nsh";
import { NavStack } from "nsh/base";
import { rootStack } from "../nav";
import { StremioDiscover, type StremioDiscoverProps } from "../pages/StremioDiscover";
import { followLanguage } from "../store/language";
import { Page } from "../ui";

const initial = (host.params as StremioDiscoverProps | undefined) ?? {};
rootStack.setRoutes([{ name: "stremio-discover", ...initial }]);

function DiscoverHarness() {
  followLanguage();
  return (
    <View class="flex-1 bg-background">
      <NavStack state={rootStack} class="flex-1">
        {(route) => {
          if (route.name === "stremio-discover") return <StremioDiscover {...route} />;
          if (route.name === "media") {
            return (
              <Page title={route.title} onBack={() => rootStack.pop()}>
                <View class="gap-2 p-4">
                  <Text>{route.catalog}</Text>
                  <Text>{route.id}</Text>
                </View>
              </Page>
            );
          }
          return (
            <Page title={route.name} onBack={() => rootStack.pop()}>
              <View class="p-4">
                <Text>{route.name}</Text>
              </View>
            </Page>
          );
        }}
      </NavStack>
    </View>
  );
}

mount(DiscoverHarness);
