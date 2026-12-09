// The root page: four tabs on a phone (home, library, search, mine with the floating bottom navigation of ui/tab-layout) and the home page with a top bar on a tablet (pages/main/TabletHome:
// the search box expanding in place and "我的" a separate two column page). No page carries a title and the content starts at the top. An unselected tab is hidden rather than unmounted, keeping its scroll position and the rest when switched back to.
// The home page and search load only after the media library's settings are read, subscribed plugins and the app itself are checked for updates once in the background and a chosen theme plugin's theme is applied.
// At start-up a logo cover matching the system splash screen sits on top (ui/launch-cover) and fades out to the home page once its rankings are ready,
// or 1.5 seconds after the settings are read when a plugin is too slow (the home page showing a spinner), so it never stays on the splash screen.
import { computed, effect, signal, untracked } from "nsh";
import { t, uiLanguage } from "../lib/i18n";
import { applyTheme } from "../lib/theme";
import { autoScan } from "../lib/library/scan";
import { autoCheckAppUpdate } from "../store/app-update";
import { catalogReady, primaryKey } from "../store/catalog";
import { instancesLoaded } from "../store/instances";
import { languageLoaded } from "../store/language";
import { libraryLoaded } from "../store/library";
import { libraryIndexLoaded } from "../store/library-index";
import { activeTheme, themeKey, themeLoaded } from "../store/theme";
import { startDownloadPolling } from "../store/downloads";
import { autoCheckUpdates } from "../store/subscriptions";
import { hideLaunchCover, Page, TABLET, type TabItem, TabLayout, TabPane } from "../ui";
import { Home } from "./Home";
import { Library } from "./Library";
import { TabletHome } from "./main/TabletHome";
import { Mine } from "./Mine";
import { Search } from "./Search";

type TabId = "home" | "library" | "search" | "mine";

/** The tabs (read while rendering, so their names follow the language). */
const tabs = (): readonly TabItem<TabId>[] => [
  { id: "home", label: t("main.home"), icon: "home" },
  { id: "library", label: t("main.library"), icon: "film" },
  { id: "search", label: t("main.search"), icon: "search" },
  { id: "mine", label: t("mine.title"), icon: "user" },
];

export function Main() {
  /**
   * The key rebuilding the home page and search by source and language (a plugin answers in the language shown); empty until the settings
   * and the language are read (nothing loads), so the first screen already shows in the chosen language.
   */
  const ready = computed(() => catalogReady() && languageLoaded());
  const keys = computed(
    () => (ready() ? [`${primaryKey()} ${uiLanguage()}`] : []),
    { equals: (a, b) => a.length === b.length && a[0] === b[0] },
  );
  // The theme is reapplied only when the plugin, the version or the settings change, falling back to the default on an error
  effect(() => {
    if (!catalogReady() || !themeLoaded()) return;
    themeKey();
    const plugin = untracked(activeTheme);
    // Untracked: what applyTheme reads to call the plugin (all settings, the language) must not reapply it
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
      // Downloads left unfinished last time carry on natively, so polling starts, which the renewal of expired links needs
      startDownloadPolling();
    });
  });
  // The library: once the sources, directories and index are read, a rescan happens when more than a day has passed since the last complete one and otherwise only the unscraped films are scraped
  let library = false;
  effect(() => {
    if (library || !catalogReady() || !instancesLoaded() || !libraryLoaded() || !libraryIndexLoaded()) return;
    library = true;
    untracked(autoScan);
  });
  if (TABLET) {
    return (
      <Page title={t("main.home")} bar="none">
        {/* Changing the home source (or its settings) rebuilds the whole page, loading it again */}
        <Each of={keys()} key={(k) => k}>
          {() => <TabletHome onReady={hideLaunchCover} />}
        </Each>
      </Page>
    );
  }
  return <PhoneTabs keys={keys()} />;
}

/** A phone: four tabs. */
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
          {/* Changing the home source (or its settings) rebuilds the whole page, loading it again */}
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
