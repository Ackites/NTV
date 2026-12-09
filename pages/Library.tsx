// The library: the films in the directories picked on each playback source, scraped into a poster wall (lib/library/wall). It is a tab on a phone and opened from the library button of a tablet's top bar.
//
// - a row at the top: all / films / series, with a refresh (a rescan, spinning while it runs) and the directory management at the right;
// - a poster tap opens the detail of the media matched, recording this source's film as the source (straight in with one source, and choosing which one plays with several);
//   an unmatched one goes to picking the media by hand, and a long press offers choosing the source and correcting the match;
// - opening it scrapes whatever is unscraped (against the new home source after a change).
import { computed, signal, untracked, View } from "nsh";
import { PosterTile } from "../components/MediaTiles";
import { PosterGrid } from "../components/PosterGrid";
import { queryOf, scanLibrary, scanning, scrapePending } from "../lib/library/scan";
import { scrapeKey } from "../lib/library/scrape";
import { buildWall, type Resolution, type WallTile } from "../lib/library/wall";
import { nav, openMedia } from "../nav";
import { bindingOf, sameBinding } from "../store/bindings";
import { primaryCatalog } from "../store/catalog";
import { activeInstances, instanceById } from "../store/instances";
import { libraryEntries, type LibraryEntry, peekScrape, trackScrapes } from "../store/library-index";
import { libraryRoots } from "../store/library";
import { refererFor } from "../store/plugins";
import {
  Button,
  Chip,
  createSelector,
  Empty,
  GUTTER_X,
  HoldMenu,
  Icon,
  IconButton,
  ListItem,
  Page,
  PAGE_END,
  Panel,
  Separator,
  Spinner,
  TABLET,
} from "../ui";
import { t, tn } from "../lib/i18n";

type Kind = "all" | "movie" | "tv";
/** The filters by kind (read while rendering, so they follow the language). */
const kinds = (): { id: Kind; label: string }[] => [
  { id: "all", label: t("common.all") },
  { id: "movie", label: t("library.movies") },
  { id: "tv", label: t("library.series") },
];

export function Library(props: { active?: boolean } = {}) {
  if (TABLET) {
    return (
      <Page title={t("main.library")} onBack={() => nav.pop()}>
        <LibraryWall active />
      </Page>
    );
  }
  return <LibraryWall active={props.active ?? true} />;
}

/** Opens a film: the detail of the media matched, recording this source's film as the source. */
function openEntry(tile: WallTile, entry: LibraryEntry) {
  const m = tile.match;
  if (!m) return;
  openMedia(
    m.catalog,
    { id: m.media.id, title: m.media.title, poster: m.media.poster, backdrop: m.media.backdrop, season: m.season },
    { instance: entry.instance, itemId: entry.itemId, title: entry.title },
  );
}

const correct = (tile: WallTile) =>
  nav.push({ name: "library-match", title: tile.entries[0].title, entries: tile.entries.map((e) => ({ instance: e.instance, itemId: e.itemId })) });

