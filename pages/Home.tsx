import { resource, Scroll, Text, View, windowSize } from "nsh";
import type { MediaList } from "ntv-native";
import { BackdropTile, CategoryTile, PosterTile, type TileLook } from "../components/MediaTiles";
import { isTablet } from "../lib/device";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { type Extension, fetchList, fetchLists, imageReferer, primaryExtension } from "../store/library";
import { Button, Empty, LargeTitle, SectionHeader, Skeleton, Spinner, TabBarSpacer } from "../ui";

const LOOKS: Record<string, TileLook> = {
  tv_domestic: { gradient: "bg-linear-to-br from-tile-orange to-tile-red", icon: "tv" },
  tv_american: { gradient: "bg-linear-to-br from-tile-blue to-tile-teal", icon: "tv" },
  tv_korean: { gradient: "bg-linear-to-br from-tile-pink to-tile-purple", icon: "tv" },
  tv_japanese: { gradient: "bg-linear-to-br from-tile-red to-tile-pink", icon: "tv" },
  tv_animation: { gradient: "bg-linear-to-br from-tile-green to-tile-teal", icon: "sparkles" },
  show_hot: { gradient: "bg-linear-to-br from-tile-purple to-tile-indigo", icon: "mic" },
};
const FALLBACK_LOOKS: TileLook[] = Object.values(LOOKS);

export function Home() {
  const ext = primaryExtension();
  const lists = resource(() => ext, (e) => fetchLists(e));
  const hero = () => (lists() ?? []).find((l) => l.group === "热门");
  const categories = () => (lists() ?? []).filter((l) => l.group === "分类");
  const rows = () => (lists() ?? []).filter((l) => l.group !== "分类" && l.id !== hero()?.id);
  const openList = (list: MediaList) => nav.push({ name: "media-list", ext: ext.manifest.id, listId: list.id, title: list.title });

  return (
    <Scroll class="flex-1">
      <View class="gap-7">
        <LargeTitle title="首页" class="pt-2" />
        <If when={!lists.error()} else={
          <Empty icon="alert" title="加载失败" description={errorMessage(lists.error())}>
            <Button label="重试" icon="refresh" variant="secondary" onPress={() => lists.refetch()} />
          </Empty>
        }>
          <If when={lists()} else={<View class="items-center p-8"><Spinner /></View>}>
            <If when={hero()}>{(list) => <HeroRow ext={ext} list={list()} />}</If>
            <If when={categories().length > 0}>
              <View class="gap-3">
                <SectionHeader title="分类" />
                <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
                  <Each of={categories()} key={(l) => l.id}>
                    {(list, i) => (
                      <CategoryTile
                        title={list().title}
                        look={LOOKS[list().id] ?? FALLBACK_LOOKS[i() % FALLBACK_LOOKS.length]}
                        class={isTablet ? "w-48" : "w-36"}
                        onPress={() => openList(list())}
                      />
                    )}
                  </Each>
                </Scroll>
              </View>
            </If>
            <Each of={rows()} key={(l) => l.id}>
              {(list) => <PosterRow ext={ext} list={list()} onMore={() => openList(list())} />}
            </Each>
          </If>
        </If>
        <TabBarSpacer />
      </View>
    </Scroll>
  );
}

function HeroRow(props: { ext: Extension; list: MediaList }) {
  const page = resource(() => props.list.id, (id) => fetchList(props.ext, id, 1));
  const width = () => Math.round(windowSize().width * (isTablet ? 0.42 : 0.82));
  return (
    <View class="gap-3">
      <SectionHeader title={props.list.title} />
      <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
        <If when={page()} else={<Skeleton class="rounded-[12px]" style={{ width: width(), aspectRatio: 16 / 9 }} />}>
          {(p) => (
            <Each of={p().items.slice(0, 10)} key={(m) => m.id}>
              {(media) => (
                <View style={{ width: width() }}>
                  <BackdropTile
                    media={media()}
                    referer={imageReferer(props.ext)}
                    onPress={() => nav.push({ name: "media", ext: props.ext.manifest.id, ...pick(media()) })}
                  />
                </View>
              )}
            </Each>
          )}
        </If>
      </Scroll>
    </View>
  );
}

function PosterRow(props: { ext: Extension; list: MediaList; onMore: () => void }) {
  const page = resource(
    () => props.list.id,
    (id) =>
      fetchList(props.ext, id, 1).catch((e) => {
        console.warn(`榜单 ${props.list.title} 加载失败：${errorMessage(e)}`);
        throw e;
      }),
  );
  const tile = isTablet ? "w-36" : "w-28";
  return (
    <View class="gap-3">
      <SectionHeader title={props.list.title} onAction={props.onMore} />
      <If
        when={!page.error()}
        else={
          <View class="flex-row items-center gap-3 px-4">
            <Text class="flex-1 text-[15px] text-muted-foreground">这一排加载失败</Text>
            <Button label="重试" size="sm" variant="secondary" onPress={() => page.refetch()} />
          </View>
        }
      >
        <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
          <If
            when={page()}
            else={
              <Each of={[0, 1, 2, 3]}>{() => <Skeleton class={`${tile} h-48 rounded-[10px]`} />}</Each>
            }
          >
            {(p) => (
              <Each of={p().items} key={(m) => m.id}>
                {(media) => (
                  <PosterTile
                    media={media()}
                    referer={imageReferer(props.ext)}
                    class={tile}
                    onPress={() => nav.push({ name: "media", ext: props.ext.manifest.id, ...pick(media()) })}
                  />
                )}
              </Each>
            )}
          </If>
        </Scroll>
      </If>
    </View>
  );
}

const pick = (m: { id: string; title: string; poster?: string | null; backdrop?: string | null }) => ({
  id: m.id,
  title: m.title,
  poster: m.poster ?? null,
  backdrop: m.backdrop ?? null,
});
