import { batch, cleanup, List, Scroll, signal, Text, View } from "nsh";
import { Catalog, type VodSummary } from "ntv-native";
import { PosterCard } from "../components/PosterCard";
import { SplitLayout } from "../components/SplitLayout";
import type { VodRef } from "../components/VodDetail";
import { isTablet } from "../lib/device";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { allSources, type Source, sourcesLoaded } from "../store/sources";
import { Badge, Button, Empty, Spinner, TextField, TabBarSpacer } from "../ui";

type SourceResult =
  | { state: "pending" }
  | { state: "ready"; items: VodSummary[]; total: number }
  | { state: "error"; message: string };

export function Search() {
  const draft = signal("");
  const keyword = signal<string | null>(null);
  const searched = signal<Source[]>([]);
  const results = signal<Record<string, SourceResult>>({});
  const selected = signal<VodRef | null>(null);
  let generation = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const settle = (gen: number, id: string, result: SourceResult) => {
    if (!alive || gen !== generation) return;
    results.update((m) => ({ ...m, [id]: result }));
  };

  const run = () => {
    const kw = draft().trim();
    const sources = allSources();
    if (!kw || sources.length === 0) return;
    const gen = ++generation;
    batch(() => {
      keyword.set(kw);
      searched.set(sources);
      results.set(Object.fromEntries(sources.map((s) => [s.id, { state: "pending" } as SourceResult])));
    });
    for (const source of sources) {
      Catalog.search(source.api, kw, 1).then(
        (page) => settle(gen, source.id, { state: "ready", items: page.items, total: page.total }),
        (e) => settle(gen, source.id, { state: "error", message: errorMessage(e) }),
      );
    }
  };

  const summary = () => {
    const list = searched().map((s) => results()[s.id]);
    const pending = list.filter((r) => r?.state === "pending").length;
    const hit = list.filter((r) => r?.state === "ready" && r.items.length > 0).length;
    return pending > 0
      ? `正在搜索 ${searched().length} 个资源站，${hit} 个已有结果`
      : `搜索了 ${searched().length} 个资源站，${hit} 个有结果`;
  };

  const open = (source: Source, vod: VodSummary) => {
    const ref = { api: source.api, id: vod.id, title: vod.name };
    if (isTablet) selected.set(ref);
    else nav.push({ name: "detail", ...ref });
  };

  return (
    <View class="flex-1">
      <View class="flex-row items-center gap-2 p-3">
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
              <Text class="px-4 text-sm text-muted-foreground">{summary()}</Text>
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

function SourceSection(props: {
  source: Source;
  result: SourceResult | undefined;
  selectedId?: string;
  onOpen: (vod: VodSummary) => void;
}) {
  const items = () => (props.result?.state === "ready" ? props.result.items : []);
  const failure = () => (props.result?.state === "error" ? props.result.message : null);
  const status = () => {
    const r = props.result;
    if (!r || r.state === "pending") return null;
    if (r.state === "error") return <Badge label="失败" variant="danger" />;
    return r.items.length > 0 ? <Badge label={`${r.total} 条`} /> : <Badge label="无结果" />;
  };

  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-2 px-4">
        <Text class="flex-1 text-base font-semibold text-foreground line-clamp-1">{props.source.name}</Text>
        <If when={props.result?.state !== "pending"} else={<Spinner size="sm" />}>
          {status()}
        </If>
      </View>
      <If when={failure()}>
        {(message) => <Text class="px-4 text-sm text-muted-foreground line-clamp-2">{message()}</Text>}
      </If>
      <If when={items().length > 0}>
        <List
          horizontal
          each={items()}
          keyExtractor={(vod) => vod.id}
          estimatedItemSize={124}
          class="h-56"
          contentClass="gap-3 px-4"
          scrollbar={false}
        >
          {(vod) => (
            <View class="w-28">
              <PosterCard vod={vod()} selected={props.selectedId === vod().id} onPress={() => props.onOpen(vod())} />
            </View>
          )}
        </List>
      </If>
    </View>
  );
}
