// The app shell: root view, root navigation stack (pages/routes), launch cover, language sync,
// Stremio `stremio://` & BitTorrent `magnet:`/`.torrent` deep-link handling (never silent install),
// startup torrent config sync, throttled WebDAV auto-sync, and background lifecycle pause guard
// for embedded `librqbit` streams.
import { cleanup, effect, lifecycle, mount, untracked, UrlScheme, View } from "nsh";
import { NavStack } from "nsh/base";
import { Application } from "nsh/desktop";
import { maybeAutoSync } from "./lib/backup";
import { isMagnetUri } from "./lib/direct-torrent";
import { isStremioDeepLink } from "./lib/stremio-match";
import { nav, paneStack, rootStack, type Route } from "./nav";
import { renderRoute } from "./pages/routes";
import { castStatus } from "./store/cast";
import { followLanguage } from "./store/language";
import { syncConfigLoaded } from "./store/sync";
import { activeTorrentHandle, applyTorrentConfig, pauseActiveTorrent, torrentSettingsLoaded } from "./store/torrent";
import { LaunchCover, LightboxHost, ToastHost } from "./ui";

const LAUNCH_DEDUPE_MS = 250;
const TORRENT_FILE_EXT_RE = /\.torrent$/i;

/** Reports whether a filesystem path points to a `.torrent` metadata file. */
function isTorrentFilePath(raw: string): boolean {
  return TORRENT_FILE_EXT_RE.test(raw.trim());
}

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

  // Trigger opportunistic WebDAV auto-sync once after persisted sync config hydrates.
  let startupAutoSyncChecked = false;
  effect(() => {
    if (!syncConfigLoaded() || startupAutoSyncChecked) return;
    startupAutoSyncChecked = true;
    void maybeAutoSync();
  });

  // Pause embedded `librqbit` transfers on app background unless actively playing or casting,
  // and run throttled WebDAV auto-sync when returning to the foreground.
  let prevLifecycle = untracked(lifecycle);
  effect(() => {
    const next = lifecycle();
    const enteredBackground = prevLifecycle !== "background" && next === "background";
    const becameActive = prevLifecycle !== "active" && next === "active";
    prevLifecycle = next;
    if (becameActive && untracked(syncConfigLoaded)) {
      void maybeAutoSync();
    }
    if (!enteredBackground) return;
    const handle = untracked(activeTorrentHandle);
    if (!handle || handle.mode !== "embedded") return;
    const onPlayerRoute = untracked(rootStack.routes).some((r) => r.name === "player");
    if (onPlayerRoute || isCastingActive()) return;
    void pauseActiveTorrent().catch((e) => {
      console.warn("ntv.torrent: background pause failed", e);
    });
  });

  // Route `stremio://` (never auto-install) and `magnet:` launch/live deep links.
  let seenOpenEvent = false;
  let consumedLaunchUrl: string | null = null;
  let dedupeTimer: ReturnType<typeof setTimeout> | undefined;

  const openDeepLink = (raw: string | null | undefined) => {
    const url = raw?.trim() ?? "";
    if (isStremioDeepLink(url)) {
      const top = currentTopRoute();
      if (top?.name === "stremio-install" && top.url === url) return;
      nav.push({ name: "stremio-install", url });
      return;
    }
    if (isMagnetUri(url)) {
      const top = currentTopRoute();
      if (top?.name === "torrent-open" && top.uri === url) return;
      nav.push({ name: "torrent-open", uri: url });
    }
  };

  const openTorrentFile = (rawPath: string | null | undefined) => {
    const filePath = rawPath?.trim() ?? "";
    if (!isTorrentFilePath(filePath)) return;
    const top = currentTopRoute();
    if (top?.name === "torrent-open" && top.filePath === filePath) return;
    nav.push({ name: "torrent-open", filePath });
  };

  const unsubScheme = UrlScheme.on("open", ({ url }) => {
    seenOpenEvent = true;
    const trimmed = url.trim();
    if (consumedLaunchUrl !== null && trimmed === consumedLaunchUrl) {
      consumedLaunchUrl = null;
      return;
    }
    consumedLaunchUrl = null;
    openDeepLink(trimmed);
  });

  const launchUrl = UrlScheme.url();
  if (!seenOpenEvent && launchUrl) {
    const trimmed = launchUrl.trim();
    if (isStremioDeepLink(trimmed) || isMagnetUri(trimmed)) {
      consumedLaunchUrl = trimmed;
      dedupeTimer = setTimeout(() => {
        consumedLaunchUrl = null;
        dedupeTimer = undefined;
      }, LAUNCH_DEDUPE_MS);
      openDeepLink(trimmed);
    }
  }

  // Route `.torrent` files opened or shared from the OS into `TorrentOpen`.
  let unsubOpenFiles: (() => void) | undefined;
  try {
    if (typeof Application?.on === "function") {
      const unsub = Application.on("openFiles", ({ paths }) => {
        if (!Array.isArray(paths)) return;
        for (const raw of paths) {
          if (typeof raw === "string" && isTorrentFilePath(raw)) {
            openTorrentFile(raw);
            return;
          }
        }
      });
      if (typeof unsub === "function") unsubOpenFiles = unsub;
    }
  } catch (e) {
    console.warn("ntv.app: openFiles listener unavailable", e);
  }

  cleanup(() => {
    unsubScheme();
    unsubOpenFiles?.();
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
