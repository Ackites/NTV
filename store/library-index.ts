// The library index: the films scanned and the scrape results. There may be thousands, too many for Storage (capped at 5 MB and shared with the history, the favorites and so on),
// so it lives in a file (ntv-native's LibraryFiles: <app data dir>/library/index.json), read once at start-up and written back merged within a second of a change.
// A change of structure bumps the version and the old data is dropped and scanned again (no migration).
//
// - entries: one per film (playback source instance + film id) carrying the title, year and kind the source gives, plus the match picked by hand;
// - scrapes: the scrape results (lib/library/scrape) under "media library plugin + normalized title + year + kind", recording a miss (null) too,
//   so a rescan does not request again; the "选择播放源" page filling in posters for films without one uses it as well.
import { LibraryFiles, type MediaKind } from "ntv-native";
import { signal, untracked } from "nsh";
import process from "process";

const VERSION = 1;
/** The app data directory, passed to LibraryFiles (which does not fetch it itself, since a timer callback cannot). */
const DATA_DIR = process.dataDir;
/** The delay (ms) before the merged write. */
const SAVE_DELAY = 1000;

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

const EMPTY: LibraryIndex = { entries: [], scrapes: {} };

const state = signal<LibraryIndex>(EMPTY);
const loaded = signal(false);
let saveTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Read once at start-up, starting empty when it cannot be read or is in the wrong format. A change made before the read finishes (a scrape right after start-up) is merged:
 * the scrape results of both sides are kept (the changed one winning) and a changed film entry is the one used.
 * LibraryFiles' functions are synchronous while the stand-ins of the headless tests return Promises, and both are accepted.
 */
function load() {
  Promise.resolve()
    .then(() => LibraryFiles.load(DATA_DIR))
    .then((text) => {
      const parsed = typeof text === "string" && text ? parseIndex(JSON.parse(text)) : null;
      if (!parsed) return;
      const current = untracked(state);
      state.set(
        dirty
          ? { entries: current.entries.length > 0 ? current.entries : parsed.entries, scrapes: { ...parsed.scrapes, ...current.scrapes } }
          : parsed,
      );
    })
    .catch((e) => console.warn("reading the library index failed", e))
    .finally(() => loaded.set(true));
}

let dirty = false;

export const libraryIndex = () => state();
export const libraryIndexLoaded = () => loaded();

/** Changes the index, with several changes within a second merged into one write. */
export function updateLibraryIndex(fn: (current: LibraryIndex) => LibraryIndex) {
  dirty = true;
  state.set(fn(untracked(state)));
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    Promise.resolve()
      .then(() => LibraryFiles.save(DATA_DIR, JSON.stringify({ version: VERSION, ...untracked(state) })))
      .catch((e) => console.warn("saving the library index failed", e));
  }, SAVE_DELAY);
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
  for (const value of r.entries) {
    const e = value as Record<string, unknown> | null;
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
