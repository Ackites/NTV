// A media detail. The title, poster and backdrop from the card stand in before the information loads. There are two layouts (switching on rotation without losing the playback area's state):
//
// - portrait (a phone or an upright tablet): a large backdrop fills the top and fades into the page's base color, with the title (or logo), a line of facts and the rating badge and a line of genres centered over it;
//   the play button and action buttons follow centered below (components/playback/PlayActions) and then the seasons, the episodes and the body.
// - side column (a sideways tablet): the backdrop fills the screen, fading out from the left and the bottom, and a column on the left holds the title, the facts, the genres,
//   the synopsis (collapsed to 3 lines) and the play and action buttons, while the seasons, episodes and the rest of the body start in the lower part of the first screen over the fading backdrop.
//
// The body holds the sections the media library plugin gives in the detail: the built-in ones (synopsis, credits, stills, related) are drawn where the plugin places them (with the side column layout's synopsis already on the left)
// and the plugin's own through components/sections, with an on-demand section failing or coming up empty left out.
import { computed, effect, type JSX, resource, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { MediaDetail as Detail, Season, Section } from "ntv-native";
import { createPlaybackController } from "../components/playback/controller";
import { EpisodeRows } from "../components/playback/EpisodeRows";
import { PlayActions } from "../components/playback/PlayActions";
import { MediaRow } from "../components/MediaRow";
import { SectionBlock } from "../components/sections/SectionBlock";
import { creditsOf, ImageRow, PeopleRow } from "../components/sections/rows";
import { TextBlock } from "../components/sections/text";
import { errorMessage } from "../lib/error";
import { type MatchTarget, matchTargetOf, titleTarget } from "../lib/match/target";
import { nav } from "../nav";
import { fetchDetail, fetchRelated } from "../store/catalog";
import { type Binding, setBinding } from "../store/bindings";
import { isFavorite, toggleFavorite } from "../store/favorites";
import { lastSeasonOf } from "../store/history";
import { imageReferer, type Plugin, pluginById } from "../store/plugins";
import { type MediaRef, type MediaSnapshot, snapshotOf } from "../store/snapshot";
import { ActionButton, Artwork, Badge, Button, Empty, GUTTER_X, Page, PAGE_END, Skeleton, TABLET, wideLayout } from "../ui";
import { t, tn } from "../lib/i18n";

/** The most stills shown. */
const MAX_STILLS = 12;

/** The side column layout: the share of the screen height the information column takes on the first screen, with the start of the episodes or the body showing below it as a hint that there is more to scroll. */
const SIDE_HERO_HEIGHT = 0.84;

const POINTER_NONE = { pointerEvents: "none" } as const;

export function MediaDetail(props: MediaRef & { prefer?: Binding }) {
  const show = { catalog: props.catalog, id: props.id };
  const plugin = pluginById(props.catalog);
  const referer = plugin ? imageReferer(plugin) : null;
  const detail = resource(
    () => (plugin ? props.id : null),
    (id, { signal }) => fetchDetail(plugin!, id, signal),
  );
  const media = computed(() => detail()?.media);
  const title = computed(() => media()?.title ?? props.title);
  const backdrop = computed(() => media()?.backdrop ?? props.backdrop ?? media()?.poster ?? props.poster ?? null);
  /** The seasons of a multi-season show (a single season does not count as one). */
  const seasons = computed<Season[]>(() => {
    const list = detail()?.seasons ?? [];
    return list.length > 1 ? list : [];
  });
  /** The season the user picked. */
  const chosen = signal<number | null>(null);
  /** The current season: the one picked, otherwise the one named on opening (continue watching, the history), otherwise the one last watched and otherwise the first; null without seasons. */
  const season = computed<Season | null>(() => {
    const list = seasons();
    if (list.length === 0) return null;
    const want = chosen() ?? props.season ?? lastSeasonOf(show);
    return list.find((s) => s.number === want) ?? list[0];
  });
  /** The snapshot of this season (of the film without seasons), for the history, the downloads and the binding, using the card's information before the details load. */
  const snapshot = computed<MediaSnapshot>(() => {
    const m = media();
    if (m) return snapshotOf(props.catalog, m, season());
    return { catalog: props.catalog, id: props.id, title: props.title, poster: props.poster ?? null, backdrop: props.backdrop ?? null, year: null, rating: null };
  });
  /** The information used to match a source (title, alternative titles, year, kind, external ids, credits and this season of a multi-season show): null while loading and only the title after a failure or with the plugin gone. */
  const target = computed<MatchTarget | null>(() => {
    const d = detail();
    if (d) return matchTargetOf(d, season());
    return detail.loading() ? null : titleTarget(props.title);
  });
  // Opened from the library: the chosen source film becomes this media's (this season's) source. It waits for the details, since whether there are seasons comes from them (bindings being per season)
  let preferred = false;
  effect(() => {
    if (preferred || !props.prefer || detail.loading()) return;
    preferred = true;
    const s = snapshot();
    untracked(() => setBinding({ catalog: s.catalog, id: s.id, season: s.season ?? null }, props.prefer!));
  });
  const playback = createPlaybackController({ media: snapshot, target });

  /** The favorite button (favoriting the whole show), which needs the details loaded (to store the title and poster). It is a component since each layout carries one. */
  const Favorite = () => {
    const favorite = () => isFavorite(show);
    return (
      <ActionButton
        icon={favorite() ? "star-filled" : "star"}
        label={favorite() ? t("media.favorited") : t("media.favorite")}
        accessibilityLabel={favorite() ? t("media.unfavorite") : t("media.favorite")}
        active={favorite()}
        disabled={!media()}
        onPress={() => {
          const m = media();
          if (m) toggleFavorite(snapshotOf(props.catalog, m));
        }}
      />
    );
  };
  const hero = { title, backdrop, referer, detail: () => detail(), plugin };

  return (
    <Page title={title()} bar="overlay" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View>
          <If
            when={wideLayout()}
            else={
              <>
                <StackedHero {...hero} />
                <View class={`pt-3 ${GUTTER_X}`}>
                  <PlayActions playback={playback} align="center">
                    <Favorite />
                  </PlayActions>
                </View>
              </>
            }
          >
            <SideHero {...hero}>
              <PlayActions playback={playback} align="start">
                <Favorite />
              </PlayActions>
            </SideHero>
          </If>

          <View class={`gap-7 pt-7 ${PAGE_END}`}>
            <EpisodeRows playback={playback} seasons={seasons()} onSeason={(n) => chosen.set(n)} />
            <If when={!detail.error()} else={
              <Empty icon="alert" title={t("media.load_failed")} description={errorMessage(detail.error())}>
                <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={() => detail.refetch()} />
              </Empty>
            }>
              <If when={detail()} else={
                <If when={detail.loading()}>
                  <View class={`gap-2 ${GUTTER_X}`}>
                    <Skeleton class="h-4 w-full" />
                    <Skeleton class="h-4 w-11/12" />
                    <Skeleton class="h-4 w-2/3" />
                  </View>
                </If>
              }>
                {(d) => <DetailBody plugin={plugin!} id={props.id} detail={d()} referer={referer} overview={!wideLayout()} />}
              </If>
              <If when={detail() === null}>
                <Empty icon="film" title={t("media.not_found")} />
              </If>
            </If>
            <View class="h-6" />
          </View>
        </View>
      </Scroll>
    </Page>
  );
}

/** The data the two layouts' headers share. */
interface HeroProps {
  title: () => string;
  backdrop: () => string | null;
  referer: string | null;
  detail: () => Detail | null | undefined;
  plugin: Plugin | undefined;
}

/** The portrait header: a large backdrop (4:5 on a phone, 1:1 on an upright tablet) fading into the base color with the title, the facts and the genres centered at the bottom. */
function StackedHero(props: HeroProps) {
  return (
    <Artwork src={props.backdrop()} referer={props.referer} ratio={TABLET ? 1 : 4 / 5} class="w-full">
      <View class="absolute inset-0 bg-linear-to-b from-transparent from-40% to-background" style={POINTER_NONE} />
      <View class="absolute inset-x-0 bottom-0 items-center gap-1.5 px-6 pb-3">
        <TitleArt {...props} align="center" />
        <MetaLines {...props} align="center" />
      </View>
    </Artwork>
  );
}

/**
 * The side column header: the backdrop fills the screen (as tall as it and reaching behind the episodes and body below), fading out to the left and at the bottom,
 * with a column on the left (560 points at most) aligned low holding the title, the facts, the genres, the synopsis and the play and action buttons (children).
 */
function SideHero(props: HeroProps & { children: JSX.Element }) {
  const overview = () => props.detail()?.media.overview ?? null;
  return (
    <>
      <View class="absolute inset-x-0 top-0" style={{ height: windowSize().height, pointerEvents: "none" }}>
        <Artwork src={props.backdrop()} referer={props.referer} class="size-full" />
        <View class="absolute inset-y-0 left-0 w-3/4 bg-linear-to-r from-background from-15% via-background/70 to-transparent" />
        <View class="absolute inset-0 bg-linear-to-b from-transparent from-55% to-background" />
      </View>
      <View class="justify-end pt-[env(safe-area-inset-top)]" style={{ minHeight: Math.round(windowSize().height * SIDE_HERO_HEIGHT) }}>
        <View class={`w-1/2 max-w-[560px] gap-5 pt-20 ${GUTTER_X}`}>
          <View class="gap-2">
            <TitleArt {...props} align="start" />
            <MetaLines {...props} align="start" />
          </View>
          <If when={overview()}>{(text) => <TextBlock text={text()} lines={3} flush />}</If>
          {props.children}
        </View>
      </View>
    </>
  );
}

/** The title: a logo on a transparent background when there is one and large bold text otherwise. */
function TitleArt(props: HeroProps & { align: "center" | "start" }) {
  const start = () => props.align === "start";
  return (
    <If
      when={props.detail()?.media.logo}
      else={
        <Text
          class={`font-bold text-foreground line-clamp-2 ${start() ? "text-[40px] leading-[46px]" : "text-[32px] leading-[38px] text-center"}`}
        >
          {props.title()}
        </Text>
      }
    >
      {(logo) => (
        <View accessibilityLabel={props.title()} class={start() ? "h-28 w-full max-w-[400px]" : "h-24 w-4/5 items-center"}>
          <Artwork src={logo()} referer={props.referer} fit="contain" position={start() ? "left bottom" : undefined} class="size-full" />
        </View>
      )}
    </If>
  );
}

/** The facts line (year · country or region · runtime or episode count with the rating badge) and the genres line, which only appear once the details load. */
function MetaLines(props: HeroProps & { align: "center" | "start" }) {
  const start = () => props.align === "start";
  return (
    <If when={props.detail()}>
      {(d) => (
        <>
          <View class={`flex-row flex-wrap items-center gap-x-2 gap-y-1 ${start() ? "" : "justify-center"}`}>
            <Text class="text-[15px] text-muted-foreground line-clamp-1">{metaLine(d())}</Text>
            <If when={d().media.rating}>
              {(rating) => <Badge label={`${props.plugin?.manifest.name ?? ""} ${rating().toFixed(1)}`} variant="outline" />}
            </If>
          </View>
          <If when={d().genres.length > 0}>
            <Text class={`text-[13px] text-muted-foreground line-clamp-1 ${start() ? "" : "text-center"}`}>
              {d().genres.slice(0, 4).join(" / ")}
            </Text>
          </If>
        </>
      )}
    </If>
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
  const length = d.episodeCount ? tn("media.episodes", d.episodeCount) : d.runtime;
  return [d.media.year, d.countries.slice(0, 2).join(" "), length].filter(Boolean).join(" · ");
}

/** The body: the detail's sections in order, filling the page width and leaving the page margins themselves; an `overview` of false draws no synopsis (the side column layout has it on the left). */
function DetailBody(props: { plugin: Plugin; id: string; detail: Detail; referer: string | null; overview: boolean }) {
  return (
    <View class="gap-7">
      <Each of={props.detail.sections} key={(s) => s.id}>
        {(section) => <DetailSection {...props} section={section()} />}
      </Each>
    </View>
  );
}

/** One section: a built-in one uses the detail's own data (hidden without any) and a plugin's goes to SectionBlock, with a default title when none is given. */
function DetailSection(props: { plugin: Plugin; id: string; detail: Detail; referer: string | null; overview: boolean; section: Section }) {
  const d = props.detail;
  const title = (fallback: string) => props.section.title || fallback;
  const people = computed(() => creditsOf(props.detail));
  switch (props.section.builtin) {
    case "overview":
      return (
        <If when={props.overview ? d.media.overview : null}>
          {(text) => <TextBlock title={props.section.title || undefined} text={text()} />}
        </If>
      );
    case "people":
      return (
        <If when={people().length > 0}>
          <PeopleRow title={title(t("sections.cast"))} people={people()} referer={props.referer} />
        </If>
      );
    case "stills":
      return (
        <If when={d.backdrops.length > 0}>
          <ImageRow title={title(t("sections.stills"))} images={d.backdrops.slice(0, MAX_STILLS)} referer={props.referer} />
        </If>
      );
    case "related":
      return <RelatedRow plugin={props.plugin} id={props.id} title={title(t("sections.related"))} />;
    default:
      return <SectionBlock plugin={props.plugin} section={props.section} quiet />;
  }
}

