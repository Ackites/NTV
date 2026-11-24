// The system TabBar is not used, since its icons on Android need drawable resources while ours are drawn on a Canvas.
import { Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Icon, type IconName } from "./icon";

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
    <View class="border-t border-border bg-card pb-[env(safe-area-inset-bottom)]">
      <Tabs orientation="horizontal" accessibilityLabel="主导航" class="h-16 flex-row">
        <Each of={[...props.items]} key={(item) => item.id}>
          {(item) => (
            <Tab
              selected={props.selected === item().id}
              accessibilityLabel={item().label}
              onPress={() => props.onSelect(item().id)}
              class="flex-1 items-center justify-center gap-1"
            >
              <Icon name={item().icon} tone={props.selected === item().id ? "primary" : "muted"} />
              <Text
                class="text-xs"
                classList={{
                  "font-medium text-primary": props.selected === item().id,
                  "text-muted-foreground": props.selected !== item().id,
                }}
              >
                {item().label}
              </Text>
            </Tab>
          )}
        </Each>
      </Tabs>
    </View>
  );
}
