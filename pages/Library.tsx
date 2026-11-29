// The library: the films in the directories picked on each playback source, scraped into a poster wall (lib/library/wall). It is a tab on a phone and opened from the library button of a tablet's top bar.
//
// - a row at the top: all / films / series, with a refresh (a rescan, spinning while it runs) and the directory management at the right;
// - a poster tap opens the detail of the media matched, recording this source's film as the source (straight in with one source, and choosing which one plays with several);
//   an unmatched one goes to picking the media by hand, and a long press offers choosing the source and correcting the match;
// - opening it scrapes whatever is unscraped (against the new home source after a change).
import { signal, untracked, View } from "nsh";
import { PosterTile } from "../components/MediaTiles";
import { PosterGrid } from "../components/PosterGrid";
import { queryOf, scanLibrary, scanning, scrapePending } from "../lib/library/scan";
import { scraped } from "../lib/library/scrape";
import { buildWall, type Resolution, type WallTile } from "../lib/library/wall";
import { nav, openMedia } from "../nav";
import { bindingOf, sameBinding } from "../store/bindings";
import { primaryCatalog } from "../store/catalog";
import { activeInstances, instanceById } from "../store/instances";
import { type LibraryEntry, libraryIndex } from "../store/library-index";
import { libraryRoots } from "../store/library";
import { refererFor } from "../store/plugins";
import {
  Button,
  Chip,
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
  TabBarSpacer,
} from "../ui";

type Kind = "all" | "movie" | "tv";
const KINDS: { id: Kind; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "movie", label: "电影" },
  { id: "tv", label: "剧集" },
];

export function Library() {
  if (TABLET) {
    return (
      <Page title="片库" onBack={() => nav.pop()}>
        <LibraryWall />
      </Page>
    );
  }
  return <LibraryWall />;
}

/** The media a film matched: the one picked by hand (from the same home source) first and the scrape result otherwise. */
function resolve(entry: LibraryEntry): Resolution {
  const catalog = primaryCatalog().manifest.id;
  if (entry.manual && entry.manual.catalog === catalog) return entry.manual;
  return scraped(queryOf(entry));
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

function LibraryWall() {
  const kind = signal<Kind>("all");
  /** The poster whose source is being chosen. */
  const choosing = signal<WallTile | null>(null);
  untracked(scrapePending);
  const tiles = () => {
    const alive = new Set(activeInstances().map((a) => a.instance.id));
    const all = buildWall(
      libraryIndex().entries.filter((e) => alive.has(e.instance)),
      resolve,
    );
    return kind() === "all" ? all : all.filter((t) => t.kind === kind());
  };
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
        <Each of={KINDS} key={(k) => k.id}>
          {(k) => <Chip label={k().label} selected={kind() === k().id} onPress={() => kind.set(k().id)} />}
        </Each>
        <View class="flex-1" />
        <If when={!scanning()} else={<View class="size-11 items-center justify-center"><Spinner size="sm" /></View>}>
          <IconButton icon="refresh" label="重新扫描" variant="glass" disabled={libraryRoots().length === 0} onPress={() => void scanLibrary()} />
        </If>
        <IconButton icon="folder" label="片库目录" variant="glass" onPress={() => nav.push({ name: "library-folders" })} />
      </View>
      <PosterGrid
        each={tiles()}
        keyExtractor={(t) => t.key}
        contentClass={`pt-2 ${PAGE_END}`}
        footer={TABLET ? undefined : <TabBarSpacer />}
        empty={
          <If
            when={libraryRoots().length > 0}
            else={
              <Empty icon="film" title="片库是空的">
                <Button label="添加目录" icon="plus" onPress={pick} />
              </Empty>
            }
          >
            <If when={!scanning()} else={<View class="items-center p-8"><Spinner /></View>}>
              <Empty icon="film" title="没有影片" />
            </If>
          </If>
        }
      >
        {(tile) => (
          <HoldMenu
            actions={[
              ...(tile().entries.length > 1 && tile().match ? [{ id: "sources", label: "选择播放源" }] : []),
              { id: "correct", label: "更正匹配" },
            ]}
            onSelect={(id) => hold(tile(), id)}
          >
            <PosterTile
              media={{ title: tile().title, poster: tile().poster, backdrop: null, year: tile().year, rating: tile().match?.media.rating ?? null }}
              referer={tile().posterCatalog ? refererFor(tile().posterCatalog!) : null}
              caption={tile().entries.length > 1 ? `${tile().entries.length} 个来源` : (tile().year ?? tile().entries[0].remarks ?? " ")}
              onPress={() => press(tile())}
            />
          </HoldMenu>
        )}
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
    <Panel open={!!props.tile} side="bottom" title="选择播放源" onClose={props.onClose}>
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
