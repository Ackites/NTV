// Compact filter chips bar for StremioDiscover: Type -> Catalog -> Genre ("All" + declared genres).
// Strictly reuses NTV's Chip and layout tokens with zero explanatory copy.
import { Scroll, View } from "nsh";
import { t } from "../../lib/i18n";
import type { DiscoverableStremioCatalog } from "../../lib/stremio-catalog";
import { formatStremioCatalogTitle, formatStremioType } from "../../lib/stremio-labels";
import { Chip, gutterX, isTv } from "../../ui";

export interface StremioDiscoverFiltersProps {
  /** Distinct discoverable Stremio content types. */
  types: readonly string[];
  /** Currently active content type. */
  selectedType: string | null;
  /** Discoverable catalogs available for `selectedType`. */
  catalogs: readonly DiscoverableStremioCatalog[];
  /** Currently active catalog key (`instanceId|type|catalogId`). */
  selectedCatalogKey: string | null;
  /** Genre options declared by the active catalog (`catalogGenres(spec)`). */
  genres: readonly string[];
  /** When true, omits the "All" genre chip because the catalog requires a genre selection. */
  genreRequired?: boolean;
  /** Currently active genre, or null for "All". */
  selectedGenre: string | null;
  onSelectType: (type: string) => void;
  onSelectCatalog: (catalogKey: string) => void;
  onSelectGenre: (genre: string | null) => void;
}

export function StremioDiscoverFilters(props: StremioDiscoverFiltersProps) {
  const catalogLabel = (cat: DiscoverableStremioCatalog): string =>
    formatStremioCatalogTitle(cat, props.catalogs, { includeType: false });

  const rowClass = isTv() ? `flex-row gap-2 ${gutterX()} py-2` : `flex-row gap-2 ${gutterX()}`;

  return (
    <View class="gap-2 pt-1 pb-3">
      <If when={props.types.length > 0}>
        <Scroll horizontal scrollbar={false} contentClass={rowClass}>
          <Each of={props.types} key={(item) => item}>
            {(item) => (
              <Chip
                label={formatStremioType(item())}
                selected={props.selectedType === item()}
                onPress={() => props.onSelectType(item())}
              />
            )}
          </Each>
        </Scroll>
      </If>
      <If when={props.catalogs.length > 0}>
        <Scroll horizontal scrollbar={false} contentClass={rowClass}>
          <Each of={props.catalogs} key={(cat) => cat.key}>
            {(cat) => (
              <Chip
                label={catalogLabel(cat())}
                selected={props.selectedCatalogKey === cat().key}
                onPress={() => props.onSelectCatalog(cat().key)}
              />
            )}
          </Each>
        </Scroll>
      </If>
      <If when={props.genres.length > 0}>
        <Scroll horizontal scrollbar={false} contentClass={rowClass}>
          <If when={!props.genreRequired}>
            <Chip
              label={t("stremio.allGenres")}
              selected={props.selectedGenre === null}
              onPress={() => props.onSelectGenre(null)}
            />
          </If>
          <Each of={props.genres} key={(genre) => genre}>
            {(genre) => (
              <Chip
                label={genre()}
                selected={props.selectedGenre === genre()}
                onPress={() => props.onSelectGenre(genre())}
              />
            )}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
