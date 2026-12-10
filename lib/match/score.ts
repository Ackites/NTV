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
import { hasMinCodePoints, normalizeName, type ParsedTitle, parseTitle, sameSeason } from "./title";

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
const TITLE_SCORE = { exact: { primary: 60, other: 50 }, loose: { primary: 40, other: 30 }, prefix: 15 };
/** The same start needs at least this many characters, since something very short ("哪吒") catches anything. */
const MIN_PREFIX = 3;
/** A four digit year after optional ASCII whitespace/control characters. */
const LEADING_YEAR = /^[\x00-\x20]*(\d{4})/;

function parseWithSeason(title: string, season: number | null): ParsedTitle {
  const p = parseTitle(title);
  return season !== null && p.season === null ? { ...p, season } : p;
}

const yearPoints = (gap: number | null) => (gap === null ? 10 : gap === 0 ? 20 : gap === 1 ? 5 : -40);

const toMatch = (score: number, capped = false): Match | null =>
  score >= STRONG && !capped ? { tier: "strong", score } : score >= WEAK ? { tier: "weak", score } : null;

/**
 * Builds the comparison function for a target (its title parsed once and used to compare many films).
 * With a season picked (a multi-season show) a title without a season number is compared as the picked season.
 */
export function createMatcher(target: MatchTarget): Matcher {
  const { season, kind: targetKind } = target;
  const primary = parseWithSeason(target.title, season);
  const others: ParsedTitle[] = [];
  if (target.originalTitle) others.push(parseWithSeason(target.originalTitle, season));
  for (const a of target.aliases) {
    if (a) others.push(parseWithSeason(a, season));
  }

  let people: Set<string> | null = null;
  if (target.people.length > 0) {
    people = new Set(target.people.map(normalizeName).filter(Boolean));
    if (people.size === 0) people = null;
  }

  const targetIdEntries = Object.entries(target.ids);
  const year = toYear(target.year);

  return (item) => {
    if (item.kind === "extra") return null;
    const ids = targetIdEntries.length > 0 && item.ids ? compareIdEntries(targetIdEntries, item.ids) : "none";
    const idMatch = ids === "same";
    if (!idMatch && targetKind && item.kind && targetKind !== item.kind) return null;

    // Early year rejection before parsing titles/aliases when item.year already conflicts.
    const explicitItemYear = toYear(item.year);
    if (!idMatch && year !== null && explicitItemYear !== null && Math.abs(year - explicitItemYear) >= 2) return null;

    const itemTitle = parseTitle(item.title);
    const titleScore = scoreTitles(primary, others, itemTitle, item.aliases);
    if (titleScore === 0 && !idMatch) return null;

    const itemYear = explicitItemYear ?? toYear(itemTitle.year);
    const yearGap = year !== null && itemYear !== null ? Math.abs(year - itemYear) : null;
    const yearConflict = yearGap !== null && yearGap >= 2;
    if (yearConflict && !idMatch) return null;

    let score = titleScore + yearPoints(yearGap);
    if (people !== null && item.people?.length) {
      let shared = 0;
      for (const person of item.people) {
        if (people.has(normalizeName(person)) && ++shared >= 2) break;
      }
      score += shared >= 2 ? 20 : shared === 1 ? 10 : 0;
    }
    if (idMatch) score += 100;
    else if (ids === "different") score -= 30;

    return toMatch(score, yearConflict || ids === "different");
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
  const itemAliases = film.aliases.filter(Boolean).map(parseTitle);
  const itemYear = toYear(film.year) ?? toYear(itemTitle.year);
  const filmSeason = film.season && film.season > 0 ? film.season : null;

  return (candidate) => {
    if (film.kind && candidate.kind && candidate.kind !== film.kind) return null;
    const year = toYear(candidate.year);
    const yearGap = year !== null && itemYear !== null ? Math.abs(year - itemYear) : null;
    if (yearGap !== null && yearGap >= 2) return null;

    const season = filmSeason !== null && candidate.kind === "tv" ? filmSeason : null;
    const primary = parseWithSeason(candidate.title, season);
    const others = candidate.originalTitle ? [parseWithSeason(candidate.originalTitle, season)] : [];
    const titleScore = scoreTitles(primary, others, itemTitle, itemAliases);
    if (titleScore === 0) return null;

    return toMatch(titleScore + yearPoints(yearGap));
  };
}

/** Orders the matching films by confidence (keeping the original order at the same score). */
export function rankItems(items: readonly SourceItem[], matcher: Matcher): Array<{ item: SourceItem; match: Match }> {
  const out: Array<{ item: SourceItem; match: Match }> = [];
  for (const item of items) {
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
  for (const item of items) {
    const match = matcher(item);
    if (match === null) continue;
    if (top.length >= limit && compareMatch(match, top[limit - 1].match) <= 0) continue;
    let pos = top.length < limit ? top.length : limit - 1;
    while (pos > 0 && compareMatch(match, top[pos - 1].match) > 0) pos--;
    top.splice(pos, 0, { item, match });
    if (top.length > limit) top.pop();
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
  for (const [k, v] of aEntries) {
    const other = b[k];
    if (!other) continue;
    if (other === v) return "same";
    compared = true;
  }
  return compared ? "different" : "none";
}

/** Scores titles against each other, parsing raw string aliases lazily and accepting pre-parsed aliases for reverse matching. */
function scoreTitles(
  primary: ParsedTitle,
  others: readonly ParsedTitle[],
  title: ParsedTitle,
  aliases: readonly (string | ParsedTitle)[] | undefined,
): number {
  let best = pairScore(primary, title, true);
  if (best >= TITLE_SCORE.exact.primary) return best;

  for (const other of others) {
    best = Math.max(best, pairScore(other, title, false));
    if (best >= TITLE_SCORE.exact.other) return best;
  }

  if (aliases?.length) {
    for (const raw of aliases) {
      const alias = typeof raw === "string" ? parseTitle(raw) : raw;
      best = Math.max(best, pairScore(primary, alias, false));
      if (best >= TITLE_SCORE.exact.other) return best;
      for (const other of others) {
        best = Math.max(best, pairScore(other, alias, false));
        if (best >= TITLE_SCORE.exact.other) return best;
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

/** One full title starts the other and the longer one does not clearly state another season ("权力的游戏" and "权力的游戏第二季" do not count). */
function isPrefix(a: ParsedTitle, b: ParsedTitle): boolean {
  const [short, long] = a.full.length <= b.full.length ? [a, b] : [b, a];
  if (short.full.length < MIN_PREFIX || short.full === long.full || !long.full.startsWith(short.full)) return false;
  if (!hasMinCodePoints(short.full, MIN_PREFIX)) return false;
  return long.season === null || sameSeason(short.season, long.season);
}

/** A year text → a number, null when it does not start with a four digit year. */
function toYear(text: string | null | undefined): number | null {
  const m = text ? LEADING_YEAR.exec(text) : null;
  return m ? Number(m[1]) : null;
}
