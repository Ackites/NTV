import { signal, View } from "nsh";
import { NavPage } from "nsh/base";
import { PageHeader, TabBar, type TabBarItem } from "../ui";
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
  return (
    <NavPage title={title()} header={<PageHeader title={title()} />}>
      <View class="flex-1 bg-background">
        <View class="flex-1" classList={{ hidden: tab() !== "home" }}>
          <Home />
        </View>
        <View class="flex-1" classList={{ hidden: tab() !== "search" }}>
          <Search />
        </View>
        <View class="flex-1" classList={{ hidden: tab() !== "mine" }}>
          <Mine />
        </View>
        <TabBar items={TABS} selected={tab()} onSelect={(id) => tab.set(id)} />
      </View>
    </NavPage>
  );
}
