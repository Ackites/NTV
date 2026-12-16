// Horizontal Home row for a pinned Stremio catalog: fetches page 1 (skip: 0) on demand,
// reuses NTV's ScrollRow and PosterTile primitives, opens Stremio media details on poster press,
// and routes "More" directly to StremioDiscover pre-filtered to this catalog.
import { computed, effect, resource, untracked, View } from "nsh";
import { t } from "../../lib/i18n";
import { fetchStremioCatalogItems, stremioTokenForSignal } from "../../lib/stremio-catalog";
import { formatStremioCatalogTitle, type StremioCatalogLabelEntry } from "../../lib/stremio-labels";
import { catalogRequiresSearch, stremioCatalogKey } from "../../lib/stremio-match";
import { nav, openMedia } from "../../nav";
import { addonByInstanceId } from "../../store/stremio";
import {
  enabledPinnedStremioCatalogs,
  pinnedCatalogKey,
  type PinnedStremioCatalog,
} from "../../store/stremio-catalogs";
import { Empty, gutterX, PosterSkeleton, SectionHeader } from "../../ui";
import { posterTileClass, ScrollRow } from "../MediaRow";
import { PosterTile } from "../MediaTiles";

const POSTER_SKELETONS = [0, 1, 2, 3] as const;

export interface StremioCatalogRowProps {
  /** Pinned Stremio catalog descriptor rendered as a horizontal poster row. */
  catalog: PinnedStremioCatalog;
  /** Optional callback fired once the first load succeeds or errors. */
  onSettled?: () => void;
}

export function StremioCatalogRow(props: StremioCatalogRowProps) {
  const addon = computed(() => addonByInstanceId(props.catalog.instanceId));
  const requestKey = computed(
    () => {
      const a = addon();
      const c = props.catalog;
      if (!a || !a.enabled) return null;
      return {
        addon: a,
        type: c.type,
        catalogId: c.catalogId,
        sig: `${a.instanceId}|${a.transportUrl}|${c.type}|${c.catalogId}`,
      };
    },
    { equals: (a, b) => a?.sig === b?.sig },
  );

  const page = resource(requestKey, async (req, { signal }) => {
    const { token, detach } = stremioTokenForSignal(signal);
    try {
      return await fetchStremioCatalogItems(req.addon, req.type, req.catalogId, { skip: 0 }, token);
    } finally {
      detach();
    }
  });

  effect(() => {
    if (page() || page.error()) untracked(() => props.onSettled?.());
  });

  const displayTitle = computed(() => {
    const current = props.catalog;
    const owner = addon();
    const siblings: StremioCatalogLabelEntry[] = [];
    const seen = new Set<string>();

    // Include every active pinned row so cross-addon collisions disambiguate with addonName.
    for (const pinned of enabledPinnedStremioCatalogs()) {
      const pinnedOwner = addonByInstanceId(pinned.instanceId);
      if (pinnedOwner && !pinnedOwner.enabled) continue;
      const key = pinnedCatalogKey(pinned.instanceId, pinned.type, pinned.catalogId);
      if (seen.has(key)) continue;
      seen.add(key);
      siblings.push({
        title: pinned.title,
        type: pinned.type,
        catalogId: pinned.catalogId,
        instanceId: pinned.instanceId,
        addonName: pinnedOwner?.manifest.name ?? null,
      });
    }

    // Also include the owning addon's browsable catalogs so same-addon same-type collisions
    // (e.g. `year` vs `imdbRating`) stay clearly labeled even when only one is pinned.
    if (owner) {
      for (const spec of owner.manifest.catalogs) {
        if (catalogRequiresSearch(spec) || spec.extra.some((extra) => extra.isRequired)) continue;
        const key = pinnedCatalogKey(owner.instanceId, spec.type, spec.id);
        if (seen.has(key)) continue;
        seen.add(key);
        siblings.push({
          title: spec.name?.trim() || spec.id,
          type: spec.type,
          catalogId: spec.id,
          instanceId: owner.instanceId,
          addonName: owner.manifest.name,
        });
      }
    }

    return formatStremioCatalogTitle(
      {
        title: current.title,
        type: current.type,
        catalogId: current.catalogId,
        instanceId: current.instanceId,
        addonName: owner?.manifest.name ?? null,
      },
      siblings,
      { includeType: true },
    );
  });

  const openDiscover = () => {
    const c = props.catalog;
    nav.push({
      name: "stremio-discover",
      instanceId: c.instanceId,
      type: c.type,
      catalogId: c.catalogId,
      title: displayTitle(),
    });
  };

  const isEmpty = computed(() => !page.error() && page() !== undefined && page()!.items.length === 0);
  const tileClass = posterTileClass();

  return (
    <If when={addon()?.enabled}>
      <If
        when={!isEmpty()}
        else={
          <View class="gap-3">
            <SectionHeader title={displayTitle()} action={t("stremio.more")} onAction={openDiscover} />
            <View class={gutterX()}>
              <Empty mini icon="film" title={t("stremio.noItems")} />
            </View>
          </View>
        }
      >
        <ScrollRow
          title={displayTitle()}
          action={t("stremio.more")}
          onMore={openDiscover}
          error={page.error()}
          onRetry={() => page.refetch()}
        >
          <If when={page()} else={<Each of={POSTER_SKELETONS}>{() => <PosterSkeleton class={tileClass} />}</Each>}>
            {(loaded) => (
              <Each of={loaded().items} key={(m) => m.id}>
                {(media) => (
                  <PosterTile
                    media={media()}
                    referer={null}
                    class={tileClass}
                    onPress={() => openMedia(stremioCatalogKey(props.catalog.instanceId), media())}
                  />
                )}
              </Each>
            )}
          </If>
        </ScrollRow>
      </If>
    </If>
  );
}
