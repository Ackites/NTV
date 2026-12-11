// The library: the films in the directories picked on each playback source, scraped into a poster wall (lib/library/wall). It is a tab on a phone and opened from the library button of a tablet's top bar.
//
// - a row at the top: all / movies / series / other, with a refresh (a rescan, spinning while it runs) and the directory management at the right;
// - portrait 2:3 cards by default, switching automatically to 16:9 horizontal cards when filtering "other" or when every displayed tile is unscraped;
// - tapping a scraped tile opens catalog MediaDetail (or picks the source when multi-source); tapping an unscraped tile runs `openUnscrapedTile` (direct to Player for a single video, non-catalog MediaDetail for multi-file folders);
// - long-pressing any tile offers Open details, Choose source (multi-entry), Correct the match, Custom cover (`Picker.pickFiles` -> Layer 4), and Reset cover (when a custom cover exists);
// - visible-only lazy cover extraction (`ensureEntryCover`) runs strictly for currently rendered cells and cancels via `AbortController` on scroll recycle, filter change, or unmount.
import { batch, cleanup, computed, effect, Picker, type PickedFile, reduceMotion, safeArea, Scroll, signal, Text, untracked, View } from "nsh";
import { Toast, ToastStack, type ToastTransitionStatus } from "nsh/base";
import { PosterTile } from "../components/MediaTiles";
import { type GridAspect, PosterGrid } from "../components/PosterGrid";
import {
  coverRevision,
  ensureEntryCover,
  hasCachedCover,
  hasCustomCover,
  isSidecarPosterUrl,
  resetCustomCover,
  resolveCoverBlobUrl,
  saveCustomCover,
  tileDisplayPoster,
} from "../lib/covers";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { openUnscrapedTile } from "../lib/library/open-unscraped";
import { queryOf, scanLibrary, scanning, scrapePending } from "../lib/library/scan";
import { scrapeKey } from "../lib/library/scrape";
import { buildWall, type Resolution, type WallTile } from "../lib/library/wall";
import { coverKeyForEntry, isNtvCoverUri, ntvCoverUri, sourceCatalogKey } from "../lib/non-catalog";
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
  DividedList,
  Empty,
  ENTER,
  EXIT,
  GUTTER_X,
  HoldMenu,
  Icon,
  IconButton,
  ListItem,
  Page,
  PAGE_END,
  Panel,
  Spinner,
  TABLET,
} from "../ui";

type Kind = "all" | "movie" | "tv" | "other";

/** Maximum custom cover image size accepted from the system file picker (16 MiB). */
const MAX_COVER_IMAGE_BYTES = 16 * 1024 * 1024;
/** Auto-dismiss lifetime (ms) for transient cover status toasts. */
const STATUS_TOAST_TIMEOUT = 3000;

interface StatusToastItem {
  id: number;
  message: string;
  tone: "ok" | "error";
  status: ToastTransitionStatus;
}

/** The filters by kind (read while rendering, so they follow the language). */
const kinds = (): { id: Kind; label: string }[] => [
  { id: "all", label: t("common.all") },
  { id: "movie", label: t("library.movies") },
  { id: "tv", label: t("library.series") },
  { id: "other", label: t("library.others") },
];

async function readPickedBytes(file: File): Promise<Uint8Array> {
  if (typeof file.bytes === "function") return await file.bytes();
  return new Uint8Array(await file.arrayBuffer());
}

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

