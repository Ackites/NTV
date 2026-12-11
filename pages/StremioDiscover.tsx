// Stremio catalog Discover page: filter by type -> catalog -> genre and browse a virtualized
// poster grid (matching pages/MediaList.tsx) with offset-based `skip = items.length` pagination.
import { batch, computed, signal, untracked, View } from "nsh";
import { PosterTile } from "../components/MediaTiles";
import { PosterGrid } from "../components/PosterGrid";
import { StremioDiscoverFilters } from "../components/stremio/StremioDiscoverFilters";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import {
  createStremioCatalogFeed,
  discoverableStremioCatalogs,
  discoverableStremioTypes,
  type StremioCatalogFetcher,
} from "../lib/stremio-catalog";
import { formatStremioCatalogTitle } from "../lib/stremio-labels";
import { stremioCatalogKey } from "../lib/stremio-match";
import { nav, openMedia } from "../nav";
import { pinnedCatalogKey } from "../store/stremio-catalogs";
import { Button, Centered, Empty, Page, PAGE_END, Spinner } from "../ui";

export interface StremioDiscoverProps {
  instanceId?: string;
  type?: string;
  catalogId?: string;
  genre?: string;
  title?: string;
}

/** Reactive state controller for `StremioDiscover`: manages type -> catalog -> genre selection and `skip = items.length` pagination. */
export function createStremioDiscoverState(props: StremioDiscoverProps, fetchPage?: StremioCatalogFetcher) {
  const initialCatalogKey =
    props.instanceId && props.type && props.catalogId
      ? pinnedCatalogKey(props.instanceId, props.type, props.catalogId)
      : null;

  const chosenType = signal<string | null>(props.type ?? null);
  const chosenCatalogKey = signal<string | null>(initialCatalogKey);
  const chosenGenre = signal<string | null>(props.genre ?? null);

  const types = discoverableStremioTypes;

  const effectiveType = computed<string | null>(() => {
    const all = discoverableStremioCatalogs();
    if (all.length === 0) return null;
    const wanted = chosenType();
    if (wanted && all.some((c) => c.type === wanted)) return wanted;
    if (props.instanceId) {
      const byInst = all.find(
        (c) => c.instanceId === props.instanceId && (!props.catalogId || c.catalogId === props.catalogId),
      );
      if (byInst) return byInst.type;
    }
    return all[0].type;
  });

  const catalogsForType = computed(() => {
    const ty = effectiveType();
    return ty ? discoverableStremioCatalogs().filter((c) => c.type === ty) : [];
  });

  const effectiveCatalog = computed(() => {
    const list = catalogsForType();
    if (list.length === 0) return null;
    const key = chosenCatalogKey();
    if (key) {
      const exact = list.find((c) => c.key === key);
      if (exact) return exact;
    }
    if (props.catalogId) {
      const match = list.find(
        (c) => c.catalogId === props.catalogId && (!props.instanceId || c.instanceId === props.instanceId),
      );
      if (match) return match;
    }
    return list[0];
  });

  const effectiveGenres = computed(() => effectiveCatalog()?.genres ?? []);

  const effectiveGenre = computed<string | null>(() => {
    const cat = effectiveCatalog();
    if (!cat) return null;
    const g = chosenGenre();
    if (g && cat.genres.includes(g)) return g;
    if (cat.genreRequired && cat.genres.length > 0) return cat.genres[0];
    return null;
  });

  const pageTitle = computed(() => {
    const cat = effectiveCatalog();
    if (!cat) return props.title ?? t("stremio.discover");
    return (
      formatStremioCatalogTitle(cat, discoverableStremioCatalogs(), { includeType: true }) ||
      props.title ||
      t("stremio.discover")
    );
  });

  const feed = createStremioCatalogFeed(() => {
    const cat = effectiveCatalog();
    if (!cat) return null;
    return {
      addon: cat.addon,
      type: cat.type,
      catalogId: cat.catalogId,
      genre: effectiveGenre(),
    };
  }, fetchPage);

  const selectType = (nextType: string) => {
    if (nextType === untracked(effectiveType)) return;
    const firstForType = untracked(discoverableStremioCatalogs).find((c) => c.type === nextType)?.key ?? null;
    batch(() => {
      chosenType.set(nextType);
      chosenCatalogKey.set(firstForType);
      chosenGenre.set(null);
    });
  };

  const selectCatalog = (nextKey: string) => {
    if (nextKey === untracked(effectiveCatalog)?.key) return;
    batch(() => {
      chosenCatalogKey.set(nextKey);
      chosenGenre.set(null);
    });
  };

  const selectGenre = (nextGenre: string | null) => {
    if (nextGenre === untracked(effectiveGenre)) return;
    chosenGenre.set(nextGenre);
  };

  return {
    types,
    selectedType: effectiveType,
    catalogs: catalogsForType,
    selectedCatalog: effectiveCatalog,
    genres: effectiveGenres,
    selectedGenre: effectiveGenre,
    pageTitle,
    feed,
    selectType,
    selectCatalog,
    selectGenre,
  };
}

