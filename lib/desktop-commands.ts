// Desktop application menu and keyboard shortcuts (`keymap` + `Menu.setApplicationMenu`).
// Every shortcut and menu command calls the same handler so labels, enabled states, and keybindings never diverge.
import { appInfo, effect, keymap, untracked } from "nsh";
import { Menu, type MenuItem, Window } from "nsh/desktop";
import { t, uiLanguage } from "./i18n";
import { nav, paneStack, rootStack, selectPane } from "../nav";
import { canDownloadMedia } from "../store/capabilities";

export interface DesktopCommandActions {
  /** Focuses and expands the top search bar. */
  focusSearch: () => void;
  /** Collapses and clears the search overlay when active. */
  collapseSearch: () => void;
  /** Reactive accessor reporting whether the search overlay is currently open. */
  isSearching: () => boolean;
}

/** Toggles the main desktop window between full-screen and normal modes. */
export function toggleMainWindowFullscreen() {
  const win = Window.get("main");
  const state = win?.state();
  if (!win || !state) return;
  win.setMode(state.mode === "fullScreen" ? "normal" : "fullScreen");
}

/** Reports whether the desktop workspace currently has a back destination (root or pane stack). */
function canNavigateBack(isSearching: () => boolean): boolean {
  return isSearching() || rootStack.routes().length > 1 || paneStack.routes().length > 1;
}

/**
 * Binds global desktop navigation/search shortcuts (`keymap`) and keeps `Menu.setApplicationMenu`
 * synchronized with language, navigation depth, and capability state.
 * Must be called inside a component owner (`DesktopShell`) so its effects and bindings clean up automatically.
 */
export function bindDesktopCommands(actions: DesktopCommandActions) {
  const isPlayerActive = () => untracked(rootStack.routes).some((r) => r.name === "player");

  const goHome = () => selectPane({ name: "home" });
  const goLibrary = () => selectPane({ name: "library" });
  const goHistory = () => selectPane({ name: "history" });
  const goFavorites = () => selectPane({ name: "favorites" });
  const goDownloads = () => selectPane({ name: "downloads" });
  const goSources = () => selectPane({ name: "sources" });
  const goPlugins = () => selectPane({ name: "plugins" });
  const goStremio = () => selectPane({ name: "stremio-addons" });
  const goTorrentSettings = () => selectPane({ name: "torrent-settings" });
  const goOpenLink = () => selectPane({ name: "torrent-open" });
  const goBackup = () => selectPane({ name: "backup-sync" });
  const goAbout = () => selectPane({ name: "about" });

  const goBack = () => {
    if (untracked(actions.isSearching)) {
      actions.collapseSearch();
      return;
    }
    nav.pop();
  };

  // Global desktop workspace shortcuts (suppressed when full-window Player owns playback keys, except Escape search collapse).
  effect(() => {
    const unbindWorkspace = keymap.bind(
      {
        "mod+f": () => {
          if (!isPlayerActive()) actions.focusSearch();
        },
        "mod+k": () => {
          if (!isPlayerActive()) actions.focusSearch();
        },
        "mod+1": () => {
          if (!isPlayerActive()) goHome();
        },
        "mod+2": () => {
          if (!isPlayerActive()) goLibrary();
        },
        "mod+3": () => {
          if (!isPlayerActive()) goHistory();
        },
        "mod+4": () => {
          if (!isPlayerActive()) goFavorites();
        },
        "mod+o": () => {
          if (!isPlayerActive()) goOpenLink();
        },
        "mod+,": () => {
          if (!isPlayerActive()) goPlugins();
        },
        "mod+[": () => {
          if (!isPlayerActive()) goBack();
        },
      },
      { when: "always" },
    );

    const unbindSearchEscape = actions.isSearching()
      ? keymap.bind(
          {
            escape: () => {
              if (untracked(actions.isSearching)) actions.collapseSearch();
            },
          },
          { when: "always" },
        )
      : undefined;

    return () => {
      unbindWorkspace();
      unbindSearchEscape?.();
    };
  });

  // Synchronize the native application menu bar with locale and navigation state.
  effect(() => {
    uiLanguage();
    const canBack = canNavigateBack(actions.isSearching);
    const playerOpen = rootStack.routes().some((r) => r.name === "player");
    const appName = appInfo().name ?? "NTV";

    const items: MenuItem[] = [
      {
        label: appName,
        submenu: [
          { label: t("mine.about"), onSelect: goAbout },
          { label: t("mine.plugins"), shortcut: "mod+,", onSelect: goPlugins },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: t("desktop.menu.file"),
        submenu: [
          { label: t("torrent.openLink"), shortcut: "mod+o", disabled: playerOpen, onSelect: goOpenLink },
          { label: t("backup.title"), disabled: playerOpen, onSelect: goBackup },
          { type: "separator" },
          { role: "close" },
        ],
      },
      {
        label: t("desktop.menu.edit"),
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: t("desktop.menu.view"),
        submenu: [
          { label: t("main.search"), shortcut: "mod+f", disabled: playerOpen, onSelect: actions.focusSearch },
          { type: "separator" },
          { label: t("player.fullscreen"), shortcut: "f11", onSelect: toggleMainWindowFullscreen },
        ],
      },
      {
        label: t("desktop.menu.go"),
        submenu: [
          { label: t("common.back"), shortcut: "mod+[", disabled: !canBack, onSelect: goBack },
          { type: "separator" },
          { label: t("main.home"), shortcut: "mod+1", disabled: playerOpen, onSelect: goHome },
          { label: t("main.library"), shortcut: "mod+2", disabled: playerOpen, onSelect: goLibrary },
          { label: t("mine.history"), shortcut: "mod+3", disabled: playerOpen, onSelect: goHistory },
          { label: t("mine.favorites"), shortcut: "mod+4", disabled: playerOpen, onSelect: goFavorites },
          ...(canDownloadMedia()
            ? [{ label: t("mine.downloads"), disabled: playerOpen, onSelect: goDownloads } as MenuItem]
            : []),
          { type: "separator" },
          { label: t("mine.sources"), disabled: playerOpen, onSelect: goSources },
          { label: t("stremio.addons"), disabled: playerOpen, onSelect: goStremio },
          { label: t("torrent.title"), disabled: playerOpen, onSelect: goTorrentSettings },
        ],
      },
      {
        label: t("desktop.menu.window"),
        submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "close" }],
      },
    ];

    try {
      Menu.setApplicationMenu(items);
    } catch {
      // Menu APIs are no-ops off desktops.
    }
  });
}
