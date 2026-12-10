// A media detail. The title, poster and backdrop from the card stand in before the information loads. Two layouts switch on rotation without losing playback state:
// - portrait (phone / upright tablet): large backdrop fading into background with centered title, facts, genres, PlayActions, then seasons/episodes and body.
// - side column (sideways tablet): full-screen backdrop fading from left and bottom with a left column holding title, facts, genres, 3-line synopsis and PlayActions.
// The body draws the plugin's sections in order (built-in sections use detail's own data; failed/empty on-demand sections stay hidden).
import { computed, effect, type JSX, resource, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { MediaDetail as Detail, Season, Section } from "ntv-native";
import { MediaRow } from "../components/MediaRow";
import { createPlaybackController } from "../components/playback/controller";
import { EpisodeRows } from "../components/playback/EpisodeRows";
import { PlayActions } from "../components/playback/PlayActions";
import { creditsOf, ImageRow, PeopleRow } from "../components/sections/rows";
import { SectionBlock } from "../components/sections/SectionBlock";
import { TextBlock } from "../components/sections/text";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { type MatchTarget, matchTargetOf, titleTarget } from "../lib/match/target";
import { nav } from "../nav";
import { type Binding, setBinding } from "../store/bindings";
import { fetchDetail, fetchRelated } from "../store/catalog";
import { isFavorite, toggleFavorite } from "../store/favorites";
import { lastSeasonOf } from "../store/history";
import { imageReferer, type Plugin, pluginById } from "../store/plugins";
import { type MediaRef, type MediaSnapshot, snapshotOf } from "../store/snapshot";
import { ActionButton, Artwork, Badge, Button, Empty, GUTTER_X, Page, PAGE_END, Skeleton, TABLET, wideLayout } from "../ui";

/** The most stills shown. */
const MAX_STILLS = 12;

/** Side column layout: share of screen height the info column takes so the start of episodes/body hints there is more to scroll. */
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
  const chosen = signal<number | null>(null);
  /** The current season: chosen, then opened-on, then last watched, then first; null without seasons. */
  const season = computed<Season | null>(() => {
    const list = seasons();
    if (list.length === 0) return null;
    const want = chosen() ?? props.season ?? lastSeasonOf(show);
    return list.find((s) => s.number === want) ?? list[0];
  });
  /** Snapshot for history, downloads and bindings, falling back to card info before details load. */
  const snapshot = computed<MediaSnapshot>(() => {
    const m = media();
    if (m) return snapshotOf(props.catalog, m, season());
    return { catalog: props.catalog, id: props.id, title: props.title, poster: props.poster ?? null, backdrop: props.backdrop ?? null, year: null, rating: null };
  });
  /** Match target for source lookup: null while loading, title-only on failure or missing plugin. */
  const target = computed<MatchTarget | null>(() => {
    const d = detail();
    if (d) return matchTargetOf(d, season());
    return detail.loading() ? null : titleTarget(props.title);
  });
  // Opened from the library: wait for details so multi-season binding targets the right season
  let preferred = false;
  effect(() => {
    if (preferred || !props.prefer || detail.loading()) return;
    preferred = true;
    const s = snapshot();
    untracked(() => setBinding({ catalog: s.catalog, id: s.id, season: s.season ?? null }, props.prefer!));
  });
  const playback = createPlaybackController({ media: snapshot, target });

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
                <Artwork src={backdrop()} referer={referer} ratio={TABLET ? 1 : 4 / 5} class="w-full">
                  <View class="absolute inset-0 bg-linear-to-b from-transparent from-40% to-background" style={POINTER_NONE} />
                  <View class="absolute inset-x-0 bottom-0 items-center gap-1.5 px-6 pb-3">
                    <HeroHeading {...hero} align="center" />
                  </View>
                </Artwork>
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
            <If
              when={!detail.error()}
              else={
                <Empty icon="alert" title={t("media.load_failed")} description={errorMessage(detail.error())}>
                  <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={() => detail.refetch()} />
                </Empty>
              }
            >
              <If
                when={detail()}
                else={
                  <If when={detail.loading()}>
                    <View class={`gap-2 ${GUTTER_X}`}>
                      <Skeleton class="h-4 w-full" />
                      <Skeleton class="h-4 w-11/12" />
                      <Skeleton class="h-4 w-2/3" />
                    </View>
                  </If>
                }
              >
                {(d) => (
                  <View class="gap-7">
                    <Each of={d().sections} key={(s) => s.id}>
                      {(section) => (
                        <DetailSection
                          plugin={plugin!}
                          id={props.id}
                          detail={d()}
                          referer={referer}
                          overview={!wideLayout()}
                          section={section()}
                        />
                      )}
                    </Each>
                  </View>
                )}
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

interface HeroProps {
  title: () => string;
  backdrop: () => string | null;
  referer: string | null;
  detail: () => Detail | null | undefined;
  plugin: Plugin | undefined;
}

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
            <HeroHeading {...props} align="start" />
          </View>
          <If when={overview()}>{(text) => <TextBlock text={text()} lines={3} flush />}</If>
          {props.children}
        </View>
      </View>
    </>
  );
}

/** Logo (or bold title), facts + rating badge, and genres line shared by stacked and side heroes. */
function HeroHeading(props: HeroProps & { align: "center" | "start" }) {
  const start = () => props.align === "start";
  return (
    <>
      <If
        when={props.detail()?.media.logo}
        else={
          <Text class={`font-bold text-foreground line-clamp-2 ${start() ? "text-[40px] leading-[46px]" : "text-[32px] leading-[38px] text-center"}`}>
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
      <If when={props.detail()}>
        {(d) => {
          const length = () => (d().episodeCount ? tn("media.episodes", d().episodeCount!) : d().runtime);
          const meta = () => [d().media.year, d().countries.slice(0, 2).join(" "), length()].filter(Boolean).join(" · ");
          return (
            <>
              <View class={`flex-row flex-wrap items-center gap-x-2 gap-y-1 ${start() ? "" : "justify-center"}`}>
                <Text class="text-[15px] text-muted-foreground line-clamp-1">{meta()}</Text>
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
          );
        }}
      </If>
    </>
  );
}

/** Related items row: stays hidden when the plugin offers none, fails or comes up empty. */
function RelatedRow(props: { plugin: Plugin; id: string; title: string }) {
  const items = resource(() => props.id, (id, { signal }) => fetchRelated(props.plugin, id, signal));
  return (
    <If when={!items.error() && (items()?.length ?? 1) > 0}>
      <MediaRow title={props.title} plugin={props.plugin} items={items()} />
    </If>
  );
}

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
