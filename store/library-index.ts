// The library index: the films scanned and the scrape results. There may be thousands, too many for Storage (capped at 5 MB and shared with the history, the favorites and so on),
// so it lives in a file (ntv-native's LibraryFiles: <app data dir>/library/index.json), read once at start-up and written back merged after changes.
// A change of structure bumps the version and the old data is dropped and scanned again (no migration).
//
// - entries: one per film (playback source instance + film id) carrying the title, year and kind the source gives, plus the match picked by hand;
// - scrapes: the scrape results (lib/library/scrape) under "media library plugin + normalized title + year + kind", recording a miss (null) too,
//   so a rescan does not request again; the "选择播放源" page filling in posters for films without one uses it as well.
import { batch, computed, type Signal, signal, untracked } from "nsh";
import { LibraryFiles, type MediaKind } from "ntv-native";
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

/** Mutable null-prototype backing store for scrapes (O(1) lookups without prototype collisions or O(S^2) cloning). */
let scrapesRecord: Record<string, ScrapeResult> = Object.create(null) as Record<string, ScrapeResult>;

/**
 * Restored manual matches waiting for their library entries to be scanned on this device.
 * Keyed by `manualMatchKey(instance, itemId)`; attached automatically as soon as matching entries appear.
 */
let pendingManuals: Record<string, ManualMatch> = Object.create(null) as Record<string, ManualMatch>;
let pendingManualCount = 0;

/** Stable key identifying one library film's manual match override across devices. */
export const manualMatchKey = (instance: string, itemId: string): string => `${instance}|${itemId}`;

/** Fine-grained per-key scrape signals created lazily by `scrapeOf(key)`. */
const scrapeSignals = new Map<string, Signal<ScrapeResult | undefined>>();

