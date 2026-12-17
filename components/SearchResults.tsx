// Unified parallel search fan-out across:
// 1) Primary NTV JS catalog (`createSearchFeed`),
// 2) All installed configured secondary NTV JS catalogs (`secondaryCatalogs()`), and
// 3) Enabled search-capable Stremio addon catalogs (`searchableStremioCatalogs()`).
// Cancels every stale in-flight request via `latest()` (`AbortController` -> `Plugins.cancel` / `Stremio.cancel`)
// on query change, clear, or unmount. Shared by phone (`pages/Search.tsx`) and tablet (`pages/main/TabletHome.tsx`).
import { batch, cleanup, computed, effect, type JSX, Scroll, signal, Text, untracked, View } from "nsh";
import type { Media } from "ntv-native";
import { latest } from "../lib/cancel";
import { errorMessage } from "../lib/error";
import { t, uiLanguage } from "../lib/i18n";
import { searchableStremioCatalogs, searchStremioCatalogs, type StremioSearchSection } from "../lib/stremio-catalog";
import { formatStremioCatalogTitle, type StremioCatalogLabelEntry } from "../lib/stremio-labels";
import { openMedia } from "../nav";
import { fetchSearch, secondaryCatalogs } from "../store/catalog";
import { imageReferer, type Plugin, pluginIdentity } from "../store/plugins";
import { pluginKey } from "../store/settings";
import { Badge, Button, Centered, Empty, GAP, gutterX, isTv, PAGE_END, PosterSkeleton, TabBarSpacer, TAP_THROUGH } from "../ui";
import { MediaGrid } from "./MediaGrid";
import { posterTileClass } from "./MediaRow";
import { PosterTile } from "./MediaTiles";
import { createSearchFeed, type SearchFeed } from "./search-feed";

const SKELETON_SLOTS = [0, 1, 2, 3] as const;

/** Reactive search state for one secondary NTV JS catalog plugin. */
export interface SecondaryCatalogSearchState {
  plugin: Plugin;
  id: string;
  name: string;
  referer: string | null;
  items: Media[];
  page: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: unknown;
}

/** Shared unified search controller driving primary, secondary NTV JS, and Stremio catalog searches. */
export interface UnifiedSearch extends SearchFeed {
  /** Primary NTV JS catalog plugin backing `feed`. */
  plugin: Plugin;
  /** Image Referer for the primary catalog. */
  referer: string | null;
  /** True when at least one secondary NTV JS catalog or searchable Stremio catalog is available. */
  hasMultiCatalog: () => boolean;
  /** Per-catalog search states for all installed configured secondary NTV JS catalogs. */
  secondarySections: () => SecondaryCatalogSearchState[];
  /** Non-empty Stremio search result sections. */
  stremioSections: () => StremioSearchSection[];
  /** Whether Stremio catalog fan-out is currently in flight. */
  stremioLoading: () => boolean;
  /** Formatted disambiguated section title for a Stremio search section. */
  stremioSectionTitle: (section: StremioSearchSection) => string;
  /** Loads the next page for a secondary NTV JS catalog. */
  loadMoreSecondary: (catalogId: string) => void;
  /** Retries a failed secondary NTV JS catalog search. */
  retrySecondary: (catalogId: string) => void;
  /** Retries primary, secondary NTV JS, and Stremio searches for the active keyword. */
  retryAll: () => void;
}

/**
 * Creates a unified parallel search controller inside a component owner.
 * All timers and in-flight requests are automatically cancelled on unmount.
 */
