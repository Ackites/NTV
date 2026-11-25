// The system TabBar is not used, since its icons on Android need drawable resources while ours are drawn on a Canvas.
import { View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { GLASS_CLASS, GLASS_STYLE } from "./glass";
import { Icon, type IconName } from "./icon";
import { PRESS_TRANSITION } from "./press";

export interface TabBarItem<T extends string> {
  id: T;
  label: string;
  icon: IconName;
}

export function TabBar<T extends string>(props: {
  items: readonly TabBarItem<T>[];
  selected: T;
  onSelect: (id: T) => void;
}) {
  return (
    <View
      class="absolute inset-x-0 bottom-0 items-center pb-[env(safe-area-inset-bottom)]"
      style={{ pointerEvents: "box-none" }}
    >
      <View class={`mb-3 rounded-full p-1 ${GLASS_CLASS}`} style={GLASS_STYLE}>
        <Tabs orientation="horizontal" accessibilityLabel="主导航" class="flex-row gap-1">
          <Each of={[...props.items]} key={(item) => item.id}>
            {(item) => (
              <Tab
                selected={props.selected === item().id}
                accessibilityLabel={item().label}
                onPress={() => props.onSelect(item().id)}
                class="h-12 w-16 items-center justify-center rounded-full"
                classList={{ "bg-accent": props.selected === item().id }}
                style={PRESS_TRANSITION}
              >
                <Icon name={item().icon} size="lg" tone={props.selected === item().id ? "highlight" : "foreground"} />
              </Tab>
            )}
          </Each>
        </Tabs>
      </View>
    </View>
  );
}

export function TabBarSpacer() {
  return <View class="h-20 mb-[env(safe-area-inset-bottom)]" />;
}
