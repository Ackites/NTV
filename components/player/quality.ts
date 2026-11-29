// Quality: when a source carries several levels (HLS bitrates, DASH) the playback settings list "自动" and each level, and the choice is remembered as a preference (Quality in store/player-prefs).
// The mapping between preferences and levels lives only here: the top level is remembered as highest (following any higher level later) and any other level as its height
// (taking the highest level not above it later). Which level counts as "selected" follows the player's own rule (the same as Quality.java in ext/ntv-player).
import type { Quality } from "../../store/player-prefs";

/** A level's name: 2160 and above is 4K, 1440 is 2K and the rest are written "720p". */
export function tierLabel(height: number): string {
  if (height >= 2160) return "4K";
  if (height === 1440) return "2K";
  return `${height}p`;
}

/** The level a preference plays (heights highest first); auto gives null (adaptive, with no fixed level). */
export function tierOf(pref: Quality, heights: readonly number[]): number | null {
  if (pref === "auto" || heights.length === 0) return null;
  if (pref === "highest") return heights[0];
  // The highest level not above the preferred height, or the lowest one when all are higher (the player's fallback beyond a constraint)
  return heights.find((h) => h <= pref) ?? heights[heights.length - 1];
}

/** The preference to remember for a chosen level. */
export const preferenceFor = (height: number, heights: readonly number[]): Quality =>
  height === heights[0] ? "highest" : height;
