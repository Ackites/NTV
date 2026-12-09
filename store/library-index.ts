// The library index: the films scanned and the scrape results. There may be thousands, too many for Storage (capped at 5 MB and shared with the history, the favorites and so on),
// so it lives in a file (ntv-native's LibraryFiles: <app data dir>/library/index.json), read once at start-up and written back merged after changes.
// A change of structure bumps the version and the old data is dropped and scanned again (no migration).
//
// - entries: one per film (playback source instance + film id) carrying the title, year and kind the source gives, plus the match picked by hand;
// - scrapes: the scrape results (lib/library/scrape) under "media library plugin + normalized title + year + kind", recording a miss (null) too,
//   so a rescan does not request again; the "选择播放源" page filling in posters for films without one uses it as well.
import { LibraryFiles, type MediaKind } from "ntv-native";
import { batch, type Signal, signal, untracked } from "nsh";
import type { LibraryRoot } from "./library";

const VERSION = 1;
/** Trailing-edge debounce (ms) before persisting index changes to disk. */
const SAVE_DELAY = 1000;
/** Maximum delay (ms) between periodic disk checkpoints during continuous bulk scraping. */
const MAX_SAVE_DELAY = 4000;
/** Coalescing window (ms) for coarse `scrapesVersion` UI updates during bulk scraping bursts. */
const SCRAPE_BURST_MS = 120;

/** The media library entry scraped: the fields needed to show the poster wall and open the detail. */
export interface ScrapedMedia {
  id: string;
  kind: MediaKind;
  title: string;
  originalTitle: string | null;
  year: string | null;
  rating: number | null;
  poster: string | null;
  backdrop: string | null;
}

/** One scrape result: the media library plugin it was found in, the entry found (null for a miss) and the season number the title stated (used when opening a multi-season show). */
export interface ScrapeResult {
  catalog: string;
  media: ScrapedMedia | null;
  season: number | null;
  at: number;
}

/** The match picked by hand ("选择影片"), which wins over the scrape result. */
export interface ManualMatch {
  catalog: string;
  media: ScrapedMedia;
  season: number | null;
}

/** One film in the library: a film on a playback source. */
export interface LibraryEntry {
  instance: string;
  itemId: string;
  title: string;
  /** The alternative titles (the English name the plugin recognized, the folder name and so on), searched when the title finds nothing good. */
  aliases: string[];
  year: string | null;
  kind: "movie" | "tv" | null;
  remarks: string | null;
  poster: string | null;
  /** The library directory it was found in (SourceFolder.path), deleted along with the directory. */
  root: string;
  /** When it was first found (ms), which orders "recently added". */
  addedAt: number;
  manual: ManualMatch | null;
}

export interface LibraryIndex {
  entries: LibraryEntry[];
  scrapes: Record<string, ScrapeResult>;
}

/** Separate reactive channels so scrape completions never invalidate entry-only subscribers (e.g. LibraryFolders). */
const entriesState = signal<LibraryEntry[]>([]);
const scrapesVersion = signal(0);
const loaded = signal(false);

/** Mutable backing store for scrapes (eliminates O(S^2) object cloning across thousands of scrapes). */
let scrapesRecord: Record<string, ScrapeResult> = Object.create(null) as Record<string, ScrapeResult>;
const scrapesMap = new Map<string, ScrapeResult>();

/** Fine-grained per-key scrape signals created lazily by `scrapeOf(key)`. */
const scrapeSignals = new Map<string, Signal<ScrapeResult | undefined>>();

/** Cached O(1) entry counts per `${instance}|${root}`, rebuilt only when `entriesState` changes. */
let rootCountsCache: { entries: LibraryEntry[]; counts: Map<string, number> } | null = null;

/** Cached `{ entries, scrapes }` view object for `libraryIndex()` callers. */
let viewCache: { entries: LibraryEntry[]; version: number; index: LibraryIndex } | null = null;

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveWindowStart = 0;
let scrapeNotifyTimer: ReturnType<typeof setTimeout> | undefined;
let scrapeNotifyPending = false;
let lastScrapeNotifyAt = 0;
let entriesDirty = false;
let scrapesDirty = false;