export function createUnifiedSearch(plugin: Plugin): UnifiedSearch {
  const referer = imageReferer(plugin);
  const search = createSearchFeed(plugin);

  const hasSecondarySearch = computed(() => secondaryCatalogs().length > 0);
  const hasStremioSearch = computed(() => searchableStremioCatalogs().length > 0);
  const hasMultiCatalog = computed(() => hasSecondarySearch() || hasStremioSearch());

  // ---------------------------------------------------------------- Secondary NTV JS catalog fan-out
  const secondarySections = signal<SecondaryCatalogSearchState[]>([]);
  const secondaryLoads = latest();
  let secondaryGeneration = 0;
  let activeSecondarySig: string | null = null;
  let activeSecondarySignal: AbortSignal | null = null;
  cleanup(() => secondaryLoads.dispose());

  const secondaryQuery = computed(
    () => {
      const kw = search.keyword();
      if (!kw) return null;
      const targets = secondaryCatalogs();
      if (targets.length === 0) return null;
      return {
        kw,
        targets,
        sig: `${kw}\0${targets.map((p) => `${pluginIdentity(p)}:${pluginKey(p)}`).join(",")}\0${uiLanguage()}`,
      };
    },
    { equals: (a, b) => a?.sig === b?.sig },
  );

  function updateSecondary(catalogId: string, updater: (prev: SecondaryCatalogSearchState) => SecondaryCatalogSearchState) {
    secondarySections.update((list) => {
      const idx = list.findIndex((item) => item.id === catalogId);
      if (idx < 0) return list;
      const next = list.slice();
      next[idx] = updater(list[idx]);
      return next;
    });
  }

  function fetchSecondaryPage(
    gen: number,
    abort: AbortSignal,
    target: Plugin,
    kw: string,
    page: number,
    replace: boolean,
    bypass: boolean,
  ) {
    const id = target.manifest.id;
    void fetchSearch(target, kw, page, abort, bypass ? { bypass: true } : undefined).then(
      (res) => {
        if (gen !== secondaryGeneration || abort.aborted) return;
        updateSecondary(id, (prev) => {
          const base = replace ? [] : prev.items;
          const seen = new Set(base.map((m) => m.id));
          const fresh = res.items.filter((m) => {
            if (seen.has(m.id)) return false;
            seen.add(m.id);
            return true;
          });
          return {
            ...prev,
            items: base.length === 0 ? fresh : fresh.length === 0 ? base : [...base, ...fresh],
            page,
            hasMore: res.hasMore && (replace || fresh.length > 0),
            loading: false,
            loadingMore: false,
            error: null,
          };
        });
      },
      (err) => {
        if (gen !== secondaryGeneration || abort.aborted) return;
        updateSecondary(id, (prev) => ({
          ...prev,
          loading: false,
          loadingMore: false,
          error: err,
        }));
      },
    );
  }

  function runSecondarySearch(kw: string, targets: readonly Plugin[], bypass: boolean) {
    const gen = ++secondaryGeneration;
    const abort = secondaryLoads.next();
    activeSecondarySignal = abort;
    secondarySections.set(
      targets.map((p) => ({
        plugin: p,
        id: p.manifest.id,
        name: p.manifest.name,
        referer: imageReferer(p),
        items: [],
        page: 0,
        hasMore: false,
        loading: true,
        loadingMore: false,
        error: null,
      })),
    );
    for (const target of targets) {
      fetchSecondaryPage(gen, abort, target, kw, 1, true, bypass);
    }
  }

  effect(() => {
    const req = secondaryQuery();
    const sig = req?.sig ?? null;
    if (sig === activeSecondarySig) return;
    activeSecondarySig = sig;
    untracked(() => {
      if (!req) {
        secondaryGeneration++;
        activeSecondarySignal = null;
        secondaryLoads.dispose();
        secondarySections.set([]);
      } else {
        runSecondarySearch(req.kw, req.targets, false);
      }
    });
  });

  const loadMoreSecondary = (catalogId: string) => {
    const kw = untracked(search.keyword);
    const abort = activeSecondarySignal;
    if (!kw || !abort || abort.aborted) return;
    const entry = untracked(secondarySections).find((s) => s.id === catalogId);
    if (!entry || entry.loading || entry.loadingMore || entry.error || !entry.hasMore) return;
    const gen = secondaryGeneration;
    updateSecondary(catalogId, (prev) => ({ ...prev, loadingMore: true, error: null }));
    fetchSecondaryPage(gen, abort, entry.plugin, kw, entry.page + 1, false, false);
  };

  const retrySecondary = (catalogId: string) => {
    const kw = untracked(search.keyword);
    const abort = activeSecondarySignal;
    if (!kw || !abort || abort.aborted) return;
    const entry = untracked(secondarySections).find((s) => s.id === catalogId);
    if (!entry || entry.loading || entry.loadingMore) return;
    const gen = secondaryGeneration;
    const empty = entry.items.length === 0;
    updateSecondary(catalogId, (prev) => ({
      ...prev,
      loading: empty,
      loadingMore: !empty,
      error: null,
    }));
    fetchSecondaryPage(gen, abort, entry.plugin, kw, empty ? 1 : entry.page + 1, empty, true);
  };

  // ---------------------------------------------------------------- Stremio catalog fan-out
  const stremioSections = signal<StremioSearchSection[]>([]);
  const stremioLoading = signal(false);
  const stremioLoads = latest();
  let stremioGeneration = 0;
  let activeStremioSig: string | null = null;
  cleanup(() => stremioLoads.dispose());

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

  const stremioSectionTitle = (section: StremioSearchSection) =>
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

  // ---------------------------------------------------------------- Unified actions
  const submit = () => {
    const trimmed = untracked(search.draft).trim();
    const sameKeyword = trimmed !== "" && trimmed === untracked(search.keyword);
    search.submit();
    if (!sameKeyword) return;
    const secondary = untracked(secondaryCatalogs);
    if (secondary.length > 0) runSecondarySearch(trimmed, secondary, true);
    if (untracked(hasStremioSearch)) void runStremioSearch(trimmed);
  };

  const retryAll = () => {
    search.feed.retry();
    const kw = untracked(search.keyword);
    if (!kw) return;
    const secondary = untracked(secondaryCatalogs);
    if (secondary.length > 0) runSecondarySearch(kw, secondary, true);
    if (untracked(hasStremioSearch)) void runStremioSearch(kw);
  };

  return {
    plugin,
    referer,
    draft: search.draft,
    keyword: search.keyword,
    feed: search.feed,
    change: search.change,
    submit,
    clear: search.clear,
    hasMultiCatalog,
    secondarySections,
    stremioSections,
    stremioLoading,
    stremioSectionTitle,
    loadMoreSecondary,
    retrySecondary,
    retryAll,
  };
}

