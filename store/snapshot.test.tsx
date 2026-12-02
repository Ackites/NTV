// Unit tests for the media snapshots and keys: every season of a multi-season show is its own film while the favorites and the skipping settings go by the whole show.
import type { Media } from "ntv-native";
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { isSnapshot, mediaKeyOf, sameMedia, sameShow, showKeyOf, snapshotOf } from "./snapshot";

const show = { id: "tv/1399", kind: "tv", title: "权力的游戏", year: "2011", poster: "p0", backdrop: "b" } as Media;

test("键：多季的剧带季号，整部剧的键不带", () => {
  setLocale("zh-CN");
  expect(mediaKeyOf({ catalog: "tmdb", id: "tv/1399", season: 2 })).toBe("tmdb|tv/1399|s2");
  expect(mediaKeyOf({ catalog: "tmdb", id: "tv/1399" })).toBe("tmdb|tv/1399");
  expect(showKeyOf({ catalog: "tmdb", id: "tv/1399", season: 2 })).toBe("tmdb|tv/1399");
  const a = { catalog: "tmdb", id: "tv/1399", season: 1 };
  const b = { catalog: "tmdb", id: "tv/1399", season: 2 };
  expect([sameMedia(a, b), sameShow(a, b)]).toEqual([false, true]);
  // No season number is the same as null
  expect(sameMedia({ catalog: "x", id: "1" }, { catalog: "x", id: "1", season: null })).toBe(true);
});

test("快照：给了季时片名加季名，海报与年份用这一季的", () => {
  setLocale("zh-CN");
  const s = snapshotOf("tmdb", show, { number: 2, title: "第 2 季", year: "2012", poster: "p2", episodeCount: 10 });
  expect([s.title, s.poster, s.year, s.season]).toEqual(["权力的游戏 第 2 季", "p2", "2012", 2]);
  // The season has no name and no poster
  const bare = snapshotOf("tmdb", show, { number: 3 });
  expect([bare.title, bare.poster, bare.year]).toEqual(["权力的游戏 第 3 季", "p0", "2011"]);
  const whole = snapshotOf("tmdb", show);
  expect([whole.title, whole.season]).toEqual(["权力的游戏", undefined]);
  expect([isSnapshot(s), isSnapshot(whole), isSnapshot({ ...s, season: 0 }), isSnapshot({ ...s, season: "2" })]).toEqual([true, true, false, false]);
});
