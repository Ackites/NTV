// The root page: four bottom tabs on a phone (`PhoneTabs`), a floating top bar over Home on a tablet (`TabletHome`),
// a persistent left-sidebar workspace on desktop (`DesktopShell`), and a 10-foot landscape workspace on TV (`TvShell`).
// Startup effects (theme plugin, plugin subscription updates, app updates, download polling when supported,
// library auto-scan, and launch-cover dismissal) run once here across all form factors.
import { appInfo, computed, effect, type JSX, signal, untracked } from "nsh";
import { t, uiLanguage } from "../lib/i18n";
import { autoScan } from "../lib/library/scan";
import { applyTheme } from "../lib/theme";
import type { Route } from "../nav";
import { autoCheckAppUpdate } from "../store/app-update";
import { canDownloadMedia } from "../store/capabilities";
import { catalogReady, primaryKey } from "../store/catalog";
import { startDownloadPolling } from "../store/downloads";
import { instancesLoaded } from "../store/instances";
import { languageLoaded } from "../store/language";
import { libraryLoaded } from "../store/library";
import { libraryIndexLoaded } from "../store/library-index";
import { autoCheckUpdates } from "../store/subscriptions";
import { activeTheme, themeKey, themeLoaded } from "../store/theme";
import { activeForm, hideLaunchCover, Page, type TabItem, TabLayout, TabPane } from "../ui";
import { Home } from "./Home";
import { Library } from "./Library";
import { DesktopShell } from "./main/DesktopShell";
import { TabletHome } from "./main/TabletHome";
import { TvShell } from "./main/TvShell";
import { Mine } from "./Mine";
import { Search } from "./Search";

type TabId = "home" | "library" | "search" | "mine";

/** Phone tabs (read while rendering so labels track language changes). */
const tabs = (): readonly TabItem<TabId>[] => [
  { id: "home", label: t("main.home"), icon: "home" },
  { id: "library", label: t("main.library"), icon: "film" },
  { id: "search", label: t("main.search"), icon: "search" },
  { id: "mine", label: t("mine.title"), icon: "user" },
];

/** Reactive rebuild key shared by phone, tablet, and desktop Home routes so catalog/language switches reload cleanly. */
function useHomeKeys() {
  const ready = computed(() => catalogReady() && languageLoaded());
  const keys = computed(
    () => (ready() ? [`${primaryKey()} ${uiLanguage()}`] : []),
    { equals: (a, b) => a.length === b.length && a[0] === b[0] },
  );
  return { ready, keys };
}

/** Desktop content-pane root page for Home (mounted inside `DesktopShell`'s retained root switcher). */
export function DesktopHomePage() {
  const { keys } = useHomeKeys();
  return (
    <Page title={t("main.home")} bar="standard">
      <Each of={keys()} key={(k) => k}>
        {() => <Home onReady={hideLaunchCover} />}
      </Each>
    </Page>
  );
}

/** TV content-pane root page for Home (mounted inside `TvShell`'s retained root switcher; artwork starts cleanly at top). */
export function TvHomePage() {
  const { keys } = useHomeKeys();
  return (
    <Page title={t("main.home")} bar="none">
      <Each of={keys()} key={(k) => k}>
        {() => <Home onReady={hideLaunchCover} topInset={24} />}
      </Each>
    </Page>
  );
}

/** TV content-pane root page for Search (mounted inside `TvShell`'s retained root switcher). */
export function TvSearchPage() {
  const { keys } = useHomeKeys();
  return (
    <Page title={t("main.search")} bar="standard">
      <Each of={keys()} key={(k) => k}>
        {() => <Search />}
      </Each>
    </Page>
  );
}

export function Main(props: {
  /** Route-to-page renderer (`pages/routes`), used by `DesktopShell` to avoid circular imports. */
  render: (route: Route) => JSX.Element;
}) {
  const { ready, keys } = useHomeKeys();

  // Reapply theme plugin only when plugin, version, or theme settings change.
  effect(() => {
    if (!catalogReady() || !themeLoaded()) return;
    themeKey();
    const plugin = untracked(activeTheme);
    untracked(() => applyTheme(plugin)).catch((e) => console.warn(`applying the theme ${plugin?.manifest.name} failed`, e));
  });

  let started = false;
  effect(() => {
    if (started || !ready()) return;
    started = true;
    setTimeout(hideLaunchCover, 1500);
    untracked(() => {
      void autoCheckUpdates();
      void autoCheckAppUpdate();
      if (canDownloadMedia()) {
        startDownloadPolling();
      }
    });
  });

  // Library auto-scan once sources, roots, and index finish hydrating.
  let library = false;
  effect(() => {
    if (library || !catalogReady() || !instancesLoaded() || !libraryLoaded() || !libraryIndexLoaded()) return;
    library = true;
    untracked(autoScan);
  });

  const form = activeForm();

  if (form === "desktop") {
    return (
      <Page title={appInfo().name ?? "NTV"} bar="bare">
        <DesktopShell render={props.render} />
      </Page>
    );
  }

  if (form === "tv") {
    return (
      <Page title={appInfo().name ?? "NTV"} bar="bare">
        <TvShell render={props.render} />
      </Page>
    );
  }

  if (form === "tablet") {
    return (
      <Page title={t("main.home")} bar="none">
        <Each of={keys()} key={(k) => k}>
          {() => <TabletHome onReady={hideLaunchCover} />}
        </Each>
      </Page>
    );
  }

  return <PhoneTabs keys={keys()} />;
}

/** Phone root: four bottom tabs. */
function PhoneTabs(props: { keys: string[] }) {
  const tab = signal<TabId>("home");
  const tabItems = computed(() => {
    uiLanguage();
    return tabs();
  });
  const title = computed(() => tabItems().find((item) => item.id === tab())?.label ?? "");
  return (
    <Page title={title()} bar="none">
      <TabLayout items={tabItems()} selected={tab()} onSelect={(id) => tab.set(id)}>
        <TabPane active={tab() === "home"}>
          <Each of={props.keys} key={(k) => k}>
            {() => <Home onReady={hideLaunchCover} />}
          </Each>
        </TabPane>
        <TabPane active={tab() === "library"}>
          <Library active={tab() === "library"} />
        </TabPane>
        <TabPane active={tab() === "search"}>
          <Each of={props.keys} key={(k) => k}>
            {() => <Search />}
          </Each>
        </TabPane>
        <TabPane active={tab() === "mine"}>
          <Mine active={tab() === "mine"} />
        </TabPane>
      </TabLayout>
    </Page>
  );
}
