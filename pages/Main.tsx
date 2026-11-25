import { effect, signal, untracked, View } from "nsh";
import { libraryReady, primaryKey } from "../store/library";
import { autoCheckUpdates } from "../store/subscriptions";
import { Page, TabBar, type TabBarItem } from "../ui";
import { Home } from "./Home";
import { Mine } from "./Mine";
import { Search } from "./Search";

type TabId = "home" | "search" | "mine";

const TABS: readonly TabBarItem<TabId>[] = [
  { id: "home", label: "首页", icon: "home" },
  { id: "search", label: "搜索", icon: "search" },
  { id: "mine", label: "我的", icon: "user" },
];

export function Main() {
  const tab = signal<TabId>("home");
  const title = () => TABS.find((t) => t.id === tab())?.label ?? "";
  /** The key rebuilding the home page and search by source; empty until the settings are read (nothing loads). */
  const keys = () => (libraryReady() ? [primaryKey()] : []);
  let checked = false;
  effect(() => {
    if (checked || !libraryReady()) return;
    checked = true;
    untracked(() => void autoCheckUpdates());
  });
  return (
    <Page title={title()} bar="none">
      <View class="flex-1">
        <View class="flex-1" classList={{ hidden: tab() !== "home" }}>
          {/* 换了首页来源（或改了它的配置项）时整页重建，重新加载 */}
          <Each of={keys()} key={(k) => k}>
            {() => <Home />}
          </Each>
        </View>
        <View class="flex-1" classList={{ hidden: tab() !== "search" }}>
          <Each of={keys()} key={(k) => k}>
            {() => <Search />}
          </Each>
        </View>
        <View class="flex-1" classList={{ hidden: tab() !== "mine" }}>
          <Mine />
        </View>
        <TabBar items={TABS} selected={tab()} onSelect={(id) => tab.set(id)} />
      </View>
    </Page>
  );
}
