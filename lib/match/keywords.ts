// The keywords searched on a playback source. A resource site's search mostly means "the title contains the keyword", so a library title with a few extra characters (a season number, a subtitle, a tag) finds nothing
// and the title is tried first with shorter, looser forms after it:
// 1. the title as it is ("庆余年 第二季");
// 2. without the season number, the bracketed content and the release tags ("庆余年", which finds "庆余年2" and "庆余年第二季");
// 3. the main title before a colon or a dash ("碟中谍7：致命清算" → "碟中谍7"), at least two characters;
// 4. an alternative title with Chinese characters (Douban's alternative titles, TMDB's traditional Chinese ones and so on).
// Resource sites title their videos in Chinese, so a title without Chinese characters (a library shown in English) gives way to the first
// Chinese alternative title, which the steps above start from, and is searched after the other alternative titles.
// A keyword containing an earlier one would only return part of that one's results, so it is not searched. At most 3.
// With season 2 or later picked (a multi-season show) "片名第N季" is searched first (Chinese numerals being what resource sites mostly write) and then the order above follows:
// searching only the title mixes every season of a long-running show with other films of the same name and the first page may not hold the season wanted.
import type { MatchTarget } from "./target";
import { chineseNumber, hasHan, hasMinCodePoints } from "./title";

const MAX_KEYWORDS = 3;

/** The season number forms (matching the parsing in title.ts, only used to strip them here). */
const SEASON = /第\s*(?:[0-9]{1,3}|[零〇一二两三四五六七八九十百]{1,4})\s*[季部]|\b(?:season|series)\s*\d{1,2}\b|完结季|最终季/gi;
const BRACKETED = /[(（[【〔][^)）\]】〕]*[)）\]】〕]/g;
const MULTI_SPACE = /\s+/g;
/** The separators between a main title and a subtitle: a colon, a dash and a middle dot. */
const SUBTITLE = /\s*[:：—–]+\s*|\s+-\s+/;

export function searchKeywords(target: MatchTarget): string[] {
  const aliases = target.aliases.map((a) => a.trim()).filter((a) => a && hasHan(a));
  const shown = target.title.trim();
  const title = hasHan(shown) || aliases.length === 0 ? shown : aliases[0];
  const base = title.replace(SEASON, " ").replace(BRACKETED, " ").replace(MULTI_SPACE, " ").trim();
  const sepIdx = base.search(SUBTITLE);
  const main = sepIdx >= 0 ? base.slice(0, sepIdx).trim() : base;

  const out: string[] = [];
  const outLower: string[] = [];
  const tryAdd = (keyword: string): boolean => {
    if (!keyword) return false;
    const k = keyword.toLowerCase();
    if (outLower.some((prev) => k.includes(prev))) return false;
    out.push(keyword);
    outLower.push(k);
    return out.length >= MAX_KEYWORDS;
  };

  if (target.season !== null && target.season > 1 && tryAdd(`${base}第${chineseNumber(target.season)}季`)) return out;
  if (tryAdd(title) || tryAdd(base) || (hasMinCodePoints(main, 2) && tryAdd(main))) return out;

  for (let i = title === shown ? 0 : 1; i < aliases.length; i++) {
    if (tryAdd(aliases[i])) return out;
  }
  if (title !== shown) tryAdd(shown);
  return out;
}
