// The home page (the media library): no page title, starting straight with the content, whose order the sections of the media library plugin's catalog.home() decide while the framework draws them with its own components (components/sections):
// The first row is "继续观看" (the playback history as landscape cards with progress) and without a history the first hero section's large still cards take its place (with a history it becomes a row of small landscape cards);
// with a history or favorites a row of "猜你喜欢" follows (composed from the related items) and the other sections come in the plugin's order (poster rows, landscape rows, category tiles and so on),
// a section with a ranking opening it from the heading.
import { computed, effect, resource, Scroll, untracked, View } from "nsh";
import { BackdropTile } from "../components/MediaTiles";
import { MediaRow, ScrollRow, wideWidth } from "../components/MediaRow";
import { PinnedCatalogBlock } from "../components/PinnedCatalogBlock";
import { SectionBlock } from "../components/sections/SectionBlock";
import { SectionsSkeleton } from "../components/sections/SectionsSkeleton";
import { StremioCatalogRow } from "../components/stremio/StremioCatalogRow";
import { errorMessage } from "../lib/error";
import { nav, openMedia } from "../nav";
import { mergeRelated } from "../lib/recommend";
import { discoverableStremioCatalogs } from "../lib/stremio-catalog";
import { fetchHome, fetchRelated, pinnedCatalogs, primaryCatalog, secondaryCatalogs } from "../store/catalog";
import { allFavorites } from "../store/favorites";
import { allHistory, hasHistory, progressCaption, progressOf } from "../store/history";
import { type Plugin, refererFor } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { mediaKeyOf } from "../store/snapshot";
import { addonByInstanceId } from "../store/stremio";
import { enabledPinnedStremioCatalogs } from "../store/stremio-catalogs";
import { Button, Chip, Empty, FORM, GAP, gutterX, isTv, TabBarSpacer } from "../ui";
import { t } from "../lib/i18n";

/**
 * `onReady`: called once the home sections have loaded or failed and the first screen can be drawn (the launch fade in waits for it); a later reload calls it again and the caller takes only the first.
 * `topInset`: the height (points) left free above the content, since a tablet's top bar floats over it with the first row starting below and scrolling up underneath.
 */
export function Home(props: { onReady?: () => void; topInset?: number }) {
  const plugin = primaryCatalog();
  const primaryUsable = computed(() => isConfigured(plugin));
  // Ignore orphaned or disabled pinned entries so launch readiness and primary fallback only count active pinned rows.
  const pinnedNtv = computed(() => pinnedCatalogs());
  const pinnedStremio = computed(() =>
    enabledPinnedStremioCatalogs().filter((c) => addonByInstanceId(c.instanceId)?.enabled === true),
  );
  const hasPinned = computed(() => pinnedNtv().length > 0 || pinnedStremio().length > 0);
  // Suppress an unconfigured primary catalog (e.g., TMDB without a token) only when active pinned rows populate Home.
  const showPrimary = computed(() => primaryUsable() || !hasPinned());
  const sections = resource(
    () => (showPrimary() ? plugin : null),
    (p, { signal }) => fetchHome(p, signal),
  );
  const hasSecondaryCatalogs = computed(() => secondaryCatalogs().length > 0);
  const hasDiscoverableStremio = computed(() => discoverableStremioCatalogs().length > 0);
  const markReady = () => props.onReady?.();

  effect(() => {
    if (sections() || sections.error()) untracked(markReady);
  });
  /** With a playback history the first row is "继续观看" and the hero sections fall back to rows of small landscape cards. */
  const hero = computed(() => (hasHistory() ? undefined : (sections() ?? []).find((s) => s.layout === "hero")));
  const rest = computed(() => {
    const h = hero();
    return (sections() ?? []).filter((s) => s.id !== h?.id);
  });
  const containerStyle = computed(() => ({ paddingTop: props.topInset ?? 12 }));
  const tv = isTv();

  return (
    <Scroll class="flex-1" scrollbar={FORM === "desktop"}>
      <View class={GAP.section} style={containerStyle()}>
        <If when={hasSecondaryCatalogs() || hasDiscoverableStremio()}>
          <If
            when={hasSecondaryCatalogs()}
            else={
              <View class={`flex-row items-center justify-end ${gutterX()}`}>
                <Button
                  label={t("stremio.discover")}
                  icon="globe"
                  size="sm"
                  variant="secondary"
                  onPress={() => nav.push({ name: "stremio-discover" })}
                />
              </View>
            }
          >
            <Scroll
              horizontal
              scrollbar={false}
              fadingEdgeLength={20}
              contentClass={tv ? `flex-row items-center gap-2 ${gutterX()} py-2` : `flex-row items-center gap-2 ${gutterX()}`}
            >
              <Each of={secondaryCatalogs()} key={(p) => p.manifest.id}>
                {(cat) => (
                  <Chip
                    label={cat().manifest.name}
                    onPress={() =>
                      nav.push({ name: "catalog-browse", catalog: cat().manifest.id, title: cat().manifest.name })
                    }
                  />
                )}
              </Each>
              <If when={hasDiscoverableStremio()}>
                <Button
                  label={t("stremio.discover")}
                  icon="globe"
                  size="sm"
                  variant="secondary"
                  onPress={() => nav.push({ name: "stremio-discover" })}
                />
              </If>
            </Scroll>
          </If>
        </If>
        <If when={hasHistory()}>
          <ContinueRow />
        </If>
        <If when={showPrimary()}>
          <If when={primaryUsable()}>
            <GuessRow plugin={plugin} />
          </If>
          <If
            when={!sections.error()}
            else={
              <If when={!hasPinned()}>
                <Empty icon="alert" title={t("common.load_failed")} description={errorMessage(sections.error())}>
                  <View class="flex-row gap-2">
                    <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={() => sections.refetch()} />
                    <Button label={t("mine.plugins")} variant="ghost" onPress={() => nav.push({ name: "plugins" })} />
                  </View>
                </Empty>
              </If>
            }
          >
            {/* The first load shows the page's own shape as placeholders (the hero row only where it would be drawn), not a spinner in an empty screen */}
            <If when={sections()} else={<If when={!hasPinned()}><SectionsSkeleton hero={!hasHistory()} /></If>}>
              <If when={hero()}>{(section) => <SectionBlock plugin={plugin} section={section()} wide />}</If>
              <Each of={rest()} key={(s) => s.id}>
                {(section) => <SectionBlock plugin={plugin} section={section()} />}
              </Each>
            </If>
          </If>
        </If>
        <Each of={pinnedNtv()} key={(p) => p.manifest.id}>
          {(cat) => <PinnedCatalogBlock catalog={cat()} onSettled={markReady} />}
        </Each>
        <Each of={pinnedStremio()} key={(c) => c.key}>
          {(catalog) => <StremioCatalogRow catalog={catalog()} onSettled={markReady} />}
        </Each>
        <TabBarSpacer />
      </View>
    </Scroll>
  );
}