export function StremioDiscover(props: StremioDiscoverProps) {
  const state = createStremioDiscoverState(props);
  const { feed } = state;

  const firstLoad = () => feed.items().length === 0 && feed.loading() && !feed.error();

  // Fixed-height footer slot avoids layout jumps between loading spinner, Load more, and Retry.
  const footer = (
    <View class={`px-4 pt-4 ${PAGE_END}`}>
      <View class="h-11 items-center justify-center">
        <If when={feed.items().length > 0 && feed.loading()}>
          <Spinner />
        </If>
        <If when={feed.items().length > 0 && !feed.loading() && !!feed.error()}>
          <Button label={t("stremio.retry")} icon="refresh" variant="secondary" size="sm" onPress={feed.retry} />
        </If>
        <If when={feed.items().length > 0 && !feed.loading() && !feed.error() && feed.hasMore()}>
          <Button label={t("stremio.loadMore")} variant="secondary" size="sm" onPress={feed.loadMore} />
        </If>
      </View>
    </View>
  );

  const empty = (
    <If when={feed.error()} else={<Empty icon="film" title={t("stremio.noItems")} />}>
      {(err) => (
        <Empty icon="alert" title={t("common.load_failed")} description={errorMessage(err())}>
          <Button label={t("stremio.retry")} icon="refresh" variant="secondary" onPress={feed.retry} />
        </Empty>
      )}
    </If>
  );

  return (
    <Page title={state.pageTitle()} onBack={() => nav.pop()}>
      <If
        when={state.selectedCatalog()}
        else={
          <Centered>
            <Empty icon="globe" title={t("stremio.noCatalogs")}>
              <Button label={t("stremio.addons")} variant="secondary" onPress={() => nav.push({ name: "stremio-addons" })} />
            </Empty>
          </Centered>
        }
      >
        <View class="flex-1">
          <StremioDiscoverFilters
            types={state.types()}
            selectedType={state.selectedType()}
            catalogs={state.catalogs()}
            selectedCatalogKey={state.selectedCatalog()?.key ?? null}
            genres={state.genres()}
            genreRequired={state.selectedCatalog()?.genreRequired}
            selectedGenre={state.selectedGenre()}
            onSelectType={state.selectType}
            onSelectCatalog={state.selectCatalog}
            onSelectGenre={state.selectGenre}
          />
          <PosterGrid
            each={feed.items()}
            keyExtractor={(m) => m.id}
            footer={footer}
            empty={empty}
            loading={firstLoad()}
            onLoadMore={feed.loadMore}
          >
            {(media) => (
              <PosterTile
                media={media()}
                referer={null}
                onPress={() => {
                  const cat = state.selectedCatalog();
                  if (cat) openMedia(stremioCatalogKey(cat.instanceId), media());
                }}
              />
            )}
          </PosterGrid>
        </View>
      </If>
    </Page>
  );
}
