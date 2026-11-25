import { effect, Scroll, signal, Text, untracked, View } from "nsh";
import type { VodSummary } from "ntv-native";
import { SourceSection } from "../components/SourceResults";
import { sourceSearch } from "../lib/source-search";
import { sameTitle } from "../lib/title-match";
import { nav } from "../nav";
import { allSources, type Source, sourcesLoaded } from "../store/sources";
import { Button, Chip, Empty, Page } from "../ui";

export function Match(props: { title: string; year: string | null }) {
  const search = sourceSearch();
  const showAll = signal(false);
  let started = false;
  effect(() => {
    if (started || !sourcesLoaded()) return;
    started = true;
    untracked(() => search.run(props.title, allSources()));
  });
  const open = (source: Source, vod: VodSummary) =>
    nav.push({ name: "detail", api: source.api, id: vod.id, title: vod.name });

  return (
    <Page title="选择播放源" onBack={() => nav.pop()}>
      <If
        when={allSources().length > 0}
        else={
          <Empty icon="server" title="还没有添加资源站" description="播放需要苹果 CMS 资源站" class="flex-1">
            <Button label="添加资源站" icon="plus" onPress={() => nav.push({ name: "source-add" })} />
          </Empty>
        }
      >
        <Scroll class="flex-1">
          <View class="gap-5 pb-[env(safe-area-inset-bottom)]">
            <View class="gap-3 px-4">
              <Text class="text-[22px] font-bold text-foreground line-clamp-2">
                {props.year ? `${props.title}（${props.year}）` : props.title}
              </Text>
              <Text class="text-[13px] text-muted-foreground">{search.summary()}</Text>
              <View class="flex-row gap-2">
                <Chip label="片名一致" selected={!showAll()} onPress={() => showAll.set(false)} />
                <Chip label="全部结果" selected={showAll()} onPress={() => showAll.set(true)} />
              </View>
            </View>
            <Each of={search.searched()} key={(s) => s.id}>
              {(source) => (
                <SourceSection
                  source={source()}
                  result={search.results()[source().id]}
                  filter={showAll() ? undefined : (vod) => sameTitle(vod, props.title, props.year)}
                  onOpen={(vod) => open(source(), vod)}
                />
              )}
            </Each>
          </View>
        </Scroll>
      </If>
    </Page>
  );
}