/** Cached O(1) entry counts per `${instance}|${root}`, rebuilt only when `entriesState` changes. */
const rootCounts = computed(() => {
  const counts = new Map<string, number>();
  for (const e of entriesState()) {
    const key = `${e.instance}|${e.root}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
});

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveWindowStart = 0;
let scrapeNotifyTimer: ReturnType<typeof setTimeout> | undefined;
let scrapeNotifyPending = false;
let lastScrapeNotifyAt = 0;
let entriesDirty = false;
let scrapesDirty = false;
let pendingManualsDirty = false;
let manualUpdatedAt = 0;
let manualUpdatedAtDirty = false;

function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  saveWindowStart = 0;
  const serialized: Record<string, unknown> = {
    version: VERSION,
    entries: untracked(entriesState),
    scrapes: scrapesRecord,
  };
  if (pendingManualCount > 0) serialized.pendingManual = pendingManuals;
  if (manualUpdatedAt > 0) serialized.manualMatchesUpdatedAt = manualUpdatedAt;
  const payload = JSON.stringify(serialized);
  Promise.resolve()
    .then(() => LibraryFiles.save(payload))
    .catch((e) => console.warn("saving the library index failed", e));
}

function scheduleSave() {
  const now = Date.now();
  if (saveWindowStart === 0) saveWindowStart = now;
  clearTimeout(saveTimer);
  const remaining = MAX_SAVE_DELAY - (now - saveWindowStart);
  saveTimer = setTimeout(flushSave, remaining <= 0 ? 0 : Math.min(SAVE_DELAY, remaining));
}

function bumpScrapes() {
  scrapeNotifyPending = false;
  lastScrapeNotifyAt = Date.now();
  scrapesVersion.update((v) => v + 1);
}

/**
 * Coalesces coarse `scrapesVersion` notifications: the first update in a quiet period notifies on the next microtask
 * (zero perceptible latency for single scrapes), while rapid bulk scraping batches updates into `SCRAPE_BURST_MS` slices.
 */
function notifyScrapesChanged(immediate = false) {
  if (immediate) {
    clearTimeout(scrapeNotifyTimer);
    scrapeNotifyTimer = undefined;
    bumpScrapes();
    return;
  }
  if (scrapeNotifyPending) return;
  scrapeNotifyPending = true;
  const elapsed = Date.now() - lastScrapeNotifyAt;
  if (elapsed >= SCRAPE_BURST_MS) {
    Promise.resolve().then(() => {
      if (scrapeNotifyPending) bumpScrapes();
    });
  } else {
    scrapeNotifyTimer = setTimeout(() => {
      scrapeNotifyTimer = undefined;
      if (scrapeNotifyPending) bumpScrapes();
    }, SCRAPE_BURST_MS - elapsed);
  }
}

function replaceScrapes(next: Record<string, ScrapeResult>, notifyImmediate: boolean) {
  scrapesRecord = Object.assign(Object.create(null) as Record<string, ScrapeResult>, next);
  for (const [k, sig] of scrapeSignals) sig.set(scrapesRecord[k]);
  notifyScrapesChanged(notifyImmediate);
}

/**
 * Read once at start-up, starting empty when it cannot be read or is in the wrong format. A change made before the read finishes (a scrape right after start-up) is merged:
 * the scrape results of both sides are kept (the changed one winning) and a changed film entry is the one used.
 * LibraryFiles' functions are synchronous while the stand-ins of the headless tests return Promises, and both are accepted.
 */
function attachPendingManuals(entries: LibraryEntry[]): LibraryEntry[] {
  if (pendingManualCount === 0) return entries;
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.manual !== null) {
      const key = manualMatchKey(entry.instance, entry.itemId);
      if (key in pendingManuals) {
        delete pendingManuals[key];
        pendingManualCount -= 1;
      }
      return entry;
    }
    const key = manualMatchKey(entry.instance, entry.itemId);
    const pending = pendingManuals[key];
    if (!pending) return entry;
    delete pendingManuals[key];
    pendingManualCount -= 1;
    changed = true;
    return { ...entry, manual: cloneManualMatch(pending) };
  });
  return changed ? next : entries;
}

function load() {
  Promise.resolve()
    .then(() => LibraryFiles.load())
    .then((text) => {
      const parsed = typeof text === "string" && text ? parseIndex(JSON.parse(text)) : null;
      if (!parsed) return;
      batch(() => {
        if (!pendingManualsDirty && parsed.pendingManual) {
          pendingManuals = Object.assign(Object.create(null) as Record<string, ManualMatch>, parsed.pendingManual);
          pendingManualCount = Object.keys(pendingManuals).length;
        }
        if (!manualUpdatedAtDirty && parsed.manualMatchesUpdatedAt !== undefined) {
          manualUpdatedAt = parsed.manualMatchesUpdatedAt;
        }
        if (!entriesDirty) entriesState.set(attachPendingManuals(parsed.entries));
        const merged = scrapesDirty && Object.keys(scrapesRecord).length > 0 ? { ...parsed.scrapes, ...scrapesRecord } : parsed.scrapes;
        replaceScrapes(merged, true);
      });
    })
    .catch((e) => console.warn("reading the library index failed", e))
    .finally(() => loaded.set(true));
}

/** Scanned library entries only (does NOT re-trigger when scrape results change). */
export const libraryEntries = (): LibraryEntry[] => entriesState();

/** O(1) entry count for one library directory (does NOT re-trigger when scrape results change). */
export function rootEntryCount(root: Pick<LibraryRoot, "instance" | "path"> | string, path?: string): number {
  const key = typeof root === "string" ? (path !== undefined ? `${root}|${path}` : root) : `${root.instance}|${root.path}`;
  return rootCounts().get(key) ?? 0;
}

/** Untracked O(1) lookup of a scrape result by key (for loops that already track `scrapesVersion` or run untracked). */
export const peekScrape = (key: string): ScrapeResult | undefined => scrapesRecord[key];

/** Subscribes to coarse scrape revision changes. */
export const trackScrapes = (): number => scrapesVersion();

/** Fine-grained reactive O(1) lookup of a single scrape key (only wakes when this exact key changes). */
export function scrapeOf(key: string): ScrapeResult | undefined {
  let sig = scrapeSignals.get(key);
  if (!sig) {
    sig = signal<ScrapeResult | undefined>(scrapesRecord[key]);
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
  scrapesRecord[key] = result;
  scrapeSignals.get(key)?.set(result);
  notifyScrapesChanged(false);
  scheduleSave();
}

/** Updates only the scanned entries list without touching scrapes. */
export function updateLibraryEntries(fn: (entries: LibraryEntry[]) => LibraryEntry[]) {
  const prev = untracked(entriesState);
  const computedNext = fn(prev);
  const manualChanged = manualMatchesDiffer(prev, computedNext);
  const next = attachPendingManuals(computedNext);
  if (next === prev) return;
  if (manualChanged) {
    manualUpdatedAt = Date.now();
    manualUpdatedAtDirty = true;
  }
  entriesDirty = true;
  entriesState.set(next);
  scheduleSave();
}

/** Last local or restored mutation timestamp (ms) of manual library matches (`0` when untouched). */
export const manualMatchesUpdatedAt = (): number => manualUpdatedAt;

/**
 * Exports all manual match overrides (both attached to scanned entries and pending overrides
 * awaiting a scan on this device) without including raw scanned entries or scrape caches.
 */
export function exportManualMatches(): Record<string, ManualMatch> {
  const out: Record<string, ManualMatch> = {};
  for (const [key, match] of Object.entries(pendingManuals)) {
    out[key] = cloneManualMatch(match);
  }
  for (const entry of untracked(entriesState)) {
    if (entry.manual) {
      out[manualMatchKey(entry.instance, entry.itemId)] = cloneManualMatch(entry.manual);
    }
  }
  return out;
}

/**
 * Restores manual match overrides onto existing scanned entries without modifying raw entries list
 * membership or scrape caches. Overrides for entries not yet scanned on this device are kept in a
 * pending map and attached automatically on the next library scan.
 *
 * When `restoredAt` is provided, sets the local `manualMatchesUpdatedAt` timestamp to `restoredAt`
 * rather than bumping to `Date.now()`.
 */
export function restoreManualMatches(
  entries: Record<string, ManualMatch>,
  mode: "replace" | "merge" = "merge",
  restoredAt?: number,
): number {
  const valid = parseManualMatches(entries);
  if (!valid) return 0;

  const validKeys = new Set(Object.keys(valid));
  const matchedKeys = new Set<string>();
  const currentEntries = untracked(entriesState);
  let entriesChanged = false;

  const nextEntries = currentEntries.map((entry) => {
    const key = manualMatchKey(entry.instance, entry.itemId);
    if (validKeys.has(key)) {
      matchedKeys.add(key);
      const nextManual = cloneManualMatch(valid[key]);
      if (sameManualMatch(entry.manual, nextManual)) return entry;
      entriesChanged = true;
      return { ...entry, manual: nextManual };
    }
    if (mode === "replace" && entry.manual !== null) {
      entriesChanged = true;
      return { ...entry, manual: null };
    }
    return entry;
  });

  const nextPending: Record<string, ManualMatch> =
    mode === "replace"
      ? (Object.create(null) as Record<string, ManualMatch>)
      : Object.assign(Object.create(null) as Record<string, ManualMatch>, pendingManuals);

  for (const key of matchedKeys) {
    delete nextPending[key];
  }
  for (const [key, match] of Object.entries(valid)) {
    if (!matchedKeys.has(key)) {
      nextPending[key] = cloneManualMatch(match);
    }
  }

  const nextPendingCount = Object.keys(nextPending).length;
  const pendingChanged = !sameManualMap(pendingManuals, nextPending);
  const nextUpdatedAt =
    restoredAt !== undefined && Number.isFinite(restoredAt) && restoredAt >= 0 ? restoredAt : undefined;
  const timestampChanged = nextUpdatedAt !== undefined && nextUpdatedAt !== manualUpdatedAt;

  if (nextUpdatedAt !== undefined) {
    manualUpdatedAt = nextUpdatedAt;
    manualUpdatedAtDirty = true;
  }

  if (entriesChanged || pendingChanged || timestampChanged) {
    pendingManualsDirty = true;
    pendingManuals = nextPending;
    pendingManualCount = nextPendingCount;
    if (entriesChanged) {
      entriesDirty = true;
      entriesState.set(nextEntries);
    }
    scheduleSave();
  }

  return validKeys.size;
}

/** Changes the index, with several changes merged into one write. */
export function updateLibraryIndex(fn: (current: LibraryIndex) => LibraryIndex) {
  const prevEntries = untracked(entriesState);
  const next = fn({ entries: prevEntries, scrapes: scrapesRecord });
  batch(() => {
    if (next.entries !== prevEntries) {
      const manualChanged = manualMatchesDiffer(prevEntries, next.entries);
      const hydrated = attachPendingManuals(next.entries);
      if (manualChanged) {
        manualUpdatedAt = Date.now();
        manualUpdatedAtDirty = true;
      }
      entriesDirty = true;
      entriesState.set(hydrated);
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

function parseManualMatch(raw: unknown): ManualMatch | null {
  const m = raw as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const catalog = str(m.catalog);
  const media = parseMedia(m.media);
  if (!catalog || !media) return null;
  const season = m.season === null || m.season === undefined ? null : num(m.season);
  return { catalog, media, season };
}

/** Validates a manual-match dictionary (`${instance}|${itemId}` -> `ManualMatch`), skipping individually damaged values. */
export function parseManualMatches(raw: unknown): Record<string, ManualMatch> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, ManualMatch> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key) continue;
    const match = parseManualMatch(value);
    if (match) out[key] = match;
  }
  return out;
}

function cloneManualMatch(m: ManualMatch): ManualMatch {
  return {
    catalog: m.catalog,
    media: { ...m.media },
    season: m.season,
  };
}

function sameManualMatch(a: ManualMatch | null, b: ManualMatch | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.catalog === b.catalog &&
    a.season === b.season &&
    a.media.id === b.media.id &&
    a.media.kind === b.media.kind &&
    a.media.title === b.media.title &&
    a.media.originalTitle === b.media.originalTitle &&
    a.media.year === b.media.year &&
    a.media.rating === b.media.rating &&
    a.media.poster === b.media.poster &&
    a.media.backdrop === b.media.backdrop
  );
}

function sameManualMap(a: Record<string, ManualMatch>, b: Record<string, ManualMatch>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => k in b && sameManualMatch(a[k], b[k]));
}

function manualMatchesDiffer(prev: readonly LibraryEntry[], next: readonly LibraryEntry[]): boolean {
  const prevManuals = new Map<string, ManualMatch>();
  for (const entry of prev) {
    if (entry.manual) prevManuals.set(manualMatchKey(entry.instance, entry.itemId), entry.manual);
  }
  let nextCount = 0;
  for (const entry of next) {
    if (!entry.manual) continue;
    nextCount += 1;
    const old = prevManuals.get(manualMatchKey(entry.instance, entry.itemId));
    if (!old || !sameManualMatch(old, entry.manual)) return true;
  }
  return nextCount !== prevManuals.size;
}

function parseIndex(
  raw: unknown,
): (LibraryIndex & { pendingManual?: Record<string, ManualMatch>; manualMatchesUpdatedAt?: number }) | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || r.version !== VERSION || !Array.isArray(r.entries)) return null;
  const entries: LibraryEntry[] = [];
  for (const item of r.entries) {
    const e = item as Record<string, unknown> | null;
    if (!e || !str(e.instance) || !str(e.itemId) || !str(e.title) || typeof e.root !== "string") continue;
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
      manual: parseManualMatch(e.manual),
    });
  }
  const scrapes: Record<string, ScrapeResult> = Object.create(null) as Record<string, ScrapeResult>;
  if (r.scrapes && typeof r.scrapes === "object") {
    for (const [key, value] of Object.entries(r.scrapes as Record<string, unknown>)) {
      const s = value as Record<string, unknown> | null;
      if (s && str(s.catalog)) {
        scrapes[key] = { catalog: s.catalog as string, media: parseMedia(s.media), season: num(s.season), at: num(s.at) ?? 0 };
      }
    }
  }
  const pendingManual = parseManualMatches(r.pendingManual) ?? undefined;
  const savedUpdatedAt = num(r.manualMatchesUpdatedAt);
  const manualMatchesUpdatedAt = savedUpdatedAt !== null && savedUpdatedAt >= 0 ? savedUpdatedAt : undefined;
  return { entries, scrapes, pendingManual, manualMatchesUpdatedAt };
}

load();
