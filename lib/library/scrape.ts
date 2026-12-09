// Scraping: a film on a playback source (title, year, kind) → its entry in the current home source (a media library plugin, TMDB / Douban) for its poster, rating and the rest.
// Both the library's poster wall and the "选择播放源" page filling in posters for films without one use it.
//
// - The title is searched in the library (falling back to the main title without season number, brackets and release tags, lib/match/keywords) and the candidates are compared with the film:
//   the playback source match scoring is used in reverse (lib/match/score, the candidate as the "target" and the film as the "playback source film"), a strong match is used directly and with only weak ones the best is used;
// - a title carrying a season number ("庆余年 第二季") is compared as that season and the number is recorded, so a multi-season show (TMDB) opens straight on it;
// - the result (a miss included) is stored in the library index under "media library plugin + normalized title + year + kind" and rescraped when the home source changes;
// - at most 2 scrapes run at once (the library API throttles) and one film is scraped once (a running scrape reuses the same Promise).
import type { Media, MediaKind } from "ntv-native";
import { untracked } from "nsh";
import { fetchSearch, primaryCatalog } from "../../store/catalog";
import { peekScrape, recordScrape, type ScrapedMedia, type ScrapeResult, trackScrapes } from "../../store/library-index";
import type { Plugin } from "../../store/plugins";
import { searchKeywords } from "../match/keywords";
import { compareMatch, createReverseMatcher, type Match } from "../match/score";
import { titleTarget } from "../match/target";
import { normalizeName, parseTitle } from "../match/title";
import { t } from "../i18n";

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
  trackScrapes();
  return peekScrape(scrapeKey(primaryCatalog().manifest.id, q));
}

const running = new Map<string, Promise<ScrapeResult>>();
/** O(1) head-indexed FIFO queue (avoids O(Q^2) Array.shift on thousands of pending library scrapes). */
const waiting: Array<() => void> = [];
let waitHead = 0;
let active = 0;

/** Scrapes one film, using an existing result and otherwise queueing a search in the library. A failure (network, plugin error) is not recorded and is retried next time.
 * One queued while the home source changes is no longer searched (it ends as a failure and is not recorded): the library rescrapes against the new source (scrapePending),
 * so an old queue running on would only waste requests and record entries found in the new source under the old one (fetching the detail from the wrong library when opened). */
export function scrape(q: ScrapeQuery): Promise<ScrapeResult> {
  const plugin = primaryCatalog();
  return scrapeFor(plugin, q, scrapeKey(plugin.manifest.id, q));
}

/** Internal fast path allowing callers like `scrapePending()` to hoist `primaryCatalog()` and pre-compute `key`. */
export function scrapeFor(plugin: Plugin, q: ScrapeQuery, key: string): Promise<ScrapeResult> {
  const known = peekScrape(key);
  if (known !== undefined) return Promise.resolve(known);
  const pending = running.get(key);
  if (pending !== undefined) return pending;
  const job = queued(async () => {
    if (untracked(primaryCatalog).manifest.id !== plugin.manifest.id) throw new Error(t("library.home_source_changed"));
    const found = await lookup(plugin, q);
    const result: ScrapeResult = { catalog: plugin.manifest.id, media: found?.media ?? null, season: found?.season ?? null, at: Date.now() };
    recordScrape(key, result);
    return result;
  }).finally(() => running.delete(key));
  running.set(key, job);
  return job;
}

/** Queue execution, at most CONCURRENCY at a time, with O(1) amortized dequeue. */
function queued<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      active += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          if (waitHead < waiting.length) {
            const next = waiting[waitHead++];
            if (waitHead >= waiting.length) {
              waiting.length = 0;
              waitHead = 0;
            } else if (waitHead >= 256) {
              waiting.splice(0, waitHead);
              waitHead = 0;
            }
            next();
          }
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
  if (q.aliases.length === 0) return keywords;
  const seen = new Set<string>();
  for (let i = 0; i < keywords.length; i++) seen.add(keywords[i].toLowerCase());
  const out = keywords.slice();
  let added = 0;
  for (let i = 0; i < q.aliases.length && added < ALIAS_SEARCHES; i++) {
    const a = q.aliases[i].trim();
    if (!a) continue;
    const lower = a.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(a);
    added++;
  }
  return out;
}

/** Searches in the home source `plugin` with several keywords in turn, stopping at a strong match and otherwise using the best weak one. */
async function lookup(plugin: Plugin, q: ScrapeQuery): Promise<{ media: ScrapedMedia; season: number | null } | null> {
  const season = parseTitle(q.title).season;
  // Parse the film's title and aliases once and reuse across all search candidates.
  const scoreCandidate = createReverseMatcher({ title: q.title, aliases: q.aliases, year: q.year, kind: q.kind, season });
  let best: { media: Media; match: Match } | null = null;
  const keywords = lookupKeywords(q, season);
  for (let k = 0; k < keywords.length; k++) {
    const page = await fetchSearch(plugin, keywords[k], 1);
    const items = page.items;
    for (let i = 0; i < items.length; i++) {
      const media = items[i];
      const match = scoreCandidate(media);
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