/** Continue watching: the recently watched media as landscape cards carrying this episode's progress with the episode name and the remaining time as the caption, a tap opening the detail (whose button is "继续播放"). */
function ContinueRow() {
  const recent = computed(() => allHistory().slice(0, 10));
  const cardStyle = computed(() => ({ width: wideWidth() }));
  return (
    <ScrollRow title={t("home.continue")} action={t("common.all")} onMore={() => nav.push({ name: "history" })}>
      <Each of={recent()} key={(e) => mediaKeyOf(e.media)}>
        {(entry) => (
          <View style={cardStyle()}>
            <BackdropTile
              media={entry().media}
              referer={refererFor(entry().media.catalog)}
              caption={progressCaption(entry())}
              progress={progressOf(entry())}
              onPress={() => openMedia(entry().media.catalog, entry().media)}
            />
          </View>
        )}
      </Each>
    </ScrollRow>
  );
}

/** The recommendations take the related items of this many recently watched (then favorited) media. */
const GUESS_SEEDS = 3;

/** The most recommendations in the row. */
const GUESS_LIMIT = 20;

/** The ids of the watched and favorited media in the home source, most recently watched first and the favorites after. */
function watchedIds(catalog: string, limit?: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const collect = (list: readonly { media: { catalog: string; id: string } }[]) => {
    for (let i = 0; i < list.length; i++) {
      const m = list[i].media;
      if (m.catalog !== catalog || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m.id);
      if (limit !== undefined && out.length >= limit) return true;
    }
    return false;
  };
  if (!collect(allHistory())) collect(allFavorites());
  return out;
}

/**
 * The recommendations: the related items of several recently watched (then favorited) media composed into one row without what was watched or favorited (lib/recommend).
 * Only media from the home source seed it, and the row stays hidden when the plugin offers no related items, all fail or the result is empty.
 */
function GuessRow(props: { plugin: Plugin }) {
  const catalog = props.plugin.manifest.id;
  /** The seeds joined into one string as the resource's key, so only a change to the first few reloads it and progress updates while watching one film do not. */
  const seeds = computed(() => watchedIds(catalog, GUESS_SEEDS).join("\n"));
  const items = resource(
    () => seeds() || null,
    async (key, { signal }) => {
      const results = await Promise.allSettled(key.split("\n").map((id) => fetchRelated(props.plugin, id, signal)));
      const lists = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      const exclude = new Set(untracked(() => watchedIds(catalog)));
      return mergeRelated(lists, exclude, GUESS_LIMIT);
    },
  );
  return (
    <If when={seeds() !== "" && !items.error() && (items()?.length ?? 1) > 0}>
      <MediaRow title={t("home.recommended")} plugin={props.plugin} items={items()} />
    </If>
  );
}
