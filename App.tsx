// The app shell: main desktop `<Window>`, root navigation stack (`pages/routes`), launch cover,
// language sync, deep links (`stremio://`, `magnet:`), OS file opening & `secondInstance` forwarding,
// startup torrent config sync, throttled WebDAV auto-sync, mobile-only background torrent pause guard,
// and native background-writer flush on quit / window close.
import { appInfo, batch, cleanup, effect, lifecycle, mount, signal, Text, untracked, UrlScheme, View } from "nsh";
import { NavStack } from "nsh/base";
import { Application, Window } from "nsh/desktop";
import { maybeAutoSync } from "./lib/backup";
import { t } from "./lib/i18n";
import { flushPendingNativeWrites } from "./lib/native-flush";
import { buildLocalMediaPlayRoute, classifyExternalArg, type ExternalTarget } from "./lib/open-external";
import {
  canDesktopGoBack,
  desktopRoot,
  nav,
  paneStack,
  resetNavigationForFormFactor,
  rootStack,
  type Route,
  settingsStack,
} from "./nav";
import { renderRoute } from "./pages/routes";
import { castStatus } from "./store/cast";
import { followLanguage } from "./store/language";
import { syncConfigLoaded } from "./store/sync";
import { activeTorrentHandle, applyTorrentConfig, pauseActiveTorrent, torrentSettingsLoaded } from "./store/torrent";
import {
  ConfirmDialogHost,
  DESKTOP_TITLE_BAR_HEIGHT,
  FORM,
  formFactor,
  type FormFactor,
  Icon,
  isTv,
  LaunchCover,
  LightboxHost,
  ToastHost,
} from "./ui";

const LAUNCH_DEDUPE_MS = 250;

