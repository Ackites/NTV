import { Scroll, signal, Text, View } from "nsh";
import type { VodSummary } from "ntv-native";
import { SourceSection } from "../components/SourceResults";
import { SplitLayout } from "../components/SplitLayout";
import type { VodRef } from "../components/VodDetail";
import { isTablet } from "../lib/device";
import { sourceSearch } from "../lib/source-search";
import { nav } from "../nav";
import { allSources, type Source, sourcesLoaded } from "../store/sources";
import { Button, Empty, LargeTitle, TabBarSpacer, TextField } from "../ui";

export function Search() {
  const draft = signal("");
  const search = sourceSearch();
  const { keyword, searched, results, summary } = search;
  const selected = signal<VodRef | null>(null);
  const run = () => search.run(draft(), allSources());

  const open = (source: Source, vod: VodSummary) => {
    const ref = { api: source.api, id: vod.id, title: vod.name };
    if (isTablet) selected.set(ref);
    else nav.push({ name: "detail", ...ref });
  };

  return (
    <View class="flex-1">
      <LargeTitle title="搜索" class="pt-2" />
      <View class="flex-row items-center gap-2 px-4 pb-3">
        <TextField
          value={draft()}
          onChange={(v) => draft.set(v)}
          onSubmit={run}
          placeholder="搜索片名"
          accessibilityLabel="搜索片名"
          icon="search"
          clearable
          returnKeyType="search"
          autoCorrect={false}
          class="flex-1"
        />
        <Button label="搜索" disabled={!draft().trim() || allSources().length === 0} onPress={run} />
      </View>
      <If
        when={!sourcesLoaded() || allSources().length > 0 || keyword()}
        else={
          <Empty icon="server" title="还没有添加资源站" description="添加资源站后即可搜索" class="flex-1">
            <Button label="添加资源站" icon="plus" onPress={() => nav.push({ name: "source-add" })} />
          </Empty>
        }
      >
        <If
          when={keyword()}
          else={<Empty icon="search" title="聚合搜索" description="同时搜索所有已添加的资源站" class="flex-1" />}
        >
          <SplitLayout selection={selected()}>
          <Scroll class="flex-1" keyboardDismissMode="on-drag">
            <View class="gap-5 pb-6">
              <Text class="px-4 text-[13px] text-muted-foreground">{summary()}</Text>
              <Each of={searched()} key={(s) => s.id}>
                {(source) => (
                  <SourceSection
                    source={source()}
                    result={results()[source().id]}
                    selectedId={selected()?.api === source().api ? selected()?.id : undefined}
                    onOpen={(vod) => open(source(), vod)}
                  />
                )}
              </Each>
              <TabBarSpacer />
            </View>
          </Scroll>
          </SplitLayout>
        </If>
      </If>
    </View>
  );
}

