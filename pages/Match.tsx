// It is entered from the detail page when automatic matching fails or another source is wanted.
import { effect, Scroll, signal, Text, untracked, View } from "nsh";
import type { SourceItem } from "ntv-native";
import { SourceSection } from "../components/SourceResults";
import { sourceSearch } from "../lib/source-search";
import { sameTitle } from "../lib/title-match";
import { nav } from "../nav";
import { bindingOf, removeBinding, setBinding } from "../store/bindings";
import { type ActiveInstance, activeInstances, instancesLoaded } from "../store/instances";
import { Button, Chip, Empty, Page } from "../ui";

export function Match(props: { catalog: string; id: string; title: string; year: string | null }) {
  const key = { catalog: props.catalog, id: props.id };
  const search = sourceSearch();
  const showAll = signal(false);
  // The source list is read asynchronously at start-up, searching once it arrives
  let started = false;
  effect(() => {
    if (started || !instancesLoaded()) return;
    started = true;
    untracked(() => search.run(props.title, activeInstances()));
  });
  const choose = (source: ActiveInstance, item: SourceItem) => {
    setBinding(key, { instance: source.instance.id, itemId: item.id, title: item.title });
    nav.pop();
  };
  const current = () => bindingOf(key);

  return (
    <Page title="选择播放源" onBack={() => nav.pop()}>
      <If
        when={activeInstances().length > 0}
        else={
          <Empty icon="server" title="还没有可用的播放源" class="flex-1">
            <Button label="添加播放源" icon="plus" onPress={() => nav.push({ name: "source-add" })} />
          </Empty>
        }
      >
        <Scroll class="flex-1" scrollbar={false}>
          <View class="gap-5 pb-[env(safe-area-inset-bottom)]">
            <View class="gap-3 px-4">
              <Text class="text-[22px] font-bold text-foreground line-clamp-2">
                {props.year ? `${props.title}（${props.year}）` : props.title}
              </Text>
              <Text class="text-[13px] text-muted-foreground">{search.summary()}</Text>
              <View class="flex-row items-center gap-2">
                <Chip label="片名一致" selected={!showAll()} onPress={() => showAll.set(false)} />
                <Chip label="全部结果" selected={showAll()} onPress={() => showAll.set(true)} />
                <View class="flex-1" />
                <If when={current()}>
                  <Button
                    label="自动匹配"
                    icon="refresh"
                    size="sm"
                    variant="ghost"
                    onPress={() => {
                      removeBinding(key);
                      nav.pop();
                    }}
                  />
                </If>
              </View>
            </View>
            <Each of={search.searched()} key={(s) => s.instance.id}>
              {(source) => (
                <SourceSection
                  source={source()}
                  result={search.results()[source().instance.id]}
                  selectedId={current()?.instance === source().instance.id ? current()?.itemId : undefined}
                  filter={showAll() ? undefined : (item) => sameTitle(item, props.title, props.year)}
                  onOpen={(item) => choose(source(), item)}
                />
              )}
            </Each>
          </View>
        </Scroll>
      </If>
    </Page>
  );
}
