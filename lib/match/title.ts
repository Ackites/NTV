// Title parsing: a media library (Douban, TMDB and others) and a playback source (resource sites and others) often write the same film differently, so a title is split into comparable parts before matching.
//
// The differences actually seen (samples in ext/ntv-native/tests/fixtures/maccms):
// - whitespace, punctuation, full and half width forms, case and zero width characters ("​一念永恒 完结季​");
// - the season number forms: "第二季", "第2季", "第二十四季", "Season 2", "S02" or a bare number at the end ("庆余年2", "音乐缘计划3");
//   no season number counts as season 1 while "完结季" and "最终季" name no season and clash with none;
// - release and quality tags: "(国语)", "粤语版", "[HD]", "(剧版)", "动画版", "重制版", "未删减版" and so on;
// - a year directly at the end: "挖2026", "创伤2026".
//
// The result comes in two levels: `exact` only levels the writing (whitespace, punctuation, full and half width, the season number form) and being equal means "the same title"
// while `loose` also drops the bracketed content, the release tags and a trailing year, where being equal means the same film written differently (or a different version of the same name, which the year and the rest settle).
import { GenerationalCache } from "../cache";

/** A parsed title. */
export interface ParsedTitle {
  /** The whole title with only the writing levelled (the season number kept), for comparing "one starts the other". */
  full: string;
  /** The main name (the season number taken out) with only the writing levelled: whitespace and punctuation removed, full width turned half width and lowercased. */
  exact: string;
  /** The main name also without the bracketed content, the release tags and a trailing year, the same as `exact` when nothing is left. */
  loose: string;
  /** The season number (or sequel index): null when absent (season 1 for the comparison) and 0 for "完结季" and the like, which name no season. */
  season: number | null;
  /** The year carried at the end of the title ("挖2026"); null without one. */
  year: string | null;
}

/** Naming no season (the final season). */
export const UNKNOWN_SEASON = 0;

const CACHE_SIZE = 2048;
const parseCache = new GenerationalCache<string, ParsedTitle>(CACHE_SIZE);
const normCache = new GenerationalCache<string, string>(CACHE_SIZE);

/** Zero width and soft hyphen characters, which turn up in resource sites' titles now and then. */
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;

/** Whitespace, punctuation and symbols. */
const PUNCTUATION = /[\p{P}\p{S}\s]/gu;

/** Hoisted trailing whitespace/punctuation trimmer used inside stripTags. */
const TRAILING_PUNCT_WS = /[\s\p{P}]+$/u;

/** Hoisted integer check for parseNumber. */
const DIGITS_ONLY = /^\d+$/;

/** Hoisted Han script test for hasHan. */
const HAN_RE = /\p{Script=Han}/u;

/** Hoisted Chinese digit lookup table for parseNumber. */
const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** "第N季" and "第N部" with Chinese or Arabic numerals. */
const NTH_SEASON = /第\s*([0-9]{1,3}|[零〇一二两三四五六七八九十百]{1,4})\s*[季部]/;

/** The English season numbers: season 2, series 2 and s02 (with no letter or digit before or after the s). */
const EN_SEASON = /(?:\bseason|\bseries)\s*(\d{1,2})\b|(?<![a-z0-9])s(\d{1,2})(?![a-z0-9])/;

/** The forms naming no season. */
const FINAL_SEASON = /完结季|最终季|final\s*season/;

/** Matched brackets with their content (《》 are title marks wrapping the whole title and do not count). */
const BRACKETED = /\([^()]*\)|\[[^[\]]*\]|【[^【】]*】|〔[^〔〕]*〕/g;

/**
 * The release and quality tags at the end (possibly several in a row, removed one by one). The words in "xx版" are mostly ordinary ones (剧, 动画, 特别), so the 版 is required;
 * a language or quality may stand alone; an English abbreviation cannot follow a letter or digit ("cats" is not "ca" plus "ts").
 * A theatrical version, a film version and remakes such as "中国版" and "韩版" change which film it is and are left out.
 * The series, animation, live action and remade versions are dropped only in loose, since versions of the same name need the year and the credits to tell apart.
 */
const VERSION_TAG = new RegExp(
  "(?:(?:国语|粤语|普通话|国粤|台配|日语|英语|韩语|原声|双语|未删减|删减|完整|加长|导演剪辑|剪辑|精编|特别|纪念|抢先|先行" +
    "|剧|电视剧|网剧|动画|动漫|真人|重制|修复|高清|超清|蓝光)版" +
    "|国语|粤语|普通话|台配|中字|中英双字|中英字幕|双语|高清|超清|蓝光" +
    "|(?<![a-z0-9])(?:hd|bd|4k|1080p|720p|tc|ts))$",
);

/** A trailing year: 1900 to 2039. */
const TRAILING_YEAR = /(?:19\d\d|20[0-3]\d)$/;

/** A trailing one or two digit index (not starting with 0) with no digit before it: "庆余年2". */
const TRAILING_NUMBER = /(?<!\d)([1-9]\d?)$/;

/** Matches any character outside NFKC-invariant Basic Latin (<= 0x7E) and CJK Unified Ideographs (0x4E00..0x9FFF). */
const NEEDS_NFKC = /[^\x00-\x7e\u4e00-\u9fff]/;

/** Matches any uppercase ASCII letter. */
const HAS_UPPER = /[A-Z]/;

