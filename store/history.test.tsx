// Unit tests for the playback history: one entry per multi-season show, recording the season last watched.
import { expect, test } from "nsh/test";
import { allHistory, clearHistory, historyOf, lastSeasonOf, recordHistory, removeHistory } from "./history";
import type { MediaSnapshot } from "./snapshot";

const media = (season: number | null): MediaSnapshot => ({
  catalog: "tmdb",
  id: "tv/1399",
  title: "权力的游戏",
  poster: null,
  backdrop: null,
  year: null,
  rating: null,
  ...(season ? { season } : {}),
});
const entry = (season: number | null) => ({
  media: media(season),
  instance: "a",
  itemId: String(season),
  lineName: "线路",
  episodeIndex: 0,
  episodeName: "第01集",
  position: 10,
  duration: 100,
});

test("播放历史：多季的剧整部一条，换季后替换，续播位置只属于那一季", () => {
  clearHistory();
  recordHistory(entry(1));
  recordHistory(entry(2));
  expect(allHistory().length).toBe(1);
  expect(lastSeasonOf({ catalog: "tmdb", id: "tv/1399" })).toBe(2);
  expect(historyOf({ catalog: "tmdb", id: "tv/1399", season: 2 })?.itemId).toBe("2");
  expect(historyOf({ catalog: "tmdb", id: "tv/1399", season: 1 })).toBe(null);
  removeHistory({ catalog: "tmdb", id: "tv/1399" });
  expect(allHistory().length).toBe(0);
  // A media without seasons: no season number
  recordHistory(entry(null));
  expect(lastSeasonOf({ catalog: "tmdb", id: "tv/1399" })).toBe(null);
});
