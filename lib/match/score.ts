// Scores a film on a playback source: whether it is this film from the media library and how sure that is.
//
// The evidence and its points (added up):
// - the same external id (a Douban id, say) +100, the same kind of id with different values −30 (resource sites sometimes get it wrong, so this does not exclude outright);
// - the title: the same main name (`exact`, 60 title against title and 50 when alternative or original titles are involved), the same film written differently (`loose`, 40 / 30)
//   and one being the start of the other ("碟中谍7" and "碟中谍7：致命清算", title against title only and not when the longer one clearly states another season) 15.
//   Different season numbers do not count as the same;
// - the year: the same +20, one year apart +5 (release and streaming years often differ by one), one side unknown +10 and two or more years apart −40;
// - the directors and cast: two or more in common +20 and one +10.
// Excluded outright: a title that does not match without a shared id, years two or more apart without a shared id, anything that is not the main feature (extra)
//          and a film against a series (a shared id wins).
// Bands: 70 and above is a strong match (safe to use), 50 to 69 a weak one (used only without a strong one) and anything lower does not count.
// Two or more years apart or with different ids counts as a weak match at most ("凡人修仙传重制版" shares one Douban id with the original but not its year).
import type { Media, MediaKind, SourceItem } from "ntv-native";
import type { MatchTarget } from "./target";
import { normalizeName, type ParsedTitle, parseTitle, sameSeason } from "./title";

export type Tier = "strong" | "weak";

export interface Match {
  tier: Tier;
  /** The higher the surer; within one band it decides the order. */
  score: number;
}

/** The function judging one film, null when it does not match. */
export type Matcher = (item: SourceItem) => Match | null;

const STRONG = 70;
const WEAK = 50;

/** The title comparison's points: the same main name, the same film written differently and the same start. */
const TITLE_SCORE = {
  exact: { primary: 60, other: 50 },
  loose: { primary: 40, other: 30 },
  prefix: 15,
};

/** The same start needs at least this many characters, since something very short ("哪吒") catches anything. */
const MIN_PREFIX = 3;

function parseWithSeason(title: string, season: number | null): ParsedTitle {
  const p = parseTitle(title);
  return season !== null && p.season === null ? { ...p, season } : p;
}

/**
 * Builds the comparison function for a target (its title parsed once and used to compare many films).
 * With a season picked (a multi-season show) a title without a season number is compared as the picked season.
 */
export function createMatcher(target: MatchTarget): Matcher {
  const season = target.season;
  const primary = parseWithSeason(target.title, season);
  const others: ParsedTitle[] = [];
  if (target.originalTitle) others.push(parseWithSeason(target.originalTitle, season));
  for (let i = 0; i < target.aliases.length; i++) {
    const a = target.aliases[i];
    if (a) others.push(parseWithSeason(a, season));
  }

  let people: Set<string> | null = null;
  if (target.people.length > 0) {
    people = new Set<string>();
    for (let i = 0; i < target.people.length; i++) {
      const norm = normalizeName(target.people[i]);
      if (norm) people.add(norm);
    }
    if (people.size === 0) people = null;
  }

  const targetIdEntries = Object.entries(target.ids);
  const hasTargetIds = targetIdEntries.length > 0;
  const year = toYear(target.year);
  const targetKind = target.kind;

  return (item) => {
    if (item.kind === "extra") return null;
    const ids = hasTargetIds && item.ids ? compareIdEntries(targetIdEntries, item.ids) : "none";
    const idMatch = ids === "same";
    if (!idMatch && targetKind && item.kind && targetKind !== item.kind) return null;

    // Early year rejection before parsing titles/aliases when item.year already conflicts.
    const explicitItemYear = toYear(item.year);
    if (!idMatch && year !== null && explicitItemYear !== null && Math.abs(year - explicitItemYear) >= 2) {
      return null;
    }

    const itemTitle = parseTitle(item.title);
    const titleScore = compareTitlesLazy(primary, others, itemTitle, item.aliases);
    if (titleScore === 0 && !idMatch) return null;

    let score = titleScore;
    const itemYear = explicitItemYear ?? toYear(itemTitle.year);
    const yearGap = year !== null && itemYear !== null ? Math.abs(year - itemYear) : null;
    const yearConflict = yearGap !== null && yearGap >= 2;
    if (yearConflict && !idMatch) return null;
    score += yearGap === null ? 10 : yearGap === 0 ? 20 : yearGap === 1 ? 5 : -40;

    if (people !== null && item.people && item.people.length > 0) {
      let shared = 0;
      const itemPeople = item.people;
      for (let i = 0; i < itemPeople.length; i++) {
        if (people.has(normalizeName(itemPeople[i]))) {
          shared += 1;
          if (shared >= 2) break;
        }
      }
      score += shared >= 2 ? 20 : shared === 1 ? 10 : 0;
    }

    if (idMatch) score += 100;
    else if (ids === "different") score -= 30;

    const capped = yearConflict || ids === "different";
    if (score >= STRONG && !capped) return { tier: "strong", score };
    if (score >= WEAK) return { tier: "weak", score };
    return null;
  };
}

