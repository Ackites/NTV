// and the plugin's own through components/sections, with an on-demand section failing or coming up empty left out.
import { resource, Scroll, signal, Text, View } from "nsh";
import type { MediaDetail as Detail, Season, Section } from "ntv-native";
import { PlaybackSection } from "../components/PlaybackSection";
import { SectionBlock } from "../components/sections/SectionBlock";
import { ImageRow, PeopleRow } from "../components/sections/rows";
import { TextBlock } from "../components/sections/text";
import { isTablet } from "../lib/device";
import { errorMessage } from "../lib/error";
import { type MatchTarget, matchTargetOf, titleTarget } from "../lib/match/target";
import { nav } from "../nav";
import { isFavorite, toggleFavorite } from "../store/favorites";
import { lastSeasonOf } from "../store/history";
import { MediaRow } from "../components/MediaRow";
import { fetchDetail, fetchRelated } from "../store/catalog";
import { imageReferer, type Plugin, pluginById } from "../store/plugins";
import { type MediaRef, type MediaSnapshot, snapshotOf } from "../store/snapshot";
import { ActionButton, Artwork, Badge, Button, Empty, Page, Skeleton } from "../ui";

/** The most stills shown. */
const MAX_STILLS = 12;

export function MediaDetail(props: MediaRef) {
  const show = { catalog: props.catalog, id: props.id };
  const plugin = pluginById(props.catalog);
  const referer = plugin ? imageReferer(plugin) : null;
  const detail = resource(
    () => (plugin ? props.id : null),
    (id, { signal }) => fetchDetail(plugin!, id, signal),
  );
  const media = () => detail()?.media;
  const title = () => media()?.title ?? props.title;
  const backdrop = () => media()?.backdrop ?? props.backdrop ?? media()?.poster ?? props.poster ?? null;
  /** The seasons of a multi-season show (a single season does not count as one). */
  const seasons = (): Season[] => {
    const list = detail()?.seasons ?? [];
    return list.length > 1 ? list : [];
  };
  /** The season the user picked. */
  const chosen = signal<number | null>(null);
  /** The current season: the one picked, otherwise the one named on opening (continue watching, the history), otherwise the one last watched and otherwise the first; null without seasons. */
  const season = (): Season | null => {
    const list = seasons();
    if (list.length === 0) return null;
    const want = chosen() ?? props.season ?? lastSeasonOf(show);
    return list.find((s) => s.number === want) ?? list[0];
  };
  /** The snapshot of this season (of the film without seasons), for the history, the downloads and the binding, using the card's information before the details load. */
  const snapshot = (): MediaSnapshot => {
    const m = media();
    if (m) return snapshotOf(props.catalog, m, season());
    return { catalog: props.catalog, id: props.id, title: props.title, poster: props.poster ?? null, backdrop: props.backdrop ?? null, year: null, rating: null };
  };
  const favorite = () => isFavorite(show);
  /** The information used to match a source (title, alternative titles, year, kind, external ids, credits and this season of a multi-season show): null while loading and only the title after a failure or with the plugin gone. */
  const target = (): MatchTarget | null => {
    const d = detail();
    if (d) return matchTargetOf(d, season());
    return detail.loading() ? null : titleTarget(props.title);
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
          <PlaybackSection media={snapshot()} target={target()} seasons={seasons()} onSeason={(n) => chosen.set(n)}>
            {/* 资料加载出来才能收藏（要存片名与海报） */}
            <ActionButton
              icon={favorite() ? "star-filled" : "star"}
              label={favorite() ? "已收藏" : "收藏"}
              accessibilityLabel={favorite() ? "取消收藏" : "收藏"}
              active={favorite()}
              disabled={!media()}
              onPress={() => {
                const m = media();
                if (m) toggleFavorite(snapshotOf(props.catalog, m));
              }}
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
              {(d) => <DetailBody plugin={plugin!} id={props.id} detail={d()} referer={referer} />}
            </If>
            <If when={detail() === null}>
              <Empty icon="film" title="没有找到这部影视的资料" />
            </If>
          </If>
          <View class="h-6" />
        </View>
      </Scroll>
    </Page>
  );
}

/** The related items: the row stays hidden when the plugin offers none, fails or comes up empty. */
function RelatedRow(props: { plugin: Plugin; id: string; title: string }) {
  const items = resource(() => props.id, (id, { signal }) => fetchRelated(props.plugin, id, signal));
  return (
    <If when={!items.error() && (items()?.length ?? 1) > 0}>
      <MediaRow title={props.title} plugin={props.plugin} items={items()} />
    </If>
  );
}

/** Year · country or region · runtime or episode count (the genres on their own line). */
function metaLine(d: Detail): string {
  const length = d.episodeCount ? `${d.episodeCount} 集` : d.runtime;
  return [d.media.year, d.countries.slice(0, 2).join(" "), length].filter(Boolean).join(" · ");
}

function DetailBody(props: { plugin: Plugin; id: string; detail: Detail; referer: string | null }) {
  return (
    <View class="-mx-4 gap-7">
      <Each of={props.detail.sections} key={(s) => s.id}>
        {(section) => <DetailSection {...props} section={section()} />}
      </Each>
    </View>
  );
}

/** One section: a built-in one uses the detail's own data (hidden without any) and a plugin's goes to SectionBlock, with a default title when none is given. */
function DetailSection(props: { plugin: Plugin; id: string; detail: Detail; referer: string | null; section: Section }) {
  const d = props.detail;
  const title = (fallback: string) => props.section.title || fallback;
  const people = () => [...d.directors.map((p) => ({ ...p, role: p.role ?? "导演" })), ...d.cast];
  switch (props.section.builtin) {
    case "overview":
      return <If when={d.media.overview}>{(text) => <TextBlock title={props.section.title || undefined} text={text()} />}</If>;
    case "people":
      return (
        <If when={people().length > 0}>
          <PeopleRow title={title("演职员")} people={people()} referer={props.referer} />
        </If>
      );
    case "stills":
      return (
        <If when={d.backdrops.length > 0}>
          <ImageRow title={title("剧照")} images={d.backdrops.slice(0, MAX_STILLS)} referer={props.referer} />
        </If>
      );
    case "related":
      return <RelatedRow plugin={props.plugin} id={props.id} title={title("相关推荐")} />;
    default:
      return <SectionBlock plugin={props.plugin} section={props.section} quiet />;
  }
}
