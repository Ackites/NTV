import { batch, createAnimatedValue, List, resource, signal, Text, untracked, View, windowSize } from "nsh";
import { Catalog } from "ntv-native";
import { PosterCard } from "../components/PosterCard";
import { SplitLayout } from "../components/SplitLayout";
import type { VodRef } from "../components/VodDetail";
import { isTablet } from "../lib/device";
import { errorMessage } from "../lib/error";
import { pagedList } from "../lib/paged";
import { nav } from "../nav";
import { currentSource, sourcesLoaded } from "../store/sources";
import { Button, Chip, Empty, Icon, REFRESH_INDICATOR_HEIGHT, RefreshIndicator, Spinner, TabBarSpacer } from "../ui";

type CategoryChip = { id: string | null; name: string };

export function Home() {
  const top = signal<string | null>(null);
  const selected = signal<VodRef | null>(null);
  const sub = signal<string | null>(null);
  let lastApi: string | undefined;
  const api = () => {
    const next = currentSource()?.api;
    if (next !== lastApi) {
      lastApi = next;
      untracked(() =>
        batch(() => {
          top.set(null);
          sub.set(null);
          selected.set(null);
        }),
      );
    }
    return next;
  };

  const categories = resource(api, (url) => Catalog.categories(url));
  const chips = (): CategoryChip[] => [
    { id: null, name: "全部" },
    ...(categories() ?? []).filter((c) => !c.parentId).map((c) => ({ id: c.id, name: c.name })),
  ];
  const childrenOf = (id: string | null): CategoryChip[] =>
    id === null ? [] : (categories() ?? []).filter((c) => c.parentId === id).map((c) => ({ id: c.id, name: c.name }));
  const subChips = () => childrenOf(top());
  const selectTop = (id: string | null) =>
    batch(() => {
      top.set(id);
      sub.set(childrenOf(id)[0]?.id ?? null);
    });
  const category = () => sub() ?? top();

  const feed = pagedList(
    () => {
      const url = api();
      return url ? { api: url, category: category() } : null;
    },
    (key, page) => Catalog.videos(key.api, page, key.category),
    (vod) => vod.id,
  );

  const pull = createAnimatedValue(0);

  const gridWidth = signal(untracked(windowSize).width);
  const columns = () => Math.max(3, Math.floor(gridWidth() / 150));

  const open = (id: string, title: string) => {
    const source = currentSource();
    if (!source) return;
    if (isTablet) selected.set({ api: source.api, id, title });
    else nav.push({ name: "detail", api: source.api, id, title });
  };

  const header = (
    <View class="gap-2 pb-2">
      <View class="flex-row items-center gap-2 px-3 pt-3">
        <Icon name="server" size="sm" tone="muted" />
        <Text class="flex-1 text-sm text-muted-foreground line-clamp-1">{currentSource()?.name ?? ""}</Text>
      </View>
      <If when={chips().length > 1}>
        <List
          horizontal
          each={chips()}
          keyExtractor={(c) => c.id ?? "all"}
          estimatedItemSize={80}
          class="h-12"
          contentClass="gap-2 px-3"
          scrollbar={false}
        >
          {(c) => (
            <Chip label={c().name} selected={top() === c().id} onPress={() => selectTop(c().id)} />
          )}
        </List>
      </If>
      <If when={subChips().length > 0}>
        <List
          horizontal
          each={subChips()}
          keyExtractor={(c) => c.id ?? "none"}
          estimatedItemSize={80}
          class="h-12"
          contentClass="gap-2 px-3"
          scrollbar={false}
        >
          {(c) => <Chip label={c().name} selected={sub() === c().id} onPress={() => sub.set(c().id)} />}
        </List>
      </If>
    </View>
  );

  const footer = (
    <View class="items-center p-4 pb-6">
      <If when={feed.items().length > 0 && feed.loading() && !feed.refreshing()}>
        <Spinner />
      </If>
      <If when={feed.items().length > 0 && !!feed.error()}>
        <Button label="加载失败，点此重试" variant="secondary" size="sm" onPress={feed.retry} />
      </If>
      <If when={feed.items().length > 0 && !feed.hasMore() && !feed.loading()}>
        <Text class="text-sm text-muted-foreground">没有更多了</Text>
      </If>
      <TabBarSpacer />
    </View>
  );

  const empty = (
    <View class="items-center p-8">
      <If when={feed.error()} else={<If when={feed.loading()} else={<Empty icon="film" title="这个分类下暂无影片" />}><Spinner /></If>}>
        {(error) => (
          <Empty icon="alert" title="加载失败" description={errorMessage(error())}>
            <Button label="重试" icon="refresh" variant="secondary" onPress={feed.retry} />
          </Empty>
        )}
      </If>
    </View>
  );

  return (
    <If
      when={sourcesLoaded()}
      else={
        <View class="flex-1 items-center justify-center">
          <Spinner />
        </View>
      }
    >
      <If
        when={currentSource()}
        else={
          <Empty icon="film" title="还没有添加资源站" description="添加一个苹果 CMS 采集接口后即可浏览影片" class="flex-1">
            <Button label="添加资源站" icon="plus" onPress={() => nav.push({ name: "source-add" })} />
          </Empty>
        }
      >
        <SplitLayout selection={selected()}>
        <View class="flex-1" onLayout={({ bounds }) => gridWidth.set(bounds.size.width)}>
        <List
          pullValue={pull}
          refreshIndicator={{ height: REFRESH_INDICATOR_HEIGHT }}
          each={feed.items()}
          numColumns={columns()}
          keyExtractor={(vod) => vod.id}
          estimatedItemSize={240}
          class="flex-1"
          contentClass="px-1.5"
          header={header}
          footer={footer}
          empty={empty}
          refreshing={feed.refreshing()}
          onRefresh={feed.refresh}
          onLoadMore={feed.loadMore}
        >
          {(vod) => (
            <View class="flex-1 p-1.5">
              <PosterCard
                vod={vod()}
                selected={selected()?.api === currentSource()?.api && selected()?.id === vod().id}
                onPress={() => open(vod().id, vod().name)}
              />
            </View>
          )}
        </List>
        <RefreshIndicator pull={pull} refreshing={feed.refreshing()} />
        </View>
        </SplitLayout>
      </If>
    </If>
  );
}
