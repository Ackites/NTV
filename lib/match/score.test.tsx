// Unit tests for the playback source film scoring: the library side comes from Douban (Chinese title, alternative titles, Douban id) or TMDB (original title, translated titles, tmdb id)
// and the playback source film from a resource site (titles written every which way, often carrying a Douban id, alternative titles, credits and a category).
import type { SourceItem } from "ntv-native";
import { expect, test } from "nsh/test";
import { searchKeywords } from "./keywords";
import { createMatcher, rankItems } from "./score";
import { type MatchTarget, titleTarget } from "./target";

const target = (t: Partial<MatchTarget> & { title: string }): MatchTarget => ({ ...titleTarget(t.title), ...t });
const item = (title: string, more: Partial<SourceItem> = {}): SourceItem =>
  ({ id: title, title, aliases: [], ids: {}, people: [], ...more }) as SourceItem;
const tier = (t: MatchTarget, i: SourceItem) => createMatcher(t)(i)?.tier ?? null;

test("打分：片名一致、年份相同为强匹配；没有年份时照旧算强", () => {
  const t = target({ title: "两京十五日", year: "2026", kind: "tv" });
  expect(tier(t, item("两京十五日", { year: "2026" }))).toBe("strong");
  expect(tier(t, item("两京十五日"))).toBe("strong");
  expect(tier(titleTarget("两京十五日"), item("两京十五日", { year: "2026" }))).toBe("strong");
  // A different season number form is still the same season
  expect(tier(target({ title: "庆余年 第二季", year: "2024" }), item("庆余年2", { year: "2024" }))).toBe("strong");
});

test("打分：季号不同、年份差两年以上、电影与剧集对不上、非正片都排除", () => {
  const t = target({ title: "庆余年", year: "2019", kind: "tv" });
  expect(tier(t, item("庆余年第二季", { year: "2019" }))).toBe(null);
  expect(tier(target({ title: "天龙八部", year: "2021" }), item("天龙八部", { year: "2003" }))).toBe(null);
  expect(tier(t, item("庆余年", { year: "2019", kind: "movie" }))).toBe(null);
  expect(tier(t, item("庆余年", { year: "2019", kind: "extra" }))).toBe(null);
  // A missing kind does not count as a mismatch
  expect(tier(t, item("庆余年", { year: "2019" }))).toBe("strong");
});

test("打分：年份差一年或片名只是写法不同为弱匹配，有演职员重合时升为强", () => {
  const t = target({ title: "凡人修仙传", year: "2025", kind: "tv", people: ["杨阳", "杨洋", "金晨"] });
  expect(tier(t, item("凡人修仙传", { year: "2026" }))).toBe("weak");
  expect(tier(t, item("凡人修仙传(剧版)", { year: "2025" }))).toBe("weak");
  expect(tier(t, item("凡人修仙传(剧版)", { year: "2025", people: ["杨阳", "杨洋", "汪铎"] }))).toBe("strong");
  // Titles only sharing a start (a short film, a spin-off) do not count without other evidence
  expect(tier(t, item("凡人修仙传之外门杂役", { year: "2025" }))).toBe(null);
});

test("打分：豆瓣 id 相同最有把握；不同时最多算弱", () => {
  const t = target({ title: "一念永恒 第四季", year: "2026", ids: { douban: "37448094" } });
  // The title forms do not match (a final season) but the Douban id is the same
  expect(tier(t, item("一念永恒 完结季", { year: "2026", ids: { douban: "37448094" } }))).toBe("strong");
  expect(tier(t, item("某个别名", { ids: { douban: "37448094" } }))).toBe("strong");
  expect(tier(t, item("一念永恒 第四季", { year: "2026", ids: { douban: "1" } }))).toBe("weak");
  // A remake shares the original's Douban id: the years are far apart, so it is only a weak match and comes after the original
  const original = target({ title: "凡人修仙传", year: "2020", ids: { douban: "34925294" } });
  const remake = item("凡人修仙传重制版", { year: "2023", ids: { douban: "34925294" } });
  const anime = item("凡人修仙传", { year: "2020", ids: { douban: "34925294" } });
  expect(tier(original, remake)).toBe("weak");
  expect(rankItems([remake, anime], createMatcher(original)).map((r) => r.item)).toEqual([anime, remake]);
});

