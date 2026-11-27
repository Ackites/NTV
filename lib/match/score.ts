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
import type { SourceItem } from "ntv-native";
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

/**
 * Builds the comparison function for a target (its title parsed once and used to compare many films).
 * With a season picked (a multi-season show) a title without a season number is compared as the picked season.
 */
export function createMatcher(target: MatchTarget): Matcher {
  const parse = (title: string): ParsedTitle => {
    const p = parseTitle(title);
    return target.season !== null && p.season === null ? { ...p, season: target.season } : p;
  };
  const primary = parse(target.title);
  const others = [target.originalTitle, ...target.aliases].filter((t): t is string => !!t).map(parse);
  const people = new Set(target.people.map(normalizeName).filter(Boolean));
  const year = toYear(target.year);

  return (item) => {
    if (item.kind === "extra") return null;
    const ids = compareIds(target.ids, item.ids ?? {});
    const idMatch = ids === "same";
    if (!idMatch && target.kind && item.kind && target.kind !== item.kind) return null;

    const itemTitle = parseTitle(item.title);
    const itemAliases = (item.aliases ?? []).map(parseTitle);
    const titleScore = compareTitles(primary, others, itemTitle, itemAliases);
    if (titleScore === 0 && !idMatch) return null;

    let score = titleScore;
    const itemYear = toYear(item.year) ?? toYear(itemTitle.year);
    const yearGap = year !== null && itemYear !== null ? Math.abs(year - itemYear) : null;
    const yearConflict = yearGap !== null && yearGap >= 2;
    if (yearConflict && !idMatch) return null;
    score += yearGap === null ? 10 : yearGap === 0 ? 20 : yearGap === 1 ? 5 : -40;

    const shared = (item.people ?? []).filter((n) => people.has(normalizeName(n))).length;
    score += shared >= 2 ? 20 : shared === 1 ? 10 : 0;

    if (idMatch) score += 100;
    else if (ids === "different") score -= 30;

    const capped = yearConflict || ids === "different";
    if (score >= STRONG && !capped) return { tier: "strong", score };
    if (score >= WEAK) return { tier: "weak", score };
    return null;
  };
}

/** Orders the matching films by confidence (keeping the original order at the same score). */
export function rankItems(items: readonly SourceItem[], matcher: Matcher): Array<{ item: SourceItem; match: Match }> {
  return items
    .map((item) => ({ item, match: matcher(item) }))
    .filter((r): r is { item: SourceItem; match: Match } => r.match !== null)
    .sort((a, b) => compareMatch(b.match, a.match));
}

/** Compares two matches: the stronger first and the score within a band. A positive result means a is better. */
export function compareMatch(a: Match, b: Match): number {
  if (a.tier !== b.tier) return a.tier === "strong" ? 1 : -1;
  return a.score - b.score;
}

/** The external ids: same for a shared one, different when both have the same kind with different values and none without anything comparable. */
function compareIds(a: Record<string, string>, b: Record<string, string>): "same" | "different" | "none" {
  let compared = false;
  for (const [key, value] of Object.entries(a)) {
    const other = b[key];
    if (!other) continue;
    if (other === value) return "same";
    compared = true;
  }
  return compared ? "different" : "none";
}

/** The title's best score, comparing the target's title and alternative titles with the film's pairwise. */
function compareTitles(primary: ParsedTitle, others: ParsedTitle[], title: ParsedTitle, aliases: ParsedTitle[]): number {
  let best = pairScore(primary, title, true);
  if (best >= TITLE_SCORE.exact.primary) return best;
  for (const a of [primary, ...others]) {
    for (const b of [title, ...aliases]) {
      if (a === primary && b === title) continue;
      best = Math.max(best, pairScore(a, b, false));
    }
  }
  return best;
}

function pairScore(a: ParsedTitle, b: ParsedTitle, primary: boolean): number {
  const kind = primary ? "primary" : "other";
  if (sameSeason(a.season, b.season)) {
    if (a.exact === b.exact) return TITLE_SCORE.exact[kind];
    if (a.loose === b.loose) return TITLE_SCORE.loose[kind];
  }
  return primary && isPrefix(a, b) ? TITLE_SCORE.prefix : 0;
}

/** One full title starts the other and the longer one does not clearly state another season ("权力的游戏" and "权力的游戏第二季" do not count). */
function isPrefix(a: ParsedTitle, b: ParsedTitle): boolean {
  const [short, long] = a.full.length <= b.full.length ? [a, b] : [b, a];
  if (Array.from(short.full).length < MIN_PREFIX || short.full === long.full || !long.full.startsWith(short.full)) return false;
  return long.season === null || sameSeason(short.season, long.season);
}

/** A year text → a number, null when it is not a four digit year. */
function toYear(text: string | null | undefined): number | null {
  const m = /^\s*(\d{4})/.exec(text ?? "");
  return m ? Number(m[1]) : null;
}
