// The home page and search load only after the media library's settings are read, subscribed plugins are checked for updates once in the background and a chosen theme plugin's theme is applied.
import { createMotion, effect, signal, untracked, View } from "nsh";
import { applyTheme } from "../lib/theme";
import { catalogReady, primaryKey } from "../store/catalog";
import { activeTheme, themeKey, themeLoaded } from "../store/theme";
import { autoCheckUpdates } from "../store/subscriptions";
import { Page, type TabItem, TabLayout, TabPane } from "../ui";
import { Home } from "./Home";
import { Mine } from "./Mine";
import { Search } from "./Search";

type TabId = "home" | "search" | "mine";

const TABS: readonly TabItem<TabId>[] = [
  { id: "home", label: "首页", icon: "home" },
  { id: "search", label: "搜索", icon: "search" },
  { id: "mine", label: "我的", icon: "user" },
];

export function Main() {
  const tab = signal<TabId>("home");
  const title = () => TABS.find((t) => t.id === tab())?.label ?? "";
  /** The key rebuilding the home page and search by source; empty until the settings are read (nothing loads). */
  const keys = () => (catalogReady() ? [primaryKey()] : []);
  const intro = createMotion({ initial: { opacity: 0, scale: 0.98 } });
  let revealed = false;
  const reveal = () => {
    if (revealed) return;
    revealed = true;
    void intro.play({ keyframes: { opacity: [0, 1], scale: [0.98, 1] }, duration: 320, easing: "easeOut" });
  };
  // The theme is reapplied only when the plugin, the version or the settings change, falling back to the default on an error
  effect(() => {
    if (!catalogReady() || !themeLoaded()) return;
    themeKey();
    const plugin = untracked(activeTheme);
    applyTheme(plugin).catch((e) => console.warn(`主题「${plugin?.manifest.name}」套用失败`, e));
  });
  let started = false;
  effect(() => {
    if (started || !catalogReady()) return;
    started = true;
    setTimeout(reveal, 1500);
    untracked(() => void autoCheckUpdates());
  });
  return (
    <Page title={title()} bar="none">
      <View class="flex-1" style={intro.style}>
        <TabLayout items={TABS} selected={tab()} onSelect={(id) => tab.set(id)}>
          <TabPane active={tab() === "home"}>
            {/* 换了首页来源（或改了它的配置项）时整页重建，重新加载 */}
            <Each of={keys()} key={(k) => k}>
              {() => <Home onReady={reveal} />}
            </Each>
          </TabPane>
          <TabPane active={tab() === "search"}>
            <Each of={keys()} key={(k) => k}>
              {() => <Search />}
            </Each>
          </TabPane>
          <TabPane active={tab() === "mine"}>
            <Mine />
          </TabPane>
        </TabLayout>
      </View>
    </Page>
  );
}
