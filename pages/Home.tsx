import { effect, resource, Scroll, Text, untracked, View, windowSize } from "nsh";
import type { MediaList } from "ntv-native";
import { BackdropTile, CategoryTile, PosterTile, type TileLook } from "../components/MediaTiles";
import { isTablet } from "../lib/device";
import { errorMessage } from "../lib/error";
import { nav, openMedia } from "../nav";
import { allHistory, progressCaption, progressOf } from "../store/history";
import { type Extension, fetchList, fetchLists, imageReferer, primaryExtension, refererFor } from "../store/library";
import { Button, Empty, type IconName, SectionHeader, Skeleton, Spinner, TabBarSpacer } from "../ui";

const GRADIENTS = [
  "bg-linear-to-br from-tile-orange to-tile-red",
  "bg-linear-to-br from-tile-blue to-tile-teal",
  "bg-linear-to-br from-tile-pink to-tile-purple",
  "bg-linear-to-br from-tile-red to-tile-pink",
  "bg-linear-to-br from-tile-green to-tile-teal",
  "bg-linear-to-br from-tile-purple to-tile-indigo",
];

const ICONS: Record<string, IconName> = {
  tv_domestic: "tv",
  tv_american: "clapper",
  tv_korean: "heart",
  tv_japanese: "sun",
  tv_animation: "sparkles",
  show_hot: "mic",
  genre_action: "bolt",
  genre_scifi: "rocket",
  genre_comedy: "smile",
  genre_horror: "ghost",
  genre_animation: "sparkles",
  genre_documentary: "globe",
};
const FALLBACK_ICONS: IconName[] = ["film", "clapper", "tv", "sparkles", "globe", "heart"];

function lookOf(list: MediaList, i: number): TileLook {
  return {
    gradient: GRADIENTS[i % GRADIENTS.length],
    icon: ICONS[list.id] ?? FALLBACK_ICONS[i % FALLBACK_ICONS.length],
  };
}

export function Home(props: { onReady?: () => void }) {
  const ext = primaryExtension();
  const lists = resource(() => ext, (e) => fetchLists(e));
  effect(() => {
    if (lists() || lists.error()) untracked(() => props.onReady?.());
  });
  const continuing = () => allHistory().length > 0;
  const hero = () => (continuing() ? undefined : (lists() ?? []).find((l) => l.group === "热门"));
  const categories = () => (lists() ?? []).filter((l) => l.group === "分类");
  const rows = () => (lists() ?? []).filter((l) => l.group !== "分类" && l.id !== hero()?.id);
  const openList = (list: MediaList) => nav.push({ name: "media-list", ext: ext.manifest.id, listId: list.id, title: list.title });

  return (
    <Scroll class="flex-1" scrollbar={false}>
      <View class="gap-7 pt-3">
        <If when={continuing()}>
          <ContinueRow />
        </If>
        <If when={!lists.error()} else={
          <Empty icon="alert" title="加载失败" description={errorMessage(lists.error())}>
            <View class="flex-row gap-2">
              <Button label="重试" icon="refresh" variant="secondary" onPress={() => lists.refetch()} />
              <Button label="资料来源" variant="ghost" onPress={() => nav.push({ name: "extensions" })} />
            </View>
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
                        look={lookOf(list(), i())}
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

const wideWidth = () => Math.round(windowSize().width * (isTablet ? 0.42 : 0.82));

/** Continue watching: the recently watched media as landscape cards carrying this episode's progress with the episode name and the remaining time as the caption, a tap opening the detail (whose button is "继续播放"). */
function ContinueRow() {
  return (
    <View class="gap-3">
      <SectionHeader title="继续观看" action="全部" onAction={() => nav.push({ name: "history" })} />
      <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
        <Each of={allHistory().slice(0, 10)} key={(e) => `${e.media.ext}|${e.media.id}`}>
          {(entry) => (
            <View style={{ width: wideWidth() }}>
              <BackdropTile
                media={entry().media}
                referer={refererFor(entry().media.ext)}
                caption={progressCaption(entry())}
                progress={progressOf(entry())}
                onPress={() => openMedia(entry().media.ext, entry().media)}
              />
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

function HeroRow(props: { ext: Extension; list: MediaList }) {
  const page = resource(() => props.list.id, (id) => fetchList(props.ext, id, 1));
  const width = wideWidth;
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
                    onPress={() => openMedia(props.ext.manifest.id, media())}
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
                    onPress={() => openMedia(props.ext.manifest.id, media())}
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

