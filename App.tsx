// The app shell: root view, root navigation stack (pages/routes), launch cover, language sync,
// Stremio `stremio://` deep-link handling (always routing to install preview, never silent install),
// startup torrent config sync, and background lifecycle pause guard for embedded `librqbit` streams.
import { cleanup, effect, lifecycle, mount, untracked, UrlScheme, View } from "nsh";
import { NavStack } from "nsh/base";
import { isStremioDeepLink } from "./lib/stremio-match";
import { nav, paneStack, rootStack, type Route } from "./nav";
import { renderRoute } from "./pages/routes";
import { castStatus } from "./store/cast";
import { followLanguage } from "./store/language";
import { activeTorrentHandle, applyTorrentConfig, pauseActiveTorrent, torrentSettingsLoaded } from "./store/torrent";
import { LaunchCover, LightboxHost, ToastHost } from "./ui";

const LAUNCH_DEDUPE_MS = 250;

/** Returns the topmost visible route across the root stack and tablet Settings pane stack. */
function currentTopRoute(): Route | undefined {
  const root = untracked(rootStack.routes);
  const top = root[root.length - 1];
  if (top?.name === "settings") {
    const pane = untracked(paneStack.routes);
    return pane[pane.length - 1] ?? top;
  }
  return top;
}

/** Reports whether DLNA casting currently holds an active TV session. */
function isCastingActive(): boolean {
  const state = untracked(castStatus).state;
  return state === "connecting" || state === "loading" || state === "playing" || state === "paused";
}

function App() {
  followLanguage();

  // Push hydrated torrent settings into native `ntv-torrent` once on startup without starting P2P threads.
  let torrentConfigured = false;
  effect(() => {
    if (!torrentSettingsLoaded() || torrentConfigured) return;
    torrentConfigured = true;
    void applyTorrentConfig().catch((e) => {
      console.warn("ntv.torrent: startup configure failed", e);
    });
  });

  // Pause embedded `librqbit` transfers on app background unless actively playing or casting.
  let prevLifecycle = untracked(lifecycle);
  effect(() => {
    const next = lifecycle();
    const enteredBackground = prevLifecycle !== "background" && next === "background";
    prevLifecycle = next;
    if (!enteredBackground) return;
    const handle = untracked(activeTorrentHandle);
    if (!handle || handle.mode !== "embedded") return;
    const onPlayerRoute = untracked(rootStack.routes).some((r) => r.name === "player");
    if (onPlayerRoute || isCastingActive()) return;
    void pauseActiveTorrent().catch((e) => {
      console.warn("ntv.torrent: background pause failed", e);
    });
  });

  // Route `stremio://` launch and live deep links to the StremioInstall preview (never auto-install).
  let seenOpenEvent = false;
  let consumedLaunchUrl: string | null = null;
  let dedupeTimer: ReturnType<typeof setTimeout> | undefined;

  const openStremioDeepLink = (raw: string | null | undefined) => {
    const url = raw?.trim() ?? "";
    if (!isStremioDeepLink(url)) return;
    const top = currentTopRoute();
    if (top?.name === "stremio-install" && top.url === url) return;
    nav.push({ name: "stremio-install", url });
  };

  const unsubScheme = UrlScheme.on("open", ({ url }) => {
    seenOpenEvent = true;
    const trimmed = url.trim();
    if (consumedLaunchUrl !== null && trimmed === consumedLaunchUrl) {
      consumedLaunchUrl = null;
      return;
    }
    consumedLaunchUrl = null;
    openStremioDeepLink(trimmed);
  });

  const launchUrl = UrlScheme.url();
  if (!seenOpenEvent && launchUrl) {
    const trimmed = launchUrl.trim();
    if (isStremioDeepLink(trimmed)) {
      consumedLaunchUrl = trimmed;
      dedupeTimer = setTimeout(() => {
        consumedLaunchUrl = null;
        dedupeTimer = undefined;
      }, LAUNCH_DEDUPE_MS);
      openStremioDeepLink(trimmed);
    }
  }

  cleanup(() => {
    unsubScheme();
    if (dedupeTimer !== undefined) {
      clearTimeout(dedupeTimer);
      dedupeTimer = undefined;
    }
  });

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
