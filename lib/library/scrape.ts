// Scraping: a film on a playback source (title, year, kind) → its entry in the current home source (a media library plugin, TMDB / Douban) for its poster, rating and the rest.
// Both the library's poster wall and the "选择播放源" page filling in posters for films without one use it.
//
// - The title is searched in the library (falling back to the main title without season number, brackets and release tags, lib/match/keywords) and the candidates are compared with the film:
//   the playback source match scoring is used in reverse (lib/match/score, the candidate as the "target" and the film as the "playback source film"), a strong match is used directly and with only weak ones the best is used;
// - a title carrying a season number ("庆余年 第二季") is compared as that season and the number is recorded, so a multi-season show (TMDB) opens straight on it;
// - the result (a miss included) is stored in the library index under "media library plugin + normalized title + year + kind" and rescraped when the home source changes;
// - at most 2 scrapes run at once (the library API throttles) and one film is scraped once (a running scrape reuses the same Promise).
import type { Media, MediaKind, SourceItem } from "ntv-native";
import { primaryCatalog, fetchSearch } from "../../store/catalog";
import { libraryIndex, type ScrapedMedia, type ScrapeResult, updateLibraryIndex } from "../../store/library-index";
import { searchKeywords } from "../match/keywords";
import { compareMatch, createMatcher, type Match } from "../match/score";
import { titleTarget } from "../match/target";
import { normalizeName, parseTitle } from "../match/title";

/** One film to scrape. */
export interface ScrapeQuery {
  title: string;
  /** The alternative titles (the English title, the folder name), searched when the title finds nothing good and counted in the comparison. */
  aliases: readonly string[];
  year: string | null;
  kind: MediaKind | null;
}

const CONCURRENCY = 2;
/** How many alternative titles are searched at most after the title's keywords. */
const ALIAS_SEARCHES = 2;

/** The key of a scrape result: media library plugin + normalized title + year + kind. */
export const scrapeKey = (catalog: string, q: ScrapeQuery) =>
  `${catalog}|${normalizeName(q.title)}|${q.year ?? ""}|${q.kind ?? ""}`;

/** The existing scrape result (from the current home source); undefined when never scraped. */
export function scraped(q: ScrapeQuery): ScrapeResult | undefined {
  return libraryIndex().scrapes[scrapeKey(primaryCatalog().manifest.id, q)];
}

const running = new Map<string, Promise<ScrapeResult>>();
const waiting: Array<() => void> = [];
let active = 0;

export function scrape(q: ScrapeQuery): Promise<ScrapeResult> {
  const plugin = primaryCatalog();
  const key = scrapeKey(plugin.manifest.id, q);
  const known = libraryIndex().scrapes[key];
  if (known) return Promise.resolve(known);
  const pending = running.get(key);
  if (pending) return pending;
  const job = queued(async () => {
    const found = await lookup(q);
    const result: ScrapeResult = { catalog: plugin.manifest.id, media: found?.media ?? null, season: found?.season ?? null, at: Date.now() };
    updateLibraryIndex((index) => ({ ...index, scrapes: { ...index.scrapes, [key]: result } }));
    return result;
  }).finally(() => running.delete(key));
  running.set(key, job);
  return job;
}

/** Queue execution, at most CONCURRENCY at a time. */
function queued<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      active += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          waiting.shift()?.();
        });
    };
    if (active < CONCURRENCY) start();
    else waiting.push(start);
  });
}

/**
 * Which keywords to search: first the title's several forms (lib/match/keywords) and then the alternative titles (the English name recognized on a cloud drive and the folder name,
 * since a Chinese title scribbled on a folder finds nothing where the English release name often does).
 */
function lookupKeywords(q: ScrapeQuery, season: number | null): string[] {
  const keywords = searchKeywords({ ...titleTarget(q.title), season: season && season > 0 ? season : null });
  const extra = q.aliases
    .map((a) => a.trim())
    .filter((a) => a && !keywords.some((k) => k.toLowerCase() === a.toLowerCase()))
    .slice(0, ALIAS_SEARCHES);
  return [...keywords, ...extra];
}

async function lookup(q: ScrapeQuery): Promise<{ media: ScrapedMedia; season: number | null } | null> {
  const plugin = primaryCatalog();
  const season = parseTitle(q.title).season;
  // This film counts as the "playback source film" and the candidate as the "target" for scoring
  const item: SourceItem = { id: "", title: q.title, year: q.year, kind: q.kind ?? undefined, aliases: [...q.aliases], ids: {}, people: [] };
  let best: { media: Media; match: Match } | null = null;
  for (const keyword of lookupKeywords(q, season)) {
    const page = await fetchSearch(plugin, keyword, 1);
    for (const media of page.items) {
      const match = createMatcher({
        title: media.title,
        originalTitle: media.originalTitle ?? null,
        aliases: [],
        year: media.year ?? null,
        kind: media.kind,
        ids: {},
        people: [],
        // A multi-season show: compared as the season the title states
        season: season && season > 0 && media.kind === "tv" ? season : null,
      })(item);
      if (match && (!best || compareMatch(match, best.match) > 0)) best = { media, match };
    }
    if (best?.match.tier === "strong") break;
  }
  if (!best) return null;
  const m = best.media;
  return {
    media: {
      id: m.id,
      kind: m.kind,
      title: m.title,
      originalTitle: m.originalTitle ?? null,
      year: m.year ?? null,
      rating: m.rating ?? null,
      poster: m.poster ?? null,
      backdrop: m.backdrop ?? null,
    },
    season: season && season > 0 && m.kind === "tv" ? season : null,
  };
}