/** Matches any bracket that stripTags removes. */
const HAS_BRACKET = /[([\u3010\u3014]/;

/** Matches trailing characters that could end a VERSION_TAG (version/language/quality suffix). */
const MAYBE_VERSION_END = /[版语话配字幕清光dpkcs]$/;

/**
 * Levelling the writing: NFKC decomposition, zero-width stripping, and lowercasing.
 * Fast path uses compiled C regexes (faster than JS char loops in QuickJS) to skip NFKC on ASCII+CJK strings.
 */
function canonical(title: string): string {
  if (!NEEDS_NFKC.test(title)) return HAS_UPPER.test(title) ? title.toLowerCase() : title;
  return title.normalize("NFKC").replace(INVISIBLE, "").toLowerCase();
}

const strip = (s: string) => s.replace(PUNCTUATION, "");

/** Chinese numerals (1 to 999) or Arabic digits turned into a number, null when unrecognized. */
export function parseNumber(text: string): number | null {
  if (DIGITS_ONLY.test(text)) return Number(text);
  let total = 0;
  let current = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const d = CHINESE_DIGITS[ch];
    if (d !== undefined) current = d;
    else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else return null;
  }
  return total + current;
}

/** A positive integer written in Chinese numerals (1 to 999): 2 → 二, 12 → 十二, 24 → 二十四 and 105 → 一百零五. */
export function chineseNumber(n: number): string {
  const digits = "零一二三四五六七八九";
  const hundreds = Math.floor(n / 100);
  const tens = Math.floor((n % 100) / 10);
  const ones = n % 10;
  let out = hundreds > 0 ? `${digits[hundreds]}百` : "";
  if (tens > 0) out += `${tens === 1 && hundreds === 0 ? "" : digits[tens]}十`;
  else if (hundreds > 0 && ones > 0) out += "零";
  if (ones > 0) out += digits[ones];
  return out || "零";
}

/** Takes the season number out, returning the title without it and the number. */
function takeSeason(s: string): { rest: string; season: number | null } {
  if (s.includes("第")) {
    const nth = NTH_SEASON.exec(s);
    if (nth) {
      const n = parseNumber(nth[1]);
      if (n !== null) return { rest: s.replace(nth[0], " "), season: n };
    }
  }
  if (s.includes("s")) {
    const en = EN_SEASON.exec(s);
    if (en) return { rest: s.replace(en[0], " "), season: Number(en[1] ?? en[2]) };
  }
  if (s.includes("季") || s.includes("final")) {
    const final = FINAL_SEASON.exec(s);
    if (final) return { rest: s.replace(final[0], " "), season: UNKNOWN_SEASON };
  }
  return { rest: s, season: null };
}

/** Drops the bracketed content and the trailing release tags (one by one until none is left). */
function stripTags(s: string): string {
  let out = HAS_BRACKET.test(s) ? s.replace(BRACKETED, " ") : s;
  for (;;) {
    const trimmed = out.replace(TRAILING_PUNCT_WS, "");
    if (!MAYBE_VERSION_END.test(trimmed)) return trimmed;
    const next = trimmed.replace(VERSION_TAG, "");
    if (next === trimmed || !strip(next)) return trimmed;
    out = next;
  }
}

/** Parses one title (bounded generational cache for repeated matches/scraping). */
export function parseTitle(title: string): ParsedTitle {
  const cached = parseCache.get(title);
  if (cached !== undefined) return cached;

  const s = canonical(title);
  const full = strip(s);
  normCache.set(title, full);
  let { rest, season } = takeSeason(s);
  let exact = rest === s ? full : strip(rest) || full;
  const detagged = stripTags(rest);
  let loose = detagged === rest ? exact : strip(detagged);
  let year: string | null = null;
  if (loose.length > 4) {
    const last = loose.charCodeAt(loose.length - 1);
    if (last >= 48 && last <= 57) {
      const y = TRAILING_YEAR.exec(loose);
      if (y && loose.length > y[0].length) {
        year = y[0];
        loose = loose.slice(0, -y[0].length);
      }
    }
  }
  // A trailing one or two digits count as the season number (a sequel index), looked for after the tags are gone ("凡人修仙传2(国语)")
  if (season === null && loose.length > 1) {
    const last = loose.charCodeAt(loose.length - 1);
    if (last >= 48 && last <= 57) {
      const n = TRAILING_NUMBER.exec(loose);
      if (n && loose.length > n[0].length) {
        season = Number(n[1]);
        loose = loose.slice(0, -n[0].length);
        if (exact.endsWith(n[0]) && exact.length > n[0].length) exact = exact.slice(0, -n[0].length);
      }
    }
  }
  const parsed: ParsedTitle = { full, exact, loose: loose || exact, season, year };
  parseCache.set(title, parsed);
  return parsed;
}

/** Whether two season numbers may be the same season: absent counts as season 1 and one naming no season clashes with none. */
export function sameSeason(a: number | null, b: number | null): boolean {
  if (a === UNKNOWN_SEASON || b === UNKNOWN_SEASON) return true;
  return (a ?? 1) === (b ?? 1);
}

/** Whether the title holds Chinese characters (a keyword searched on a resource site is only useful with some). */
export function hasHan(text: string): boolean {
  return HAN_RE.test(text);
}

/** Levelling a person's name: whitespace and separators such as the middle dot removed, full width turned half width and lowercased ("乔尔·托雷" and "乔尔・托雷" being the same). */
export function normalizeName(name: string): string {
  const cached = normCache.get(name);
  if (cached !== undefined) return cached;
  const result = strip(canonical(name));
  normCache.set(name, result);
  return result;
}