/** One grouped search source row with source title, optional badge/count, inline error retry, and horizontal poster scroll. */
function SearchSourceRow(props: {
  title: string;
  badge?: string;
  count?: number;
  action?: string;
  onMore?: () => void;
  error?: unknown;
  onRetry?: () => void;
  children: JSX.Element;
}) {
  const tv = isTv();
  return (
    <View class="gap-3">
      <View class={`h-9 flex-row items-center gap-2 ${gutterX()}`}>
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Text role="header" class="shrink text-[22px] leading-7 font-bold text-foreground line-clamp-1">
            {props.title}
          </Text>
          <If when={props.badge}>{(label) => <Badge label={label()} variant="neutral" />}</If>
          <If when={props.count !== undefined && props.count > 0}>
            <Badge label={String(props.count)} variant="neutral" />
          </If>
        </View>
        <If when={props.onMore}>
          {(onMore) => (
            <Button label={props.action ?? t("common.see_all")} size="sm" variant="ghost" onPress={() => onMore()()} />
          )}
        </If>
      </View>
      <If
        when={!(props.error && props.onRetry)}
        else={
          <View class={gutterX()}>
            <Empty mini icon="alert" title={t("sections.row_failed")}>
              <Button label={t("common.retry")} size="sm" variant="secondary" onPress={() => props.onRetry?.()} />
            </Empty>
          </View>
        }
      >
        <Scroll
          horizontal
          scrollbar={false}
          fadingEdgeLength={24}
          contentClass={tv ? `flex-row gap-4 ${gutterX()} py-3` : `flex-row gap-3 ${gutterX()}`}
        >
          {props.children}
        </Scroll>
      </If>
    </View>
  );
}

/**
 * Shared search results renderer:
 * - Single-source mode (primary catalog only): virtualized vertical `MediaGrid`.
 * - Multi-catalog mode (primary + secondary NTV JS catalogs + Stremio): grouped horizontal rows per source.
 */
