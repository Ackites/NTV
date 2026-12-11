// The search tab (a phone): searching the media library (the home source's media library plugin, Douban by default)
// and in parallel all enabled search-capable Stremio addon catalogs, cancelling properly on query change or unmount.
// When no searchable Stremio catalogs are installed, renders the existing primary MediaGrid untouched.
import { batch, cleanup, computed, effect, Scroll, signal, untracked, View } from "nsh";
import { MediaGrid } from "../components/MediaGrid";
import { POSTER_TILE, ScrollRow } from "../components/MediaRow";
import { PosterTile } from "../components/MediaTiles";
import { createSearchFeed } from "../components/search-feed";
import { latest } from "../lib/cancel";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { searchableStremioCatalogs, searchStremioCatalogs, type StremioSearchSection } from "../lib/stremio-catalog";
import { formatStremioCatalogTitle, type StremioCatalogLabelEntry } from "../lib/stremio-labels";
import { openMedia } from "../nav";
import { primaryCatalog } from "../store/catalog";
import { imageReferer } from "../store/plugins";
import { Button, Centered, Empty, GUTTER_X, PosterSkeleton, TabBarSpacer, TAP_THROUGH, TextField } from "../ui";

const SKELETON_SLOTS = [0, 1, 2, 3] as const;