/**
 * Reverse matcher for library scraping: parses the source film's title and aliases ONCE,
 * then scores many catalog `Media` candidates against it without re-parsing the film per candidate.
 */
export function createReverseMatcher(film: {
  title: string;
  aliases: readonly string[];
  year: string | null;
  kind: MediaKind | null;
  season: number | null;
}): (candidate: Media) => Match | null {
  const itemTitle = parseTitle(film.title);
  const itemAliases: ParsedTitle[] = [];
  for (let i = 0; i < film.aliases.length; i++) {
    const a = film.aliases[i];
    if (a) itemAliases.push(parseTitle(a));
  }
  const itemYear = toYear(film.year) ?? toYear(itemTitle.year);
  const itemKind = film.kind;
  const filmSeason = film.season && film.season > 0 ? film.season : null;

  return (candidate) => {
    if (itemKind && candidate.kind && candidate.kind !== itemKind) return null;
    const year = toYear(candidate.year);
    const yearGap = year !== null && itemYear !== null ? Math.abs(year - itemYear) : null;
    if (yearGap !== null && yearGap >= 2) return null;

    const season = filmSeason !== null && candidate.kind === "tv" ? filmSeason : null;
    const primary = parseWithSeason(candidate.title, season);
    const other = candidate.originalTitle ? parseWithSeason(candidate.originalTitle, season) : null;

    let titleScore = pairScore(primary, itemTitle, true);
    if (titleScore < TITLE_SCORE.exact.primary) {
      if (other !== null) {
        const s = pairScore(other, itemTitle, false);
        if (s > titleScore) titleScore = s;
      }
      if (titleScore < TITLE_SCORE.exact.other && itemAliases.length > 0) {
        for (let j = 0; j < itemAliases.length; j++) {
          const s1 = pairScore(primary, itemAliases[j], false);
          if (s1 > titleScore) titleScore = s1;
          if (other !== null) {
            const s2 = pairScore(other, itemAliases[j], false);
            if (s2 > titleScore) titleScore = s2;
          }
          if (titleScore >= TITLE_SCORE.exact.other) break;
        }
      }
    }
    if (titleScore === 0) return null;

    const score = titleScore + (yearGap === null ? 10 : yearGap === 0 ? 20 : 5);
    if (score >= STRONG) return { tier: "strong", score };
    if (score >= WEAK) return { tier: "weak", score };
    return null;
  };
}

/** Orders the matching films by confidence (keeping the original order at the same score). */
export function rankItems(items: readonly SourceItem[], matcher: Matcher): Array<{ item: SourceItem; match: Match }> {
  const out: Array<{ item: SourceItem; match: Match }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const match = matcher(item);
    if (match !== null) out.push({ item, match });
  }
  if (out.length > 1) out.sort((a, b) => compareMatch(b.match, a.match));
  return out;
}

/** Returns at most the top `limit` matching films in confidence order (preserving input order on ties) without sorting the full list. */
export function topRankItems(
  items: readonly SourceItem[],
  matcher: Matcher,
  limit: number,
): Array<{ item: SourceItem; match: Match }> {
  if (limit <= 0) return [];
  const top: Array<{ item: SourceItem; match: Match }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const match = matcher(item);
    if (match === null) continue;
    if (top.length < limit) {
      let pos = top.length;
      while (pos > 0 && compareMatch(match, top[pos - 1].match) > 0) pos--;
      top.splice(pos, 0, { item, match });
    } else if (compareMatch(match, top[limit - 1].match) > 0) {
      let pos = limit - 1;
      while (pos > 0 && compareMatch(match, top[pos - 1].match) > 0) pos--;
      top.splice(pos, 0, { item, match });
      top.pop();
    }
  }
  return top;
}