export function SearchResults(props: { search: UnifiedSearch; tabBar?: boolean }) {
  const tileClass = posterTileClass();
  const s = props.search;
  const hasPrimaryItems = computed(() => s.feed.items().length > 0);
  const hasSecondaryItems = computed(() => s.secondarySections().some((sec) => sec.items.length > 0));
  const anySecondaryLoading = computed(() => s.secondarySections().some((sec) => sec.loading));
  const firstSecondaryError = computed(() => s.secondarySections().find((sec) => !!sec.error)?.error ?? null);
  const hasStremioItems = computed(() => s.stremioSections().length > 0);
  const hasAnyItems = computed(() => hasPrimaryItems() || hasSecondaryItems() || hasStremioItems());
  const anyLoading = computed(() => s.feed.loading() || anySecondaryLoading() || s.stremioLoading());

  const showPrimaryRow = computed(
    () => hasPrimaryItems() || s.feed.loading() || (!!s.feed.error() && (hasSecondaryItems() || hasStremioItems())),
  );
  const visibleSecondary = computed(() => {
    const anyItems = hasAnyItems();
    return s.secondarySections().filter((sec) => sec.items.length > 0 || sec.loading || (!!sec.error && anyItems));
  });
  const allSettledEmpty = computed(() => !hasAnyItems() && !anyLoading());
  const emptyError = computed(() => s.feed.error() ?? firstSecondaryError());

  return (
    <If
      when={s.hasMultiCatalog()}
      else={
        <MediaGrid
          catalog={s.plugin.manifest.id}
          referer={s.referer}
          feed={s.feed}
          emptyTitle={t("search.empty")}
          tabBar={props.tabBar}
        />
      }
    >
      <If
        when={!allSettledEmpty()}
        else={
          <Centered tabBar={props.tabBar}>
            <If when={emptyError()} else={<Empty icon="film" title={t("search.empty")} />}>
              {(err) => (
                <Empty icon="alert" title={t("common.search_failed")} description={errorMessage(err())}>
                  <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={s.retryAll} />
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
          <View class={`${GAP.section} pt-1 ${props.tabBar ? "" : PAGE_END}`}>
            <If when={showPrimaryRow()}>
              <SearchSourceRow
                title={s.plugin.manifest.name}
                count={s.feed.items().length}
                action={s.feed.hasMore() ? t("stremio.loadMore") : undefined}
                onMore={s.feed.hasMore() ? s.feed.loadMore : undefined}
                error={!hasPrimaryItems() ? s.feed.error() : undefined}
                onRetry={s.feed.retry}
              >
                <If
                  when={hasPrimaryItems()}
                  else={<Each of={SKELETON_SLOTS}>{() => <PosterSkeleton class={tileClass} />}</Each>}
                >
                  <Each of={s.feed.items()} key={(m) => m.id}>
                    {(media) => (
                      <PosterTile
                        media={media()}
                        referer={s.referer}
                        class={tileClass}
                        onPress={() => openMedia(s.plugin.manifest.id, media())}
                      />
                    )}
                  </Each>
                </If>
              </SearchSourceRow>
            </If>
            <Each of={visibleSecondary()} key={(sec) => sec.id}>
              {(sec) => (
                <SearchSourceRow
                  title={sec().name}
                  count={sec().items.length}
                  action={sec().hasMore && !sec().loadingMore ? t("stremio.loadMore") : undefined}
                  onMore={sec().hasMore && !sec().loadingMore ? () => s.loadMoreSecondary(sec().id) : undefined}
                  error={sec().items.length === 0 ? sec().error : undefined}
                  onRetry={() => s.retrySecondary(sec().id)}
                >
                  <If
                    when={sec().items.length > 0}
                    else={<Each of={SKELETON_SLOTS}>{() => <PosterSkeleton class={tileClass} />}</Each>}
                  >
                    <Each of={sec().items} key={(m) => m.id}>
                      {(media) => (
                        <PosterTile
                          media={media()}
                          referer={sec().referer}
                          class={tileClass}
                          onPress={() => openMedia(sec().id, media())}
                        />
                      )}
                    </Each>
                  </If>
                </SearchSourceRow>
              )}
            </Each>
            <If when={s.stremioLoading() && !hasStremioItems()}>
              <SearchSourceRow title={t("stremio.searchSection")}>
                <Each of={SKELETON_SLOTS}>{() => <PosterSkeleton class={tileClass} />}</Each>
              </SearchSourceRow>
            </If>
            <Each of={s.stremioSections()} key={(section) => section.key}>
              {(section) => (
                <SearchSourceRow
                  title={s.stremioSectionTitle(section())}
                  badge={t("stremio.searchSection")}
                  count={section().items.length}
                >
                  <Each of={section().items} key={(m) => m.id}>
                    {(media) => (
                      <PosterTile
                        media={media()}
                        referer={null}
                        class={tileClass}
                        onPress={() => openMedia(section().catalogKey, media())}
                      />
                    )}
                  </Each>
                </SearchSourceRow>
              )}
            </Each>
            <If when={props.tabBar}>
              <TabBarSpacer />
            </If>
          </View>
        </Scroll>
      </If>
    </If>
  );
}