function rebuildRootCounts(entries: LibraryEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const key = `${e.instance}|${e.root}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  rootCountsCache = { entries, counts };
  return counts;
}

function flushSave() {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  saveWindowStart = 0;
  const payload = JSON.stringify({
    version: VERSION,
    entries: untracked(entriesState),
    scrapes: scrapesRecord,
  });
  Promise.resolve()
    .then(() => LibraryFiles.save(payload))
    .catch((e) => console.warn("saving the library index failed", e));
}

function scheduleSave() {
  const now = Date.now();
  if (saveWindowStart === 0) saveWindowStart = now;
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  const remaining = MAX_SAVE_DELAY - (now - saveWindowStart);
  const delay = remaining <= 0 ? 0 : Math.min(SAVE_DELAY, remaining);
  saveTimer = setTimeout(flushSave, delay);
}

/**
 * Coalesces coarse `scrapesVersion` notifications: the first update in a quiet period notifies on the next microtask
 * (zero perceptible latency for single scrapes), while rapid bulk scraping batches updates into `SCRAPE_BURST_MS` slices.
 */
function notifyScrapesChanged(immediate = false) {
  if (immediate) {
    if (scrapeNotifyTimer !== undefined) {
      clearTimeout(scrapeNotifyTimer);
      scrapeNotifyTimer = undefined;
    }
    scrapeNotifyPending = false;
    lastScrapeNotifyAt = Date.now();
    scrapesVersion.update((v) => v + 1);
    return;
  }
  if (scrapeNotifyPending) return;
  scrapeNotifyPending = true;
  const elapsed = Date.now() - lastScrapeNotifyAt;
  if (elapsed >= SCRAPE_BURST_MS) {
    Promise.resolve().then(() => {
      if (!scrapeNotifyPending) return;
      scrapeNotifyPending = false;
      lastScrapeNotifyAt = Date.now();
      scrapesVersion.update((v) => v + 1);
    });
  } else {
    scrapeNotifyTimer = setTimeout(() => {
      scrapeNotifyTimer = undefined;
      if (!scrapeNotifyPending) return;
      scrapeNotifyPending = false;
      lastScrapeNotifyAt = Date.now();
      scrapesVersion.update((v) => v + 1);
    }, SCRAPE_BURST_MS - elapsed);
  }
}

function replaceScrapes(next: Record<string, ScrapeResult>, notifyImmediate: boolean) {
  scrapesMap.clear();
  for (const k in next) {
    if (Object.prototype.hasOwnProperty.call(next, k)) scrapesMap.set(k, next[k]);
  }
  scrapesRecord = next;
  if (scrapeSignals.size > 0) {
    for (const [k, sig] of scrapeSignals) {
      sig.set(scrapesMap.get(k));
    }
  }
  notifyScrapesChanged(notifyImmediate);
}

/**
 * Read once at start-up, starting empty when it cannot be read or is in the wrong format. A change made before the read finishes (a scrape right after start-up) is merged:
 * the scrape results of both sides are kept (the changed one winning) and a changed film entry is the one used.
 * LibraryFiles' functions are synchronous while the stand-ins of the headless tests return Promises, and both are accepted.
 */
function load() {
  Promise.resolve()
    .then(() => LibraryFiles.load())
    .then((text) => {
      const parsed = typeof text === "string" && text ? parseIndex(JSON.parse(text)) : null;
      if (!parsed) return;
      batch(() => {
        if (!entriesDirty) {
          entriesState.set(parsed.entries);
        }
        if (scrapesDirty && scrapesMap.size > 0) {
          const mergedScrapes: Record<string, ScrapeResult> = { ...parsed.scrapes, ...scrapesRecord };
          replaceScrapes(mergedScrapes, true);
        } else {
          replaceScrapes(parsed.scrapes, true);
        }
      });
    })
    .catch((e) => console.warn("reading the library index failed", e))
    .finally(() => loaded.set(true));
}

/** Coarse library index view (subscribed to both `entries` and `scrapes`). */
export function libraryIndex(): LibraryIndex {
  const entries = entriesState();
  const version = scrapesVersion();
  if (viewCache !== null && viewCache.entries === entries && viewCache.version === version) {
    return viewCache.index;
  }
  const index: LibraryIndex = { entries, scrapes: scrapesRecord };
  viewCache = { entries, version, index };
  return index;
}

/** Scanned library entries only (does NOT re-trigger when scrape results change). */
export const libraryEntries = (): LibraryEntry[] => entriesState();

/** O(1) entry count for one library directory (does NOT re-trigger when scrape results change). */
export function rootEntryCount(root: Pick<LibraryRoot, "instance" | "path"> | string, path?: string): number {
  const entries = entriesState();
  const counts = rootCountsCache !== null && rootCountsCache.entries === entries ? rootCountsCache.counts : rebuildRootCounts(entries);
  const key = typeof root === "string" ? (path !== undefined ? `${root}|${path}` : root) : `${root.instance}|${root.path}`;
  return counts.get(key) ?? 0;
}

/** Untracked O(1) lookup of a scrape result by key (for loops that already track `scrapesVersion` or run untracked). */
export const peekScrape = (key: string): ScrapeResult | undefined => scrapesMap.get(key);

/** Subscribes to coarse scrape revision changes (used by `lib/library/scrape.ts` `scraped()`). */
export const trackScrapes = (): number => scrapesVersion();

/** Fine-grained reactive O(1) lookup of a single scrape key (only wakes when this exact key changes). */
export function scrapeOf(key: string): ScrapeResult | undefined {
  let sig = scrapeSignals.get(key);
  if (!sig) {
    sig = signal<ScrapeResult | undefined>(scrapesMap.get(key));
    scrapeSignals.set(key, sig);
  }
  return sig();
}

export const libraryIndexLoaded = () => loaded();

/**
 * Records one scrape result in O(1) without cloning the `scrapes` dictionary.
 * Immediately updates fine-grained `scrapeOf(key)` subscribers, coalesces coarse wall notifications, and debounces disk saves.
 */
export function recordScrape(key: string, result: ScrapeResult) {
  scrapesDirty = true;
  scrapesMap.set(key, result);
  scrapesRecord[key] = result;
  scrapeSignals.get(key)?.set(result);
  notifyScrapesChanged(false);
  scheduleSave();
}

/** Updates only the scanned entries list without touching scrapes. */
export function updateLibraryEntries(fn: (entries: LibraryEntry[]) => LibraryEntry[]) {
  const prev = untracked(entriesState);
  const next = fn(prev);
  if (next === prev) return;
  entriesDirty = true;
  entriesState.set(next);
  scheduleSave();
}

/** Changes the index, with several changes merged into one write. */
export function updateLibraryIndex(fn: (current: LibraryIndex) => LibraryIndex) {
  const prevEntries = untracked(entriesState);
  const current: LibraryIndex = { entries: prevEntries, scrapes: scrapesRecord };
  const next = fn(current);
  batch(() => {
    if (next.entries !== prevEntries) {
      entriesDirty = true;
      entriesState.set(next.entries);
    }
    if (next.scrapes !== scrapesRecord) {
      scrapesDirty = true;
      replaceScrapes(next.scrapes, false);
    }
  });
  scheduleSave();
}

// ---------------------------------------------------------------- Validation on reading back

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseMedia(raw: unknown): ScrapedMedia | null {
  const m = raw as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || !str(m.id) || !str(m.title) || (m.kind !== "movie" && m.kind !== "tv")) return null;
  return {
    id: m.id as string,
    kind: m.kind,
    title: m.title as string,
    originalTitle: str(m.originalTitle),
    year: str(m.year),
    rating: num(m.rating),
    poster: str(m.poster),
    backdrop: str(m.backdrop),
  };
}

function parseIndex(raw: unknown): LibraryIndex | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || r.version !== VERSION || !Array.isArray(r.entries)) return null;
  const entries: LibraryEntry[] = [];
  for (let i = 0; i < r.entries.length; i++) {
    const e = r.entries[i] as Record<string, unknown> | null;
    if (!e || !str(e.instance) || !str(e.itemId) || !str(e.title) || typeof e.root !== "string") continue;
    const manual = e.manual as Record<string, unknown> | null;
    const manualMedia = manual ? parseMedia(manual.media) : null;
    entries.push({
      instance: e.instance as string,
      itemId: e.itemId as string,
      title: e.title as string,
      aliases: Array.isArray(e.aliases) ? e.aliases.filter((a): a is string => typeof a === "string") : [],
      year: str(e.year),
      kind: e.kind === "movie" || e.kind === "tv" ? e.kind : null,
      remarks: str(e.remarks),
      poster: str(e.poster),
      root: e.root,
      addedAt: num(e.addedAt) ?? 0,
      manual: manual && manualMedia && str(manual.catalog) ? { catalog: manual.catalog as string, media: manualMedia, season: num(manual.season) } : null,
    });
  }
  const scrapes: Record<string, ScrapeResult> = {};
  if (r.scrapes && typeof r.scrapes === "object") {
    for (const [key, value] of Object.entries(r.scrapes as Record<string, unknown>)) {
      const s = value as Record<string, unknown> | null;
      if (!s || !str(s.catalog)) continue;
      scrapes[key] = { catalog: s.catalog as string, media: parseMedia(s.media), season: num(s.season), at: num(s.at) ?? 0 };
    }
  }
  return { entries, scrapes };
}

load();