export function Search() {
  const plugin = primaryCatalog();
  const referer = imageReferer(plugin);
  const search = createSearchFeed(plugin);

  const hasStremioSearch = computed(() => searchableStremioCatalogs().length > 0);

  const stremioQuery = computed(
    () => {
      const kw = search.keyword();
      if (!kw) return null;
      const targets = searchableStremioCatalogs();
      if (targets.length === 0) return null;
      return { kw, sig: `${kw}\0${targets.map((target) => target.key).join(",")}` };
    },
    { equals: (a, b) => a?.sig === b?.sig },
  );

  // Parallel Stremio catalog fan-out with explicit AbortController lifecycle so clearing,
  // changing queries, or unmounting immediately cancels every in-flight native Stremio token.
  const stremioSections = signal<StremioSearchSection[]>([]);
  const stremioLoading = signal(false);
  const stremioLoads = latest();
  let stremioGeneration = 0;
  let activeStremioSig: string | null = null;
  cleanup(() => stremioLoads.dispose());

  async function runStremioSearch(kw: string) {
    const gen = ++stremioGeneration;
    batch(() => {
      stremioSections.set([]);
      stremioLoading.set(true);
    });
    const abort = stremioLoads.next();
    try {
      const sections = await searchStremioCatalogs(kw, abort);
      if (gen !== stremioGeneration) return;
      stremioSections.set(sections);
    } catch {
      if (gen === stremioGeneration) stremioSections.set([]);
    } finally {
      if (gen === stremioGeneration) stremioLoading.set(false);
    }
  }

  effect(() => {
    const req = stremioQuery();
    const sig = req?.sig ?? null;
    if (sig === activeStremioSig) return;
    activeStremioSig = sig;
    untracked(() => {
      if (!req) {
        stremioGeneration++;
        stremioLoads.dispose();
        batch(() => {
          stremioSections.set([]);
          stremioLoading.set(false);
        });
      } else {
        void runStremioSearch(req.kw);
      }
    });
  });

  const onSubmit = () => {
    const trimmed = untracked(search.draft).trim();
    const sameKeyword = trimmed !== "" && trimmed === untracked(search.keyword);
    search.submit();
    if (sameKeyword && untracked(hasStremioSearch)) void runStremioSearch(trimmed);
  };

  const retryAll = () => {
    search.feed.retry();
    const kw = untracked(search.keyword);
    if (kw && untracked(hasStremioSearch)) void runStremioSearch(kw);
  };

  const stremioSectionSiblings = computed<StremioCatalogLabelEntry[]>(() => {
    const out: StremioCatalogLabelEntry[] = searchableStremioCatalogs().map((target) => ({
      title: target.rawTitle,
      type: target.type,
      catalogId: target.catalogId,
      instanceId: target.addon.instanceId,
      addonName: target.addon.manifest.name,
    }));
    for (const section of stremioSections()) {
      out.push({
        title: section.rawTitle,
        type: section.type,
        catalogId: section.catalogId,
        instanceId: section.instanceId,
        addonName: section.addonName,
      });
    }
    return out;
  });

  const sectionTitle = (section: StremioSearchSection) =>
    formatStremioCatalogTitle(
      {
        title: section.rawTitle,
        type: section.type,
        catalogId: section.catalogId,
        instanceId: section.instanceId,
        addonName: section.addonName,
      },
      stremioSectionSiblings(),
      { includeType: true, includeAddonName: true },
    );
  const hasNtvItems = computed(() => search.feed.items().length > 0);
  const hasStremioItems = computed(() => stremioSections().length > 0);
  const showNtvRow = computed(
    () => hasNtvItems() || search.feed.loading() || (!!search.feed.error() && hasStremioItems()),
  );
  const bothSettledEmpty = computed(
    () => !hasNtvItems() && !hasStremioItems() && !search.feed.loading() && !stremioLoading(),
  );

  return (
    <View class="flex-1">
      <View class={`${GUTTER_X} pt-2 pb-3`}>
        <TextField
          value={search.draft()}
          onChange={search.change}
          onSubmit={onSubmit}
          placeholder={t("search.placeholder")}
          accessibilityLabel={t("search.label")}
          icon="search"
          clearable
          returnKeyType="search"
          autoCorrect={false}
        />
      </View>
      <If when={search.keyword()} else={<Centered tabBar><Empty icon="search" title={t("search.title")} /></Centered>}>
        <If
          when={hasStremioSearch()}
          else={
            <MediaGrid
              catalog={plugin.manifest.id}
              referer={referer}
              feed={search.feed}
              emptyTitle={t("search.empty")}
              tabBar
            />
          }
        >
          <If
            when={!bothSettledEmpty()}
            else={
              <Centered tabBar>
                <If when={search.feed.error()} else={<Empty icon="film" title={t("search.empty")} />}>
                  {(err) => (
                    <Empty icon="alert" title={t("common.search_failed")} description={errorMessage(err())}>
                      <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={retryAll} />
                    </Empty>
                  )}
                </If>
              </Centered>
            }
          >
            <Scroll
              class="flex-1"
              scrollbar={false}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps={TAP_THROUGH}
            >
              <View class="gap-7 pt-1">
                <If when={showNtvRow()}>
                  <ScrollRow
                    title={plugin.manifest.name}
                    action={search.feed.hasMore() ? t("stremio.loadMore") : undefined}
                    onMore={search.feed.hasMore() ? search.feed.loadMore : undefined}
                    error={!hasNtvItems() ? search.feed.error() : undefined}
                    onRetry={search.feed.retry}
                  >
                    <If
                      when={hasNtvItems()}
                      else={<Each of={SKELETON_SLOTS}>{() => <PosterSkeleton class={POSTER_TILE} />}</Each>}
                    >
                      <Each of={search.feed.items()} key={(m) => m.id}>
                        {(media) => (
                          <PosterTile
                            media={media()}
                            referer={referer}
                            class={POSTER_TILE}
                            onPress={() => openMedia(plugin.manifest.id, media())}
                          />
                        )}
                      </Each>
                    </If>
                  </ScrollRow>
                </If>
                <If when={stremioLoading() && !hasStremioItems()}>
                  <ScrollRow title={t("stremio.searchSection")}>
                    <Each of={SKELETON_SLOTS}>{() => <PosterSkeleton class={POSTER_TILE} />}</Each>
                  </ScrollRow>
                </If>
                <Each of={stremioSections()} key={(section) => section.key}>
                  {(section) => (
                    <ScrollRow title={sectionTitle(section())}>
                      <Each of={section().items} key={(m) => m.id}>
                        {(media) => (
                          <PosterTile
                            media={media()}
                            referer={null}
                            class={POSTER_TILE}
                            onPress={() => openMedia(section().catalogKey, media())}
                          />
                        )}
                      </Each>
                    </ScrollRow>
                  )}
                </Each>
                <TabBarSpacer />
              </View>
            </Scroll>
          </If>
        </If>
      </If>
    </View>
  );
}