test("打分：又名、原名、各地区译名也能对上（媒体库只有英文名时靠资源站的又名）", () => {
  const tmdb = target({ title: "Blade Runner 2099", originalTitle: "Blade Runner 2099", aliases: ["銀翼殺手2099"], year: "2026" });
  expect(tier(tmdb, item("银翼杀手2099", { year: "2026", aliases: ["Blade Runner 2099"] }))).toBe("strong");
  expect(tier(tmdb, item("銀翼殺手2099", { year: "2026" }))).toBe("strong");
  const douban = target({ title: "肖申克的救赎", originalTitle: "The Shawshank Redemption", aliases: ["刺激1995"], year: "1994" });
  expect(tier(douban, item("刺激1995", { year: "1994" }))).toBe("strong");
});

test("打分：片名末尾带年份、季号在末尾的写法", () => {
  expect(tier(target({ title: "挖", year: "2026", kind: "tv" }), item("挖2026"))).toBe("weak");
  expect(tier(target({ title: "碟中谍7：致命清算（上）", year: "2023" }), item("碟中谍7：致命清算上", { year: "2023" }))).toBe("strong");
  // The same start: not counted when the longer one clearly states another season
  expect(tier(target({ title: "碟中谍7", year: "2023", people: ["汤姆·克鲁斯", "丽贝卡·弗格森"] }), item("碟中谍7：致命清算", { year: "2023", people: ["汤姆·克鲁斯", "丽贝卡·弗格森"] }))).toBe("weak");
  expect(tier(target({ title: "权力的游戏", year: "2011", people: ["彼特·丁拉基", "琳娜·海蒂"] }), item("权力的游戏第二季", { year: "2012", people: ["彼特·丁拉基", "琳娜·海蒂"] }))).toBe(null);
});

test("打分：多季的剧按选中的季比，片名里没写季号的当作选中的季", () => {
  const second = target({ title: "权力的游戏", year: "2012", kind: "tv", season: 2 });
  expect(tier(second, item("权力的游戏第二季", { year: "2012" }))).toBe("strong");
  expect(tier(second, item("权力的游戏 Season 2", { year: "2012" }))).toBe("strong");
  expect(tier(second, item("权力的游戏", { year: "2011" }))).toBe(null);
  expect(tier(second, item("权力的游戏第三季", { year: "2013" }))).toBe(null);
  const first = target({ title: "权力的游戏", year: "2011", kind: "tv", season: 1 });
  expect(tier(first, item("权力的游戏", { year: "2011" }))).toBe("strong");
  expect(tier(first, item("权力的游戏第一季", { year: "2011" }))).toBe("strong");
});

test("排序：强的在前，同档按分数，同分保持原顺序", () => {
  const t = target({ title: "繁花", year: "2023" });
  const a = item("繁花", { id: "a", year: "2024" });
  const b = item("繁花", { id: "b", year: "2023" });
  const c = item("繁花", { id: "c", year: "2023" });
  const d = item("繁花似锦", { id: "d", year: "2023" });
  expect(rankItems([a, b, d, c], createMatcher(t)).map((r) => r.item.id)).toEqual(["b", "c", "a"]);
});

test("关键词：片名，再去掉季号与括号，再主标题，再带汉字的又名；包含前一个的不搜，最多 3 个", () => {
  expect(searchKeywords(target({ title: "庆余年 第二季", aliases: ["庆余年2", "Joy of Life 2"] }))).toEqual(["庆余年 第二季", "庆余年"]);
  expect(searchKeywords(target({ title: "碟中谍7：致命清算（上）" }))).toEqual(["碟中谍7：致命清算（上）", "碟中谍7：致命清算", "碟中谍7"]);
  // A title without Chinese characters gives way to the Chinese alternative title, being searched after it
  expect(searchKeywords(target({ title: "Blade Runner 2099", aliases: ["銀翼殺手2099"] }))).toEqual(["銀翼殺手2099", "Blade Runner 2099"]);
  expect(searchKeywords(target({ title: "Westworld", aliases: ["西部世界"], season: 2 }))).toEqual(["西部世界第二季", "西部世界", "Westworld"]);
  expect(searchKeywords(target({ title: "哪吒之魔童闹海", aliases: ["哪吒2", "哪吒2之魔童闹海", "敖丙"] }))).toEqual(["哪吒之魔童闹海", "哪吒2", "敖丙"]);
  expect(searchKeywords(titleTarget("  繁花 "))).toEqual(["繁花"]);
  // From season 2 on "片名第N季" is searched first while season 1 works as before
  expect(searchKeywords(target({ title: "海军罪案调查处", season: 24 }))).toEqual(["海军罪案调查处第二十四季", "海军罪案调查处"]);
  expect(searchKeywords(target({ title: "权力的游戏", season: 1 }))).toEqual(["权力的游戏"]);
});
