import { resource, Scroll, signal, Text, View } from "nsh";
import type { MediaDetail as Detail, Person } from "ntv-native";
import { PlaybackSection } from "../components/PlaybackSection";
import { isTablet } from "../lib/device";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { isFavorite, toggleFavorite } from "../store/favorites";
import { MediaRow } from "../components/MediaRow";
import { fetchDetail, fetchRelated } from "../store/catalog";
import { imageReferer, type Plugin, pluginById } from "../store/plugins";
import { type MediaRef, type MediaSnapshot, snapshotOf } from "../store/snapshot";
import { ActionButton, Artwork, Badge, Button, Empty, Page, SectionHeader, Skeleton } from "../ui";

const OVERVIEW_FOLD_LENGTH = 90;

export function MediaDetail(props: MediaRef) {
  const plugin = pluginById(props.catalog);
  const referer = plugin ? imageReferer(plugin) : null;
  const detail = resource(
    () => (plugin ? props.id : null),
    (id) => fetchDetail(plugin!, id),
  );
  const media = () => detail()?.media;
  const title = () => media()?.title ?? props.title;
  const backdrop = () => media()?.backdrop ?? props.backdrop ?? media()?.poster ?? props.poster ?? null;
  const snapshot = (): MediaSnapshot => {
    const m = media();
    if (m) return snapshotOf(props.catalog, m);
    return { catalog: props.catalog, id: props.id, title: props.title, poster: props.poster ?? null, backdrop: props.backdrop ?? null, year: null, rating: null };
  };
  const favorite = () => isFavorite(props);
  const target = () => {
    const m = media();
    if (m) return { title: m.title, year: m.year ?? null };
    return detail.loading() ? null : { title: props.title, year: null };
  };

  return (
    <Page title={title()} bar="overlay" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <Artwork src={backdrop()} referer={referer} ratio={isTablet ? 16 / 9 : 4 / 5} class="w-full">
          <View class="absolute inset-0 bg-linear-to-b from-transparent from-40% to-background" style={{ pointerEvents: "none" }} />
          <View class="absolute inset-x-0 bottom-0 items-center gap-1.5 px-6 pb-3">
            <If
              when={media()?.logo}
              else={<Text class="text-[32px] leading-[38px] font-bold text-foreground text-center line-clamp-2">{title()}</Text>}
            >
              {(logo) => (
                <View accessibilityLabel={title()} class="h-24 w-4/5 items-center">
                  <Artwork src={logo()} referer={referer} fit="contain" class="size-full" />
                </View>
              )}
            </If>
            <If when={detail()}>
              {(d) => (
                <>
                  <View class="flex-row flex-wrap items-center justify-center gap-x-2 gap-y-1">
                    <Text class="text-[15px] text-muted-foreground line-clamp-1">{metaLine(d())}</Text>
                    <If when={d().media.rating}>
                      {(rating) => <Badge label={`${plugin?.manifest.name ?? ""} ${rating().toFixed(1)}`} variant="outline" />}
                    </If>
                  </View>
                  <If when={d().genres.length > 0}>
                    <Text class="text-[13px] text-muted-foreground text-center line-clamp-1">{d().genres.slice(0, 4).join(" / ")}</Text>
                  </If>
                </>
              )}
            </If>
          </View>
        </Artwork>

        <View class="gap-7 px-4 pt-3 pb-[env(safe-area-inset-bottom)]">
          <PlaybackSection media={snapshot()} target={target()}>
            {/* 资料加载出来才能收藏（要存片名与海报） */}
            <ActionButton
              icon={favorite() ? "star-filled" : "star"}
              label={favorite() ? "已收藏" : "收藏"}
              accessibilityLabel={favorite() ? "取消收藏" : "收藏"}
              active={favorite()}
              disabled={!media()}
              onPress={() => toggleFavorite(snapshot())}
            />
          </PlaybackSection>
          <If when={!detail.error()} else={
            <Empty icon="alert" title="资料加载失败" description={errorMessage(detail.error())}>
              <Button label="重试" icon="refresh" variant="secondary" onPress={() => detail.refetch()} />
            </Empty>
          }>
            <If when={detail()} else={
              <If when={detail.loading()}>
                <View class="gap-2">
                  <Skeleton class="h-4 w-full" />
                  <Skeleton class="h-4 w-11/12" />
                  <Skeleton class="h-4 w-2/3" />
                </View>
              </If>
            }>
              {(d) => <DetailBody detail={d()} referer={referer} />}
            </If>
            <If when={detail() === null}>
              <Empty icon="film" title="没有找到这部影视的资料" />
            </If>
          </If>
          <If when={plugin}>{(p) => <RelatedRow plugin={p()} id={props.id} />}</If>
          <View class="h-6" />
        </View>
      </Scroll>
    </Page>
  );
}

