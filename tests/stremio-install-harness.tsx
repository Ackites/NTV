// Standalone headless test harness mounting Wave 2b-1 Stremio & Torrent screens on rootStack
// so tests/stremio-install.test.tsx exercises the real UI tree before Wave 3 wires pages/routes.tsx.
import { mount, signal, Storage, View } from "nsh";
import { NavStack } from "nsh/base";
import { type Route, rootStack } from "../nav";
import { StremioAddonCatalog } from "../pages/StremioAddonCatalog";
import { StremioAddonDetail } from "../pages/StremioAddonDetail";
import { StremioAddons } from "../pages/StremioAddons";
import { StremioConfigureWeb } from "../pages/StremioConfigureWeb";
import { StremioInstall } from "../pages/StremioInstall";
import { TorrentSettings } from "../pages/TorrentSettings";
import { followLanguage } from "../store/language";
import { ToastHost } from "../ui";

/** Storage key carrying the JSON-serialized initial Route for headless screen tests. */
export const TEST_ROUTE_KEY = "__ntv_stremio_test_route";

function renderTestRoute(route: Route) {
  switch (route.name) {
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
    default:
      return <StremioAddons />;
  }
}

function StremioInstallTestHarness() {
  followLanguage();
  const ready = signal(false);
  void Storage.getItem(TEST_ROUTE_KEY)
    .then((raw) => {
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Route | Route[];
          rootStack.setRoutes(Array.isArray(parsed) ? parsed : [parsed]);
          return;
        } catch {
          // Fall back to default route below.
        }
      }
      rootStack.setRoutes([{ name: "stremio-addons" }]);
    })
    .finally(() => ready.set(true));

  return (
    <View class="flex-1 bg-background">
      <If when={ready()}>
        <NavStack state={rootStack} class="flex-1">
          {(route) => renderTestRoute(route)}
        </NavStack>
      </If>
      <ToastHost />
    </View>
  );
}

mount(StremioInstallTestHarness);