/** Compares two matches: the stronger first and the score within a band. A positive result means a is better. */
export function compareMatch(a: Match, b: Match): number {
  if (a.tier !== b.tier) return a.tier === "strong" ? 1 : -1;
  return a.score - b.score;
}

/** The external ids: same for a shared one, different when both have the same kind with different values and none without anything comparable. */
function compareIdEntries(aEntries: readonly [string, string][], b: Record<string, string>): "same" | "different" | "none" {
  let compared = false;
  for (let i = 0; i < aEntries.length; i++) {
    const other = b[aEntries[i][0]];
    if (!other) continue;
    if (other === aEntries[i][1]) return "same";
    compared = true;
  }
  return compared ? "different" : "none";
}

/** The title's best score, parsing item aliases lazily only when primary-vs-title is not already an exact match. */
function compareTitlesLazy(
  primary: ParsedTitle,
  others: readonly ParsedTitle[],
  title: ParsedTitle,
  rawAliases: readonly string[] | undefined,
): number {
  let best = pairScore(primary, title, true);
  if (best >= TITLE_SCORE.exact.primary) return best;

  for (let i = 0; i < others.length; i++) {
    const s = pairScore(others[i], title, false);
    if (s > best) {
      best = s;
      if (best >= TITLE_SCORE.exact.other) return best;
    }
  }

  if (rawAliases && rawAliases.length > 0) {
    for (let j = 0; j < rawAliases.length; j++) {
      const parsedAlias = parseTitle(rawAliases[j]);
      const s0 = pairScore(primary, parsedAlias, false);
      if (s0 > best) {
        best = s0;
        if (best >= TITLE_SCORE.exact.other) return best;
      }
      for (let i = 0; i < others.length; i++) {
        const s = pairScore(others[i], parsedAlias, false);
        if (s > best) {
          best = s;
          if (best >= TITLE_SCORE.exact.other) return best;
        }
      }
    }
  }
  return best;
}

function pairScore(a: ParsedTitle, b: ParsedTitle, primary: boolean): number {
  if (sameSeason(a.season, b.season)) {
    if (a.exact === b.exact) return primary ? TITLE_SCORE.exact.primary : TITLE_SCORE.exact.other;
    if (a.loose === b.loose) return primary ? TITLE_SCORE.loose.primary : TITLE_SCORE.loose.other;
  }
  return primary && isPrefix(a, b) ? TITLE_SCORE.prefix : 0;
}

/** Returns true when `s` has at least `min` Unicode code points without allocating an array. */
function hasMinCodePoints(s: string, min: number): boolean {
  const len = s.length;
  if (len < min) return false;
  let count = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    if (++count >= min) return true;
  }
  return false;
}

/** One full title starts the other and the longer one does not clearly state another season ("权力的游戏" and "权力的游戏第二季" do not count). */
function isPrefix(a: ParsedTitle, b: ParsedTitle): boolean {
  const short = a.full.length <= b.full.length ? a : b;
  const long = short === a ? b : a;
  if (short.full.length < MIN_PREFIX || short.full === long.full || !long.full.startsWith(short.full)) return false;
  if (!hasMinCodePoints(short.full, MIN_PREFIX)) return false;
  return long.season === null || sameSeason(short.season, long.season);
}

/** A year text → a number, null when it is not a four digit year (zero-regex fast path). */
function toYear(text: string | null | undefined): number | null {
  if (!text) return null;
  const len = text.length;
  let i = 0;
  while (i < len && text.charCodeAt(i) <= 32) i++;
  if (i + 4 > len) return null;
  const d0 = text.charCodeAt(i) - 48;
  const d1 = text.charCodeAt(i + 1) - 48;
  const d2 = text.charCodeAt(i + 2) - 48;
  const d3 = text.charCodeAt(i + 3) - 48;
  if ((d0 | d1 | d2 | d3) < 0 || d0 > 9 || d1 > 9 || d2 > 9 || d3 > 9) return null;
  return d0 * 1000 + d1 * 100 + d2 * 10 + d3;
}