/** Opens a scraped film: the detail of the media matched, recording this source's film as the source. */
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
  /** The tile whose source is being chosen. */
  const choosing = signal<WallTile | null>(null);
  /** Known Layer 4 custom cover overrides keyed by cover key (kept at page scope so recycled List cells never leak state). */
  const customCovers = signal<Record<string, true>>({});
  const toasts = signal<readonly StatusToastItem[]>([]);

  let disposed = false;
  let openAbort: AbortController | null = null;
  let toastSeq = 0;
  const toastTimers = new Map<number, { enter?: ReturnType<typeof setTimeout>; expiry?: ReturnType<typeof setTimeout>; exit?: ReturnType<typeof setTimeout> }>();

  const clearToastTimers = (id: number) => {
    const tmr = toastTimers.get(id);
    if (!tmr) return;
    clearTimeout(tmr.enter);
    clearTimeout(tmr.expiry);
    clearTimeout(tmr.exit);
    toastTimers.delete(id);
  };

  const dismissToast = (id: number) => {
    const current = untracked(toasts).find((item) => item.id === id);
    if (!current || current.status === "ending") return;
    const tmr = toastTimers.get(id) ?? {};
    clearTimeout(tmr.enter);
    clearTimeout(tmr.expiry);
    tmr.enter = undefined;
    tmr.expiry = undefined;
    toasts.set(untracked(toasts).map((item) => (item.id === id ? { ...item, status: "ending" } : item)));
    tmr.exit = setTimeout(() => {
      clearToastTimers(id);
      if (!disposed) toasts.set(untracked(toasts).filter((item) => item.id !== id));
    }, EXIT.duration);
    toastTimers.set(id, tmr);
  };

  const showStatusToast = (message: string, tone: "ok" | "error") => {
    if (disposed) return;
    const id = ++toastSeq;
    for (const prev of untracked(toasts)) clearToastTimers(prev.id);
    const tmr: { enter?: ReturnType<typeof setTimeout>; expiry?: ReturnType<typeof setTimeout>; exit?: ReturnType<typeof setTimeout> } = {};
    toastTimers.set(id, tmr);
    toasts.set([{ id, message, tone, status: "starting" }]);
    tmr.enter = setTimeout(() => {
      tmr.enter = undefined;
      if (disposed) return;
      toasts.set(untracked(toasts).map((item) => (item.id === id ? { ...item, status: "present" } : item)));
      tmr.expiry = setTimeout(() => dismissToast(id), STATUS_TOAST_TIMEOUT);
    }, 16);
  };

  cleanup(() => {
    disposed = true;
    openAbort?.abort();
    openAbort = null;
    for (const id of [...toastTimers.keys()]) clearToastTimers(id);
  });

  const setCustomCoverFlag = (key: string, exists: boolean) => {
    customCovers.update((prev) => {
      if (Boolean(prev[key]) === exists) return prev;
      if (exists) return { ...prev, [key]: true };
      const { [key]: _removed, ...rest } = prev;
      return rest;
    });
  };

  const displayPosterOf = (tile: WallTile): string | null => {
    const entry = tile.entries[0];
    const key = entry ? coverKeyForEntry(entry.instance, entry.itemId) : null;
    const hasCustom = key ? customCovers()[key] === true : false;
    if (key) coverRevision(key);
    return tileDisplayPoster(tile, hasCustom && key ? ntvCoverUri(key) : null);
  };

  untracked(scrapePending);
  // Defer wall rebuilds while the Library tab is hidden; track entries + coarse scrapes + roots once and use untracked O(1) peekScrape per entry.
  const allTiles = computed<WallTile[]>((prev) => {
    if (!props.active && prev) return prev;
    const catalog = primaryCatalog().manifest.id;
    const roots = libraryRoots();
    trackScrapes();
    const resolveFor = (entry: LibraryEntry): Resolution =>
      entry.manual && entry.manual.catalog === catalog ? entry.manual : peekScrape(scrapeKey(catalog, queryOf(entry)));
    const alive = new Set(activeInstances().map((a) => a.instance.id));
    return buildWall(
      libraryEntries().filter((e) => alive.has(e.instance)),
      resolveFor,
      { roots },
    );
  });
  const tiles = computed(() => {
    const all = allTiles();
    const k = kind();
    return k === "all" ? all : all.filter((tile) => tile.kind === k);
  });
  /** Switch automatically to 16:9 horizontal cards for the "Other" filter or when every displayed tile is unscraped. */
  const gridAspect = computed<GridAspect>(() => {
    if (kind() === "other") return "landscape";
    const list = tiles();
    if (list.length > 0 && list.every((tile) => !tile.scraped)) return "landscape";
    return "poster";
  });
  const hasRoots = computed(() => libraryRoots().length > 0);

  const launchUnscraped = (tile: WallTile, entry: LibraryEntry) => {
    openAbort?.abort();
    const controller = new AbortController();
    openAbort = controller;
    const poster = untracked(() => displayPosterOf(tile));
    void openUnscrapedTile(tile, entry, { poster, signal: controller.signal }).finally(() => {
      if (openAbort === controller) openAbort = null;
    });
  };

  const openDetails = (tile: WallTile) => {
    const entry = tile.entries[0];
    if (!entry) return;
    if (tile.scraped && tile.match) {
      openEntry(tile, entry);
      return;
    }
    nav.push({
      name: "media",
      catalog: sourceCatalogKey(entry.instance),
      id: entry.itemId,
      title: tile.title,
      poster: untracked(() => displayPosterOf(tile)),
      backdrop: null,
      season: null,
    });
  };

  const pickCustomCover = async (tile: WallTile) => {
    const entry = tile.entries[0];
    if (!entry) return;
    const key = coverKeyForEntry(entry.instance, entry.itemId);
    let picked: PickedFile[];
    try {
      picked = await Picker.pickFiles({
        multiple: false,
        filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp"] }],
        maxSize: MAX_COVER_IMAGE_BYTES,
      });
    } catch (err) {
      if (!disposed) showStatusToast(t("library.cover_failed", { reason: errorMessage(err) }), "error");
      return;
    }
    if (disposed || picked.length === 0) return;
    const item = picked[0];
    if (item.status === "tooLarge" || !item.file) {
      showStatusToast(t("library.cover_failed", { reason: t("common.failed") }), "error");
      return;
    }
    try {
      const bytes = await readPickedBytes(item.file);
      if (disposed) return;
      if (bytes.byteLength === 0) {
        showStatusToast(t("library.cover_failed", { reason: t("common.failed") }), "error");
        return;
      }
      const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      const ok = await saveCustomCover(key, base64);
      if (disposed) return;
      if (ok) {
        batch(() => {
          setCustomCoverFlag(key, true);
          showStatusToast(t("library.cover_updated"), "ok");
        });
        void resolveCoverBlobUrl(key).catch(() => {});
      } else {
        showStatusToast(t("library.cover_failed", { reason: t("common.failed") }), "error");
      }
    } catch (err) {
      if (!disposed) showStatusToast(t("library.cover_failed", { reason: errorMessage(err) }), "error");
    }
  };

  const resetTileCover = async (tile: WallTile) => {
    const entry = tile.entries[0];
    if (!entry) return;
    const key = coverKeyForEntry(entry.instance, entry.itemId);
    try {
      await resetCustomCover(key);
      if (disposed) return;
      batch(() => {
        setCustomCoverFlag(key, false);
        showStatusToast(t("library.cover_updated"), "ok");
      });
    } catch (err) {
      if (!disposed) showStatusToast(t("library.cover_failed", { reason: errorMessage(err) }), "error");
    }
  };

  const press = (tile: WallTile) => {
    if (tile.entries.length > 1) {
      choosing.set(tile);
      return;
    }
    const entry = tile.entries[0];
    if (!entry) return;
    if (tile.scraped && tile.match) {
      openEntry(tile, entry);
      return;
    }
    launchUnscraped(tile, entry);
  };

  const hold = (tile: WallTile, id: string) => {
    if (id === "details") openDetails(tile);
    else if (id === "sources") choosing.set(tile);
    else if (id === "custom-cover") void pickCustomCover(tile);
    else if (id === "reset-cover") void resetTileCover(tile);
    else correct(tile);
  };

  const pick = () => nav.push({ name: "library-pick" });

  return (
    <View class="flex-1">
      <View class={`flex-row items-center gap-2 pt-3 pb-1 ${GUTTER_X}`}>
        <Scroll horizontal scrollbar={false} class="flex-1" contentClass="flex-row items-center gap-2">
          <Each of={kinds()} key={(k) => k.id}>
            {(k) => <Chip label={k().label} selected={isKind(k().id)} onPress={() => kind.set(k().id)} />}
          </Each>
        </Scroll>
        <If when={!scanning()} else={<View class="size-11 items-center justify-center"><Spinner size="sm" /></View>}>
          <IconButton icon="refresh" label={t("library.rescan")} variant="glass" disabled={!hasRoots()} onPress={() => void scanLibrary()} />
        </If>
        <IconButton icon="folder" label={t("library.folders")} variant="glass" onPress={() => nav.push({ name: "library-folders" })} />
      </View>
      <PosterGrid
        each={tiles()}
        aspect={gridAspect()}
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
          // Run lazy cover checks/extraction strictly for currently rendered cells; aborts on recycle, filter change, or unmount.
          effect(() => {
            if (!props.active) return;
            const cur = tile();
            const entry = cur.entries[0];
            if (!entry) return;
            const key = coverKeyForEntry(entry.instance, entry.itemId);
            coverRevision(key);
            const controller = new AbortController();
            cleanup(() => controller.abort());

            void hasCustomCover(key).then((isCustom) => {
              if (controller.signal.aborted) return;
              setCustomCoverFlag(key, isCustom);
              if (isCustom && !untracked(() => hasCachedCover(key))) {
                void resolveCoverBlobUrl(key, controller.signal).catch(() => {});
              }
            });

            const shouldEnsure = !cur.scraped || isSidecarPosterUrl(entry.poster) || !cur.poster;
            if (shouldEnsure) {
              void ensureEntryCover(entry, { allowVideoExtract: !cur.scraped, signal: controller.signal }).then((uri) => {
                if (controller.signal.aborted || !uri) return;
                if (!untracked(() => hasCachedCover(key))) {
                  void resolveCoverBlobUrl(key, controller.signal).catch(() => {});
                }
              });
            }
          });

          const media = computed(() => {
            const cur = tile();
            return {
              title: cur.title,
              poster: displayPosterOf(cur),
              backdrop: null,
              year: cur.year,
              rating: cur.match?.media.rating ?? null,
            };
          });
          const posterReferer = computed(() => {
            const poster = media().poster;
            if (!poster || isNtvCoverUri(poster)) return null;
            const catalog = tile().posterCatalog;
            return catalog ? refererFor(catalog) : null;
          });
          const actions = computed(() => {
            const cur = tile();
            const entry = cur.entries[0];
            const key = entry ? coverKeyForEntry(entry.instance, entry.itemId) : null;
            const hasCustom = key ? customCovers()[key] === true : false;
            return [
              { id: "details", label: t("library.open_details") },
              ...(cur.entries.length > 1 ? [{ id: "sources", label: t("playback.choose_source") }] : []),
              { id: "correct", label: t("library.correct") },
              { id: "custom-cover", label: t("library.custom_cover") },
              ...(hasCustom ? [{ id: "reset-cover", label: t("library.reset_cover") }] : []),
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
                aspect={gridAspect()}
                referer={posterReferer()}
                caption={caption()}
                onPress={() => press(tile())}
              />
            </HoldMenu>
          );
        }}
      </PosterGrid>
      <SourceSheet tile={choosing()} onClose={() => choosing.set(null)} onSelectUnscraped={launchUnscraped} />
      <View
        class="absolute inset-x-0 bottom-0 items-center px-4"
        style={{ pointerEvents: "box-none", paddingBottom: safeArea().bottom + (TABLET ? 24 : 88) }}
      >
        <ToastStack
          placement="bottomCenter"
          motion={{ duration: ENTER.duration, exitDuration: EXIT.duration }}
          onCancel={() => {
            const list = untracked(toasts);
            const last = list[list.length - 1];
            if (last) dismissToast(last.id);
          }}
          class="w-full max-w-[420px]"
        >
          <Each of={toasts()} key={(item) => item.id}>
            {(item) => (
              <Toast
                transitionStatus={item().status}
                accessibilityLabel={item().message}
                swipeDirection="down"
                onDismissRequest={() => dismissToast(item().id)}
                class="transition duration-200 ease-out"
                startingClass={reduceMotion() ? "opacity-0" : "opacity-0 translate-y-3"}
                endingClass="opacity-0 ease-in"
              >
                <View class="min-h-12 flex-row items-center gap-3 overflow-hidden rounded-(--radius) border border-border bg-popover px-4">
                  <Icon name={item().tone === "error" ? "alert" : "check"} size="sm" tone={item().tone === "error" ? "destructive" : "muted"} />
                  <Text class="flex-1 py-3 text-[15px] text-popover-foreground line-clamp-2">{item().message}</Text>
                </View>
              </Toast>
            )}
          </Each>
        </ToastStack>
      </View>
    </View>
  );
}

/** This item is on several sources, so which one opens/plays is chosen, with the remembered source ticked when matched. */
function SourceSheet(props: {
  tile: WallTile | null;
  onClose: () => void;
  onSelectUnscraped: (tile: WallTile, entry: LibraryEntry) => void;
}) {
  const current = () => {
    const m = props.tile?.match;
    return m ? bindingOf({ catalog: m.catalog, id: m.media.id, season: m.season }) : null;
  };
  return (
    <Panel open={!!props.tile} side="bottom" title={t("playback.choose_source")} onClose={props.onClose}>
      <View>
        <DividedList each={props.tile?.entries ?? []} key={(e) => `${e.instance}|${e.itemId}`} inset>
          {(entry) => (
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
                if (!tile) return;
                if (tile.scraped && tile.match) openEntry(tile, entry());
                else props.onSelectUnscraped(tile, entry());
              }}
            />
          )}
        </DividedList>
      </View>
    </Panel>
  );
}