/** Returns the topmost visible route across the root stack, pane stack, and desktop/TV settings stack. */
function currentTopRoute(): Route | undefined {
  const root = untracked(rootStack.routes);
  const top = root[root.length - 1];
  if ((FORM === "desktop" || untracked(isTv)) && top?.name === "main") {
    const pane = untracked(paneStack.routes);
    if (pane.length > 1) return pane[pane.length - 1];
    const rootName = untracked(desktopRoot);
    if (rootName === "settings") {
      const settings = untracked(settingsStack.routes);
      return settings[settings.length - 1] ?? { name: "settings" };
    }
    return { name: rootName } as Route;
  }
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

/** Brings the main desktop window to the foreground when available. */
function focusMainWindow() {
  try {
    Window.get("main")?.focus();
  } catch {
    // Window APIs are no-ops off desktops.
  }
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

  // Pause embedded `librqbit` transfers on mobile background unless actively playing or casting;
  // desktop keeps torrents running when minimized, while still running throttled WebDAV auto-sync on resume.
  let prevLifecycle = untracked(lifecycle);
  effect(() => {
    const next = lifecycle();
    const enteredBackground = prevLifecycle !== "background" && next === "background";
    const becameActive = prevLifecycle !== "active" && next === "active";
    prevLifecycle = next;
    if (becameActive && untracked(syncConfigLoaded)) {
      void maybeAutoSync();
    }
    if (!enteredBackground || FORM === "desktop") return;
    const handle = untracked(activeTorrentHandle);
    if (!handle || handle.mode !== "embedded") return;
    const onPlayerRoute = untracked(rootStack.routes).some((r) => r.name === "player");
    if (onPlayerRoute || isCastingActive()) return;
    void pauseActiveTorrent().catch((e) => {
      console.warn("ntv.torrent: background pause failed", e);
    });
  });

  // Route `stremio://` (never auto-install), `magnet:`, `.torrent` files, and local video files.
  let seenOpenEvent = false;
  let consumedLaunchUrl: string | null = null;
  let dedupeTimer: ReturnType<typeof setTimeout> | undefined;

  const openExternalTarget = (target: ExternalTarget | null) => {
    if (!target) return;
    const top = currentTopRoute();
    switch (target.kind) {
      case "stremio":
        if (top?.name === "stremio-install" && top.url === target.url) return;
        nav.push({ name: "stremio-install", url: target.url });
        return;
      case "magnet":
        if (top?.name === "torrent-open" && top.uri === target.uri) return;
        nav.push({ name: "torrent-open", uri: target.uri });
        return;
      case "torrent":
        if (top?.name === "torrent-open" && top.filePath === target.filePath) return;
        nav.push({ name: "torrent-open", filePath: target.filePath });
        return;
      case "media": {
        const route = buildLocalMediaPlayRoute(target.filePath);
        if (top?.name === "player" && top.itemId === route.itemId) return;
        nav.push(route);
        return;
      }
    }
  };

  const unsubScheme = UrlScheme.on("open", ({ url }) => {
    seenOpenEvent = true;
    const trimmed = url.trim();
    if (consumedLaunchUrl !== null && trimmed === consumedLaunchUrl) {
      consumedLaunchUrl = null;
      return;
    }
    consumedLaunchUrl = null;
    const target = classifyExternalArg(trimmed);
    if (target && (target.kind === "stremio" || target.kind === "magnet")) {
      openExternalTarget(target);
    }
  });

  const launchUrl = UrlScheme.url();
  if (!seenOpenEvent && launchUrl) {
    const trimmed = launchUrl.trim();
    const target = classifyExternalArg(trimmed);
    if (target && (target.kind === "stremio" || target.kind === "magnet")) {
      consumedLaunchUrl = trimmed;
      dedupeTimer = setTimeout(() => {
        consumedLaunchUrl = null;
        dedupeTimer = undefined;
      }, LAUNCH_DEDUPE_MS);
      openExternalTarget(target);
    }
  }

  // Register desktop/OS application event listeners (openFiles, secondInstance, reopen, quit).
  const appUnsubs: (() => void)[] = [];
  const listenApp = (register: () => (() => void) | undefined) => {
    try {
      const unsub = register();
      if (typeof unsub === "function") appUnsubs.push(unsub);
    } catch (e) {
      console.warn("ntv.app: application listener unavailable", e);
    }
  };

  if (typeof Application?.on === "function") {
    listenApp(() =>
      Application.on("openFiles", ({ paths }) => {
        if (!Array.isArray(paths)) return;
        for (const raw of paths) {
          if (typeof raw !== "string") continue;
          const target = classifyExternalArg(raw);
          if (target && (target.kind === "torrent" || target.kind === "media")) {
            openExternalTarget(target);
            return;
          }
        }
      }),
    );

    listenApp(() =>
      Application.on("reopen", () => {
        focusMainWindow();
      }),
    );

    listenApp(() =>
      Application.on("secondInstance", ({ args, cwd }) => {
        focusMainWindow();
        if (!Array.isArray(args)) return;
        for (const raw of args) {
          if (typeof raw !== "string") continue;
          const target = classifyExternalArg(raw, cwd);
          if (target) {
            openExternalTarget(target);
            return;
          }
        }
      }),
    );

    listenApp(() => Application.on("quit", () => flushPendingNativeWrites()));
  }

  cleanup(() => {
    unsubScheme();
    for (const unsub of appUnsubs) unsub();
    if (dedupeTimer !== undefined) {
      clearTimeout(dedupeTimer);
      dedupeTimer = undefined;
    }
  });

  const draggingFile = signal(false);

  // Atomically reset navigation stacks and remount the root NavStack when TV Mode changes live on non-desktop devices.
  const shellForm = signal<FormFactor>(untracked(formFactor));
  effect(() => {
    const next = formFactor();
    if (next === untracked(shellForm)) return;
    untracked(() => {
      batch(() => {
        resetNavigationForFormFactor(next);
        shellForm.set(next);
      });
    });
  });

  /** Finds the first supported external target across dropped URIs and web links. */
  const findDroppedTarget = (uris: readonly string[], links: readonly string[]): ExternalTarget | null => {
    for (const raw of uris) {
      const target = classifyExternalArg(raw);
      if (target) return target;
    }
    for (const raw of links) {
      const target = classifyExternalArg(raw);
      if (target) return target;
    }
    return null;
  };

  return (
    <View
      class="flex-1 bg-background"
      onFileDragEnter={
        FORM === "desktop"
          ? (e) => {
              if (findDroppedTarget(e.uris, e.links)) draggingFile.set(true);
            }
          : undefined
      }
      onFileDragLeave={FORM === "desktop" ? () => draggingFile.set(false) : undefined}
      onFileDrop={
        FORM === "desktop"
          ? (e) => {
              draggingFile.set(false);
              openExternalTarget(findDroppedTarget(e.uris, e.links));
            }
          : undefined
      }
      onAuxClick={
        FORM === "desktop"
          ? (e) => {
              if (e.button === "back" && canDesktopGoBack()) nav.pop();
            }
          : undefined
      }
    >
      <Each of={[shellForm()]} key={(form) => form}>
        {() => (
          <NavStack state={rootStack} class="flex-1">
            {(route) => renderRoute(route)}
          </NavStack>
        )}
      </Each>
      <If when={draggingFile()}>
        <View
          testID="desktop-drop-overlay"
          class="absolute inset-3 items-center justify-center rounded-(--radius) border-2 border-highlight bg-background/85"
          style={{ pointerEvents: "none" }}
        >
          <View class="items-center gap-2 rounded-(--radius) bg-card px-6 py-4 shadow-lg">
            <Icon name="film" size="lg" tone="highlight" />
            <Text class="text-[15px] font-semibold text-foreground">{t("desktop.drop_open")}</Text>
          </View>
        </View>
      </If>
      <LightboxHost />
      <ConfirmDialogHost />
      <ToastHost />
      <LaunchCover />
    </View>
  );
}

function AppWindow() {
  return (
    <Window
      id="main"
      title={appInfo().name ?? "NTV"}
      defaultSize={{ width: 1280, height: 800 }}
      minSize={{ width: 920, height: 600 }}
      defaultPosition="center"
      restoreBounds
      titleBar={FORM === "desktop" ? { style: "hidden", height: DESKTOP_TITLE_BAR_HEIGHT } : undefined}
      onClosePress={() => {
        flushPendingNativeWrites();
      }}
    >
      <App />
    </Window>
  );
}

mount(AppWindow);
