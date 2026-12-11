// Standalone headless test harness mounting TorrentSettings, TorrentOpen, and Player on rootStack
// so tests/torrent-open.test.tsx exercises the full magnet/.torrent inspection and playback flow
// before Wave 3 wires `pages/routes.tsx`.
import { mount, signal, Storage, View } from "nsh";
import { NavStack } from "nsh/base";
import { type Route, rootStack } from "../nav";
import { Player } from "../pages/Player";
import { TorrentOpen } from "../pages/TorrentOpen";
import { TorrentSettings } from "../pages/TorrentSettings";
import { followLanguage } from "../store/language";
import { ToastHost } from "../ui";

/** Storage key carrying the JSON-serialized initial Route (or Route stack) for headless tests. */
export const TORRENT_TEST_ROUTE_KEY = "__ntv_torrent_open_test_route";

function renderTestRoute(route: Route) {
  switch (route.name) {
    case "torrent-settings":
      return <TorrentSettings />;
    case "torrent-open":
      return <TorrentOpen uri={route.uri} filePath={route.filePath} title={route.title} />;
    case "player":
      return <Player {...route} />;
    default:
      return <TorrentOpen />;
  }
}

function TorrentOpenTestHarness() {
  followLanguage();
  const ready = signal(false);
  void Storage.getItem(TORRENT_TEST_ROUTE_KEY)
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
      rootStack.setRoutes([{ name: "torrent-open" }]);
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

mount(TorrentOpenTestHarness);