function LibraryWall(props: { active: boolean }) {
  const kind = signal<Kind>("all");
  const isKind = createSelector(kind);
  /** The poster whose source is being chosen. */
  const choosing = signal<WallTile | null>(null);
  untracked(scrapePending);
  // Defer wall rebuilds while the Library tab is hidden; track entries + coarse scrapes once and use untracked O(1) peekScrape per entry.
  const allTiles = computed<WallTile[]>((prev) => {
    if (!props.active && prev) return prev;
    const catalog = primaryCatalog().manifest.id;
    trackScrapes();
    const resolveFor = (entry: LibraryEntry): Resolution =>
      entry.manual && entry.manual.catalog === catalog ? entry.manual : peekScrape(scrapeKey(catalog, queryOf(entry)));
    const alive = new Set(activeInstances().map((a) => a.instance.id));
    return buildWall(
      libraryEntries().filter((e) => alive.has(e.instance)),
      resolveFor,
    );
  });
  const tiles = computed(() => {
    const all = allTiles();
    const k = kind();
    return k === "all" ? all : all.filter((tile) => tile.kind === k);
  });
  const hasRoots = computed(() => libraryRoots().length > 0);
  const press = (tile: WallTile) => {
    if (!tile.match) return correct(tile);
    if (tile.entries.length === 1) return openEntry(tile, tile.entries[0]);
    choosing.set(tile);
  };
  const hold = (tile: WallTile, id: string) => {
    if (id === "sources") choosing.set(tile);
    else correct(tile);
  };
  const pick = () => nav.push({ name: "library-pick" });

  return (
    <View class="flex-1">
      <View class={`flex-row items-center gap-2 pt-3 pb-1 ${GUTTER_X}`}>
        <Each of={kinds()} key={(k) => k.id}>
          {(k) => <Chip label={k().label} selected={isKind(k().id)} onPress={() => kind.set(k().id)} />}
        </Each>
        <View class="flex-1" />
        <If when={!scanning()} else={<View class="size-11 items-center justify-center"><Spinner size="sm" /></View>}>
          <IconButton icon="refresh" label={t("library.rescan")} variant="glass" disabled={!hasRoots()} onPress={() => void scanLibrary()} />
        </If>
        <IconButton icon="folder" label={t("library.folders")} variant="glass" onPress={() => nav.push({ name: "library-folders" })} />
      </View>
      <PosterGrid
        each={tiles()}
        keyExtractor={(tile) => tile.key}
        contentClass={`pt-2 ${PAGE_END}`}
        tabBar={!TABLET}
        empty={
          <If
            when={hasRoots()}
            else={
              <Empty icon="film" title={t("library.empty")}>
                <Button label={t("library.add_folder")} icon="plus" onPress={pick} />
              </Empty>
            }
          >
            <If when={!scanning()} else={<Spinner />}>
              <Empty icon="film" title={t("library.no_titles")} />
            </If>
          </If>
        }
      >
        {(tile) => {
          const media = computed(() => {
            const cur = tile();
            return { title: cur.title, poster: cur.poster, backdrop: null, year: cur.year, rating: cur.match?.media.rating ?? null };
          });
          const actions = computed(() => {
            const cur = tile();
            return [
              ...(cur.entries.length > 1 && cur.match ? [{ id: "sources", label: t("playback.choose_source") }] : []),
              { id: "correct", label: t("library.correct") },
            ];
          });
          const caption = computed(() => {
            const cur = tile();
            return cur.entries.length > 1 ? tn("library.sources", cur.entries.length) : (cur.year ?? cur.entries[0].remarks ?? " ");
          });
          return (
            <HoldMenu actions={actions()} onSelect={(id) => hold(tile(), id)}>
              <PosterTile
                media={media()}
                referer={tile().posterCatalog ? refererFor(tile().posterCatalog!) : null}
                caption={caption()}
                onPress={() => press(tile())}
              />
            </HoldMenu>
          );
        }}
      </PosterGrid>
      <SourceSheet tile={choosing()} onClose={() => choosing.set(null)} />
    </View>
  );
}

/** This film is on several sources, so which one plays is chosen, with the remembered source ticked. */
function SourceSheet(props: { tile: WallTile | null; onClose: () => void }) {
  const current = () => {
    const m = props.tile?.match;
    return m ? bindingOf({ catalog: m.catalog, id: m.media.id, season: m.season }) : null;
  };
  return (
    <Panel open={!!props.tile} side="bottom" title={t("playback.choose_source")} onClose={props.onClose}>
      <View>
        <Each of={props.tile?.entries ?? []} key={(e) => `${e.instance}|${e.itemId}`}>
          {(entry, index) => (
            <View>
              <If when={index() > 0}>
                <Separator inset />
              </If>
              <ListItem
                title={instanceById(entry().instance)?.name ?? entry().instance}
                subtitle={[entry().title, entry().year, entry().remarks].filter(Boolean).join(" · ")}
                chevron={false}
                trailing={
                  <If when={current() && sameBinding(current()!, { instance: entry().instance, itemId: entry().itemId, title: "" })}>
                    <Icon name="check" size="sm" tone="highlight" />
                  </If>
                }
                onPress={() => {
                  const tile = props.tile;
                  props.onClose();
                  if (tile) openEntry(tile, entry());
                }}
              />
            </View>
          )}
        </Each>
      </View>
    </Panel>
  );
}