/** The related items: the row stays hidden when the plugin offers none, fails or comes up empty. */
function RelatedRow(props: { plugin: Plugin; id: string }) {
  const items = resource(() => props.id, (id) => fetchRelated(props.plugin, id));
  return (
    <If when={!items.error() && (items()?.length ?? 1) > 0}>
      <View class="-mx-4">
        <MediaRow title="相关推荐" plugin={props.plugin} items={items()} />
      </View>
    </If>
  );
}

/** Year · country or region · runtime or episode count (the genres on their own line). */
function metaLine(d: Detail): string {
  const length = d.episodeCount ? `${d.episodeCount} 集` : d.runtime;
  return [d.media.year, d.countries.slice(0, 2).join(" "), length].filter(Boolean).join(" · ");
}

function DetailBody(props: { detail: Detail; referer: string | null }) {
  const expanded = signal(false);
  const overview = () => props.detail.media.overview ?? "";
  const people = () => [...props.detail.directors.map((p) => ({ ...p, role: p.role ?? "导演" })), ...props.detail.cast];
  return (
    <>
      <If when={overview()}>
        <View class="gap-1">
          <Text class="text-[15px] leading-[22px] text-foreground" style={{ numberOfLines: expanded() ? 0 : 4 }} onPress={() => expanded.update((e) => !e)}>
            {overview()}
          </Text>
          <If when={overview().length > OVERVIEW_FOLD_LENGTH}>
            <Text class="text-[15px] font-semibold text-muted-foreground" onPress={() => expanded.update((e) => !e)}>
              {expanded() ? "收起" : "更多"}
            </Text>
          </If>
        </View>
      </If>

      <If when={people().length > 0}>
        <View class="-mx-4 gap-3">
          <SectionHeader title="演职员" />
          <Scroll horizontal scrollbar={false} contentClass="flex-row gap-4 px-4">
            <Each of={people()} key={(p, i) => `${p.name}-${i}`}>
              {(person) => <PersonTile person={person()} referer={props.referer} />}
            </Each>
          </Scroll>
        </View>
      </If>

      <If when={props.detail.backdrops.length > 0}>
        <View class="-mx-4 gap-3">
          <SectionHeader title="剧照" />
          <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
            <Each of={props.detail.backdrops.slice(0, 12)}>
              {(src) => <Artwork src={src()} referer={props.referer} ratio={16 / 9} class="w-60 rounded-[10px]" />}
            </Each>
          </Scroll>
        </View>
      </If>
    </>
  );
}

function PersonTile(props: { person: Person; referer: string | null }) {
  return (
    <View class="w-20 items-center gap-1.5">
      <Artwork src={props.person.avatar} referer={props.referer} ratio={1} class="w-20 rounded-full" />
      <Text class="text-[13px] text-foreground text-center line-clamp-1">{props.person.name}</Text>
      <Text class="text-[11px] text-muted-foreground text-center line-clamp-1">{props.person.role ?? " "}</Text>
    </View>
  );
}
