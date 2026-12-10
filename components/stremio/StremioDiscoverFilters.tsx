// Compact filter chips bar for StremioDiscover: Type -> Catalog -> Genre ("All" + declared genres).
// Strictly reuses NTV's Chip and layout tokens with zero explanatory copy.
import { computed, Scroll, View } from "nsh";
import { t } from "../../lib/i18n";
import { type DiscoverableStremioCatalog, formatStremioType } from "../../lib/stremio-catalog";
import { Chip, GUTTER_X } from "../../ui";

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
  /** Counts duplicate catalog titles within the active type so same-named catalogs across addons include their addon name. */
  const duplicateTitles = computed(() => {
    const counts = new Map<string, number>();
    for (const cat of props.catalogs) {
      const lower = cat.title.toLowerCase();
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
    }
    return counts;
  });

  const catalogLabel = (cat: DiscoverableStremioCatalog): string => {
    const dup = (duplicateTitles().get(cat.title.toLowerCase()) ?? 0) > 1;
    return dup ? `${cat.title} · ${cat.addonName}` : cat.title;
  };

  return (
    <View class="gap-2 pt-1 pb-3">
      <If when={props.types.length > 0}>
        <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-2 ${GUTTER_X}`}>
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
        <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-2 ${GUTTER_X}`}>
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
        <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-2 ${GUTTER_X}`}>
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
