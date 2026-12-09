// Unit tests for the title parsing: the forms come from real samples of resource sites, Douban and TMDB.
import { expect, test } from "nsh/test";
import { chineseNumber, parseNumber, parseTitle, sameSeason, UNKNOWN_SEASON } from "./title";

const parts = (title: string) => {
  const p = parseTitle(title);
  return [p.exact, p.loose, p.season, p.year];
};

test("片名解析：空白、标点、全角、大小写、零宽字符抹平", () => {
  expect(parts("Ｔｈｅ  Shawshank-Redemption！")).toEqual(["theshawshankredemption", "theshawshankredemption", null, null]);
  expect(parseTitle("\u200b一念永恒\u200b").exact).toBe("一念永恒");
  expect(parseTitle("乔丹・门多萨的梦魇").exact).toBe(parseTitle("乔丹·门多萨的梦魇").exact);
});

test("片名解析：各种季号写法", () => {
  expect(parts("庆余年 第二季")).toEqual(["庆余年", "庆余年", 2, null]);
  expect(parts("庆余年第2季")).toEqual(["庆余年", "庆余年", 2, null]);
  expect(parts("庆余年2")).toEqual(["庆余年", "庆余年", 2, null]);
  expect(parts("海军罪案调查处 第二十四季")).toEqual(["海军罪案调查处", "海军罪案调查处", 24, null]);
  expect(parts("教父第二部")).toEqual(["教父", "教父", 2, null]);
  expect(parseTitle("NCIS Season 24").season).toBe(24);
  expect(parseTitle("Loki S02").season).toBe(2);
  expect(parts("一念永恒 完结季")).toEqual(["一念永恒", "一念永恒", UNKNOWN_SEASON, null]);
  // A trailing four digit number, one starting with 0 and a title that is only a number are not season numbers
  expect(parts("1917")).toEqual(["1917", "1917", null, null]);
  expect(parts("银翼杀手 2099")).toEqual(["银翼杀手2099", "银翼杀手2099", null, null]);
  expect(parseTitle("007").season).toBe(null);
  // An s inside a word is not a season marker and the trailing number counts
  expect(parts("Mrs2")).toEqual(["mrs", "mrs", 2, null]);
  expect(parseTitle("Cats").loose).toBe("cats");
});

test("片名解析：括号、版本与画质标注、末尾年份只在 loose 里去掉", () => {
  expect(parts("凡人修仙传(剧版)")).toEqual(["凡人修仙传剧版", "凡人修仙传", null, null]);
  expect(parts("遮天动画版")).toEqual(["遮天动画版", "遮天", null, null]);
  expect(parts("流浪地球 国语 HD")).toEqual(["流浪地球国语hd", "流浪地球", null, null]);
  expect(parts("流浪地球 TC")).toEqual(["流浪地球tc", "流浪地球", null, null]);
  expect(parts("电影 4K TS")).toEqual(["电影4kts", "电影", null, null]);
  expect(parts("凡人修仙传2(国语)")).toEqual(["凡人修仙传2国语", "凡人修仙传", 2, null]);
  expect(parts("挖2026")).toEqual(["挖2026", "挖", null, "2026"]);
  // A theatrical version, a remake version and a title ending in an ordinary word are left alone
  expect(parseTitle("鬼灭之刃 剧场版").loose).toBe("鬼灭之刃剧场版");
  expect(parseTitle("深夜食堂 中国版").loose).toBe("深夜食堂中国版");
  expect(parseTitle("情景喜剧").loose).toBe("情景喜剧");
  // Stripped down to nothing, it falls back to exact
  expect(parseTitle("[HD]").loose).toBe("hd");
});

test("中文数字", () => {
  expect([parseNumber("二"), parseNumber("十"), parseNumber("十二"), parseNumber("二十四"), parseNumber("一百零五"), parseNumber("12")]).toEqual([
    2, 10, 12, 24, 105, 12,
  ]);
  expect(parseNumber("第")).toBe(null);
  expect([1, 2, 10, 12, 20, 24, 100, 105, 110].map(chineseNumber)).toEqual(["一", "二", "十", "十二", "二十", "二十四", "一百", "一百零五", "一百一十"]);
  // Written back and parsed again it gives the same number
  for (const n of [3, 17, 99, 101, 999]) expect(parseNumber(chineseNumber(n))).toBe(n);
});

test("季号比对：没写当作第 1 季，不知第几季的都不冲突", () => {
  expect(sameSeason(null, 1)).toBe(true);
  expect(sameSeason(null, 2)).toBe(false);
  expect(sameSeason(UNKNOWN_SEASON, 4)).toBe(true);
});
